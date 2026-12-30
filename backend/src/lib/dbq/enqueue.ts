import { AppError } from "../appError";
import { reportError } from "../observability/sentry";
import { deleteFile } from "../storage";
import {
    CONVERSION_QUEUE,
    EXTRACTION_QUEUE,
    deliveryQueueName,
    enqueueAppJobDelivery,
} from "../queue/appJobsQueue";
import { redisEnabled } from "./driver";
import type { Db } from "./types";

export interface EnqueueDbJobInput {
    kind: string;
    payload: Record<string, unknown>;
    /**
     * When set, at most one live (pending/running) job may exist per key —
     * enforced by the partial unique index db_jobs_dedupe_live_idx, so the
     * check is race-free across replicas. A deduped enqueue is a success
     * from the caller's point of view (the work is already scheduled).
     */
    dedupeKey?: string;
    maxAttempts?: number;
    /** Delay the first run (ISO timestamp). Defaults to now. */
    runAt?: string;
}

export type EnqueueDbJobResult =
    | { id: string; deduped: false }
    | { id: string | null; deduped: true };

/** One row of public.enqueue_job's result. */
type EnqueueJobRow = { job_id: string | null; deduped: boolean };

/**
 * A Redis delivery that failed after the durable row was written. The poll
 * backstop still runs the job, so this is a warning; but a Redis that keeps
 * refusing deliveries is how "instant" becomes "a minute later" in every
 * deployment that paid for Redis, so it is reported (with the ioredis code
 * on the cause chain) and logged as the same object, not swallowed.
 */
export function reportDeliveryFailure(
    label: string,
    jobKind: string,
    error: unknown,
): void {
    const failure = new AppError(
        "queue.enqueue_failed",
        `[dbq] ${label}; poll backstop will run the job`,
        { cause: error },
    );
    reportError(failure, {
        level: "warning",
        tags: { component: "dbq", stage: "delivery", job_kind: jobKind },
    });
    console.error(failure.message, failure);
}

/**
 * Enqueue one durable background job. Throws on real failures (callers that
 * must not fail their request on enqueue errors wrap this themselves and
 * fall back to doing the work inline).
 *
 * Always through public.enqueue_job: db_jobs is closed to signed-in users,
 * whose requests may queue only the kinds request paths queue, with payloads
 * the function validates and authorises for them. With the secret key it
 * queues any kind, as a direct insert did.
 */
export async function enqueueDbJob(
    db: Db,
    input: EnqueueDbJobInput,
): Promise<EnqueueDbJobResult> {
    const { data, error } = await db.rpc("enqueue_job", {
        p_kind: input.kind,
        p_payload: input.payload,
        p_dedupe_key: input.dedupeKey ?? null,
        p_max_attempts: input.maxAttempts ?? null,
        p_run_at: input.runAt ?? null,
    });

    const row = (Array.isArray(data) ? data[0] : data) as
        | EnqueueJobRow
        | null
        | undefined;
    if (error || !row) {
        // The PostgREST error is the cause: its code (SQLSTATE / PGRST*)
        // reaches failure_code, and the kind names the failure.
        throw new AppError(
            "dbq.enqueue_failed",
            `[dbq] enqueue ${input.kind} failed: ${error?.message ?? "no result"}`,
            { cause: error ?? new Error("enqueue_job returned no row") },
        );
    }
    if (row.deduped) {
        // Someone else already queued this work: the live job's id when it
        // is still live (pollers want it). Dedupe is a success either way.
        return { id: row.job_id ?? null, deduped: true };
    }
    const id = row.job_id as string;

    // Outbox delivery: the row above is the durable record; when Redis is
    // configured, also hand its id to BullMQ so a worker picks it up in
    // milliseconds instead of at the next poll. Best-effort by design — a
    // failed delivery just means the poll backstop runs the job instead.
    if (redisEnabled()) {
        try {
            const delayMs = input.runAt
                ? new Date(input.runAt).getTime() - Date.now()
                : 0;
            // Conversion and extraction are looked up by their dedupe key.
            const queue = deliveryQueueName(input.kind);
            const routed = queue === CONVERSION_QUEUE || queue === EXTRACTION_QUEUE;
            await enqueueAppJobDelivery(id, {
                delayMs,
                kind: input.kind,
                ...(routed && input.dedupeKey ? { jobId: input.dedupeKey } : {}),
            });
        } catch (err) {
            reportDeliveryFailure("redis delivery failed", input.kind, err);
        }
    }
    return { id, deduped: false };
}

/**
 * Hand rows that the database inserted itself to BullMQ, the way enqueueDbJob
 * does for the rows it inserts. Call it once their transaction has committed.
 * Best-effort: without Redis, or when a delivery fails, the poller runs them.
 */
export async function deliverDbJobs(
    jobKind: string,
    ids: readonly string[],
    delayMs = 0,
): Promise<void> {
    if (process.env.DB_JOBS_ENABLED === "false" || !redisEnabled()) return;
    try {
        await Promise.all(ids.map((id) => enqueueAppJobDelivery(id, { delayMs })));
    } catch (err) {
        reportDeliveryFailure("redis delivery failed", jobKind, err);
    }
}

/**
 * Liveness probe by dedupe key: does a pending/running job exist? The
 * stale-work reaper uses this exactly like it uses Queue#getJob in Redis
 * mode — job existence is the ownership signal for a transient domain status.
 * A signed-in caller learns only about jobs they asked for.
 */
export async function liveDbJobExists(
    db: Db,
    dedupeKey: string,
): Promise<boolean> {
    return (await liveDbJobDedupeKeys(db, [dedupeKey])).has(dedupeKey);
}

/**
 * The batched form of liveDbJobExists: which of these dedupe keys still have
 * a pending or running job. One indexed query however many keys are asked
 * about, for readers that judge a page of domain rows at once.
 */
export async function liveDbJobDedupeKeys(
    db: Db,
    dedupeKeys: readonly string[],
): Promise<Set<string>> {
    if (dedupeKeys.length === 0) return new Set();
    const { data, error } = await db.rpc("live_db_job_keys", {
        p_dedupe_keys: [...dedupeKeys],
    });
    if (error) throw error;
    return new Set(
        ((data ?? []) as (string | null)[]).flatMap((key) =>
            typeof key === "string" ? [key] : [],
        ),
    );
}

/**
 * Ask BullMQ to pick up cleanup rows the document_versions trigger inserted.
 *
 * Those rows are written by a database trigger inside the deleting
 * transaction, so no application code holds their ids to deliver them the way
 * enqueueDbJob does for the rows it inserts itself. Without this the only
 * collector is the poller — which idles at 60s precisely because Redis
 * deployments expect delivery to be instant — and a bulk delete's bytes stay
 * live for hours.
 *
 * Delivering a handful is enough: handleDocumentCleanup coalesces the rest of
 * the backlog into the run this triggers. Claims are idempotent (a duplicate
 * delivery matches zero rows), so over-delivering is harmless, and the whole
 * thing is best-effort: a failure just means the poll backstop runs them.
 */
export async function requestDocumentCleanupDelivery(
    db: Db,
    limit = 5,
): Promise<number> {
    if (process.env.DB_JOBS_ENABLED === "false") return 0;
    if (!redisEnabled()) return 0;
    let ids: string[];
    try {
        // A signed-in caller is handed only the rows its own request's
        // deletes queued (requested_by); the secret key any pending ones.
        const { data, error } = await db.rpc(
            "pending_document_cleanup_job_ids",
            { p_limit: limit },
        );
        if (error) throw error;
        ids = ((data ?? []) as string[]).filter((id) => typeof id === "string");
    } catch (err) {
        // The backlog query, not Redis: a database failure with its SQLSTATE.
        const failure = new AppError(
            "db.query_failed",
            "[dbq] document.cleanup backlog query failed; poll backstop will run the jobs",
            { cause: err },
        );
        reportError(failure, {
            level: "warning",
            tags: { component: "dbq", job_kind: "document.cleanup" },
        });
        console.error(failure.message, failure);
        return 0;
    }
    try {
        await Promise.all(ids.map((id) => enqueueAppJobDelivery(id)));
        return ids.length;
    } catch (err) {
        reportDeliveryFailure(
            "document.cleanup delivery failed",
            "document.cleanup",
            err,
        );
        return 0;
    }
}

/**
 * Durably delete storage objects: enqueue a storage.cleanup job, falling
 * back to today's best-effort inline deletes if the enqueue itself fails.
 * Never throws — callers use this on paths where cleanup must not fail the
 * user's request (the DB rows are already deleted by the time this runs).
 */
export async function enqueueStorageCleanup(
    db: Db,
    keys: string[],
    prefixes: string[] = [],
): Promise<void> {
    if (keys.length === 0 && prefixes.length === 0) return;
    try {
        await enqueueDbJob(db, {
            kind: "storage.cleanup",
            payload: { keys, prefixes },
            maxAttempts: 8,
        });
    } catch (err) {
        // The durable record could not be written, so the inline deletes
        // below are the only attempt these objects will ever get. That is a
        // real degradation, reported as such; the enqueue error (already a
        // dbq.enqueue_failed AppError with the PostgREST code) is the cause,
        // and the same object is logged so the bridge files no duplicate.
        const failure =
            err instanceof AppError
                ? err
                : new AppError(
                      "dbq.enqueue_failed",
                      "[dbq] storage.cleanup enqueue failed",
                      { cause: err },
                  );
        reportError(failure, {
            tags: { component: "dbq", job_kind: "storage.cleanup" },
            extra: { keys: keys.length, prefixes: prefixes.length },
        });
        console.error(
            "[dbq] storage.cleanup enqueue failed; falling back to inline deletes",
            failure,
        );
        for (const key of keys) {
            try {
                await deleteFile(key);
            } catch {
                // Best-effort by definition here.
            }
        }
    }
}
