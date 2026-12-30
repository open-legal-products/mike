// The DB-queue runner: polls public.db_jobs, executes handlers, applies the
// retry/backoff state machine, and sweeps old rows.
//
// Runs BY DEFAULT in every deployment — the whole point of this queue is
// durability without new infrastructure, so unlike the Redis workers there is
// no opt-in flag; DB_JOBS_ENABLED=false exists only as an operational escape
// hatch — and it is honored on BOTH sides. The runner stops, and producers
// stop acknowledging work nothing will run: account deletion falls back to
// the inline cascade, async exports answer 503. "Enqueue anyway and let it
// wait" was the old reading, and it let a 204 stand for an erasure that
// never happened. Split worker topology is WORKERS_MODE=none, not this
// flag. Polling a partial index every few seconds costs one cheap indexed
// query, and FOR UPDATE SKIP LOCKED in the claim RPC makes any number of
// backend replicas partition the work safely.

import { AppError } from "../appError";
import { createServerSupabase } from "../supabase";
import { jobErrorMessage } from "./jobError";
import { runIsolated } from "./jobScope";
import { exportArtifactPaths } from "./exportJob";
import { deleteFile } from "../storage";
import { mapWithConcurrency } from "../concurrency";
import { mutateInBatches } from "../batchedQuery";

/** Object deletes in flight at once, per sweep or cleanup. */
const STORAGE_DELETE_CONCURRENCY = 8;
import { enqueueAppJobDelivery } from "../queue/appJobsQueue";
import { redisEnabled } from "./driver";
import {
    DbJobDeferredError,
    type Db,
    type DbJob,
    type DbJobHandlers,
} from "./types";
import { markErrorHandled, reportError, setOperation } from "../observability/sentry";
import {
    createPollFailureGate,
    type PollFailureGate,
} from "../observability/pollFailureGate";
import { asReportableError, withResponseStatus } from "../httpError";
import { log, tpl } from "../log";

/**
 * Poll cadence depends on the driver: with Redis configured, BullMQ delivers
 * jobs instantly and the poller is only a BACKSTOP for lost deliveries, so
 * it idles at 60s; without Redis the poller IS the delivery mechanism and
 * runs every 5s. DB_JOBS_POLL_MS overrides either.
 */
function pollMs(): number {
    const raw = Number(process.env.DB_JOBS_POLL_MS);
    if (Number.isFinite(raw) && raw >= 250) return raw;
    return redisEnabled() ? 60_000 : 5_000;
}
/** Ceiling for the claim interval while every claim keeps failing. */
const CLAIM_MAX_BACKOFF_MS = 60_000;

/**
 * The claim fails identically on every tick while its cause lasts (RPC
 * missing because migrations were not applied, database unreachable). One
 * report per failure class, quiet repeats with a once-a-minute count, and a
 * backed-off poll — reporting every tick filed 1,167 events plus 1,227
 * console duplicates from one worker thread (MIKE-BACKEND-P / -3).
 */
export function createDbJobClaimGate(): PollFailureGate {
    return createPollFailureGate({
        label: "[dbq] claim",
        baseDelayMs: pollMs,
        maxDelayMs: CLAIM_MAX_BACKOFF_MS,
    });
}
const defaultClaimGate = createDbJobClaimGate();

const CLAIM_BATCH = 5;
/**
 * A "running" job whose claim is older than this is presumed crashed.
 * Exported because a handler that claims sibling rows of its own kind (the
 * document.cleanup coalescer) has to use the same stale threshold this loop
 * does, or the two disagree about who owns a row.
 */
export const STALE_SECONDS = 600;
/**
 * A running job renews its claim this often, so a handler that runs longer
 * than STALE_SECONDS (a long extraction row, a large export) is not reclaimed
 * and run a second time while its worker is alive.
 */
const CLAIM_RENEW_MS = (STALE_SECONDS * 1000) / 4;
/**
 * Past this much running time the claim is no longer renewed: a wedged
 * handler then ages out and is reclaimed, as before renewal existed.
 */
const MAX_CLAIM_RENEWAL_MS = 60 * 60 * 1000;
/** Retention: how long finished rows are kept for inspection. */
const DONE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const FAILED_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const SWEEP_EVERY_MS = 60 * 60 * 1000;
/** Expired export rows read per query, and the per-sweep ceiling (50,000 rows). */
const EXPORT_EXPIRY_BATCH = 100;
const EXPORT_EXPIRY_MAX_BATCHES = 500;
const RETRY_UNTIL_SUCCESS_KINDS = new Set(["storage.cleanup", "document.cleanup"]);

/**
 * Exponential backoff for retries: 30s, 90s, 270s, ... capped at 30 min.
 * `attempts` is the attempt that just failed (claim increments it), so the
 * first retry waits 30s.
 */
export function retryDelayMs(attempts: number): number {
    const base = 30_000 * Math.pow(3, Math.max(0, attempts - 1));
    return Math.min(base, 30 * 60 * 1000);
}

/**
 * Domain cleanup to run when a kind's job fails PERMANENTLY (attempts
 * exhausted). The generic state machine only flips the db_jobs row to
 * "failed" — kinds whose failure must also flip domain state (a document to
 * "error", a row's cells to "error") register a hook here. Hook errors are
 * contained: the row still lands in "failed" for inspection.
 */
export type DbJobFailureHook = (db: Db, job: DbJob) => Promise<void>;


/**
 * "Retrying cannot fix this." A handler throws it when the job is refused by
 * a rule, not defeated by a transient fault — and the state machine skips
 * straight to `failed`, the same way an unknown kind does.
 *
 * The retry budget is for flaky networks and busy databases. Spending 20
 * attempts over hours on a job the domain will refuse identically every time
 * (account deletion for the only owner of an organization that still has
 * members) buries the real reason under a wall of repeats and leaves the
 * user's request in limbo far longer than it needs to be.
 */
export class NonRetryableJobError extends AppError {
    /**
     * How the terminal failure is reported: "error" by default (a refused
     * job is worth knowing about), "warning", or null for a condition the
     * user has already been told about and nothing in Mike can fix (a
     * provider rejecting the user's own key) — logged, never sent.
     */
    readonly reportLevel: "error" | "warning" | null;

    constructor(
        message: string,
        options: { cause?: unknown; reportLevel?: "error" | "warning" | null } = {},
    ) {
        super("dbq.non_retryable", message, { cause: options.cause });
        this.reportLevel = options.reportLevel === undefined ? "error" : options.reportLevel;
    }
}

/**
 * Run one claimed job through its handler and persist the outcome:
 *   handler resolves        -> done (+ optional result)
 *   handler throws, retries -> pending again with run_at pushed back
 *   handler throws, spent   -> failed (terminal, kept for inspection)
 *   handler throws NonRetryableJobError -> failed immediately
 *   unknown kind            -> failed immediately (retrying can't fix it)
 * Exported for unit tests; the poll loop below is just claim + fan-in.
 */
export async function processClaimedJob(
    db: Db,
    handlers: DbJobHandlers,
    job: DbJob,
    failureHooks: Readonly<Record<string, DbJobFailureHook>> = {},
): Promise<void> {
    // Dispatch failures need the same per-job scope as handler failures.
    await runIsolated(() => dispatchClaimedJob(db, handlers, job, failureHooks));
}

async function dispatchClaimedJob(
    db: Db,
    handlers: DbJobHandlers,
    job: DbJob,
    failureHooks: Readonly<Record<string, DbJobFailureHook>> = {},
): Promise<void> {
    /**
     * FENCING TOKEN. Every write below is addressed to "the job as THIS claim
     * left it", not merely to the row id.
     *
     * A job whose worker went quiet past the stale threshold is reclaimed —
     * that is the crash-recovery design, and it is also how two live runners
     * end up holding the same job. The zombie is not necessarily dead: a paused
     * VM, a long GC, a wedged network call can all come back. When it does, an
     * `.eq("id", job.id)` write lands on top of whatever the current claimant
     * has since done — marking `done` a job that is running right now, or
     * dragging a finished job back to `pending` and running it a second time.
     *
     * `claimed_at` and `attempts` are both set by the claim, so together they
     * name one specific claim of one specific row; with `status = 'running'`
     * they let exactly one claimant finalize.
     */
    // claimed_at moves forward when the claim is renewed (renewClaim).
    const claim = { claimedAt: job.claimed_at };
    const fence = <T extends { eq(column: string, value: unknown): T }>(
        query: T,
    ): T =>
        query
            .eq("id", job.id)
            .eq("status", "running")
            .eq("attempts", job.attempts)
            .eq("claimed_at", claim.claimedAt);

    const retryUntilSuccess = RETRY_UNTIL_SUCCESS_KINDS.has(job.kind);
    const handler = handlers[job.kind];
    if (!handler) setOperation("jobs.dispatch");
    if (!handler && !retryUntilSuccess) {
        await fence(
            db.from("db_jobs").update({
                status: "failed",
                finished_at: new Date().toISOString(),
                last_error: `unknown job kind: ${job.kind}`,
            }),
        );
        const unknownKind = new AppError("dbq.unknown_job_kind", `Unknown db_jobs kind: ${job.kind}`);
        reportError(unknownKind, {
            tags: { component: "dbq", job_kind: job.kind },
            extra: { job_id: job.id },
            fingerprint: ["dbq-unknown-kind", job.kind],
        });
        // Carry the reported object so the console bridge files no duplicate.
        console.error("[dbq] unknown job kind", {
            id: job.id,
            kind: job.kind,
            error: unknownKind,
        });
        return;
    }

    await runClaimedJob(db, handler, job, fence, retryUntilSuccess, failureHooks, claim);
}

/**
 * Keep this claim from going stale while the handler runs: every
 * CLAIM_RENEW_MS, move claimed_at forward through the fence and fence later
 * writes with the new value. A renewal that matches nothing means another
 * worker reclaimed the job; this one's final write then matches nothing too.
 * Returns a stop function that waits for a renewal in flight, so a final
 * write never races one.
 */
function renewClaimWhileRunning(
    db: Db,
    job: DbJob,
    fence: <T extends { eq(column: string, value: unknown): T }>(query: T) => T,
    claim: { claimedAt: string | null },
): () => Promise<void> {
    const startedAt = Date.now();
    let inFlight: Promise<void> = Promise.resolve();
    const timer = setInterval(() => {
        if (Date.now() - startedAt >= MAX_CLAIM_RENEWAL_MS) {
            clearInterval(timer);
            return;
        }
        inFlight = inFlight.then(async () => {
            const { data, error } = await fence(
                db.from("db_jobs").update({ claimed_at: new Date().toISOString() }),
            ).select("claimed_at");
            if (error) throw error;
            const renewed = (data as { claimed_at?: string | null }[] | null)?.[0]?.claimed_at;
            if (renewed) claim.claimedAt = renewed;
        }).catch((error) => {
            // The claim may go stale; the job then runs again elsewhere, as
            // it would have without renewal.
            reportError(asReportableError(error, renewClaimWhileRunning), {
                level: "warning",
                tags: { component: "dbq", job_kind: job.kind, stage: "claim-renewal" },
                extra: { job_id: job.id },
            });
        });
    }, CLAIM_RENEW_MS);
    timer.unref?.();
    return async () => {
        clearInterval(timer);
        await inFlight;
    };
}

async function runClaimedJob(
    db: Db,
    handler: DbJobHandlers[string] | undefined,
    job: DbJob,
    fence: <T extends { eq(column: string, value: unknown): T }>(query: T) => T,
    retryUntilSuccess: boolean,
    failureHooks: Readonly<Record<string, DbJobFailureHook>>,
    claim: { claimedAt: string | null },
): Promise<void> {
    try {
        if (!handler) throw new AppError("dbq.unknown_job_kind", `unknown job kind: ${job.kind}`);
        const stopRenewing = renewClaimWhileRunning(db, job, fence, claim);
        let result: Awaited<ReturnType<typeof handler>>;
        try {
            result = await handler(db, job);
        } finally {
            await stopRenewing();
        }
        await fence(
            db.from("db_jobs").update({
                status: "done",
                finished_at: new Date().toISOString(),
                last_error: null,
                ...(result ? { result } : {}),
            }),
        );
    } catch (err) {
        const message = jobErrorMessage(err);
        // Destructive memory operations remove version metadata only after a
        // cleanup job owns the object path. That job is the last durable
        // pointer, so storage cleanup must retry until success rather than
        // becoming a finite-attempt failed row that a later sweep can erase.
        // A NonRetryableJobError is the handler saying the job can never
        // succeed, which wins over both the retry budget and retry-until-success.
        const deferred = err instanceof DbJobDeferredError;
        const spent =
            err instanceof NonRetryableJobError ||
            (!deferred &&
                job.attempts >= job.max_attempts &&
                !retryUntilSuccess);
        const deferredAt = deferred ? Date.parse(err.runAt) : Number.NaN;
        const delayMs = deferred
            ? Math.max(
                  1_000,
                  (Number.isFinite(deferredAt) ? deferredAt : Date.now() + 60_000) -
                      Date.now(),
              )
            : retryDelayMs(job.attempts);
        await fence(
            db.from("db_jobs").update(
                spent
                    ? {
                          status: "failed",
                          finished_at: new Date().toISOString(),
                          last_error: message,
                      }
                      : {
                          status: "pending",
                          run_at: deferred && Number.isFinite(deferredAt)
                              ? new Date(deferredAt).toISOString()
                              : new Date(Date.now() + delayMs).toISOString(),
                          last_error: message,
                          ...(deferred
                              ? { attempts: Math.max(0, job.attempts - 1) }
                              : {}),
                          ...(retryUntilSuccess
                              ? { max_attempts: 2_147_483_647 }
                              : {}),
                      },
            ),
        );
        if (spent) {
            const hook = failureHooks[job.kind];
            if (hook) {
                try {
                    await hook(db, job);
                } catch (hookErr) {
                    reportError(hookErr, {
                        tags: { component: "dbq", job_kind: job.kind, stage: "failure-hook" },
                        extra: { job_id: job.id },
                    });
                    console.error("[dbq] failure hook crashed", {
                        id: job.id,
                        kind: job.kind,
                        hookErr,
                    });
                }
            }
        } else if (redisEnabled()) {
            // Redeliver the retry at its backoff time so it doesn't wait for
            // the (slow, backstop-cadence) poller. Best-effort — the poller
            // covers a failed redelivery.
            try {
                await enqueueAppJobDelivery(job.id, {
                    kind: job.kind,
                    delayMs,
                    // A deferral keeps the attempt, and a second delivery of
                    // one attempt is dropped while the first still runs.
                    attempt: deferred ? Date.now() + delayMs : job.attempts,
                });
            } catch (redeliverErr) {
                console.error(
                    "[dbq] retry redelivery failed; poll backstop will run it:",
                    redeliverErr instanceof Error
                        ? redeliverErr.message
                        : redeliverErr,
                );
            }
        }
        // Every failed attempt is reported — a bug shows up on attempt one,
        // not after the backoff ladder has burned an hour. Retryable attempts
        // are warnings; the terminal failure is the error, and both group per
        // job kind so one bad handler is one issue with a hit count. A
        // deferral is the handler asking to run later, not a failure, so it
        // is logged but never reported.
        // A handler can reject with a PostgREST plain object: give it a stack
        // and keep its code on the cause chain (failure_code), as the claim
        // path does. Errors pass through unchanged.
        const reportable = asReportableError(err, processClaimedJob);
        // A handler may say its terminal failure is quieter than an error,
        // or not worth sending at all (NonRetryableJobError.reportLevel).
        const level =
            err instanceof NonRetryableJobError
                ? err.reportLevel
                : spent
                  ? "error"
                  : "warning";
        if (!deferred && level === null) {
            markErrorHandled(reportable);
        } else if (!deferred && level !== null) {
            reportError(reportable, {
                level,
                tags: {
                    component: "dbq",
                    job_kind: job.kind,
                    attempt: job.attempts,
                    max_attempts: job.max_attempts,
                    terminal: spent,
                },
                extra: { job_id: job.id, dedupe_key: job.dedupe_key ?? null },
            });
        }
        const summary = { id: job.id, kind: job.kind, attempts: job.attempts, message };
        if (deferred) {
            // Not a failure, and not reported: console.error would reach
            // Sentry through the console bridge as an error event.
            // Printed only: the central logger would forward it with SENTRY_LOGS=on.
            console.log("[dbq] job deferred", summary);
        } else if (level === null) {
            // Deliberately unreported; console.warn is not forwarded either.
            console.warn("[dbq] job permanently failed", summary);
        } else {
            // The reported Error rides along so the console bridge recognises
            // it and files no second, context-free "Failure in application"
            // issue (MIKE-BACKEND-G mirrored MIKE-BACKEND-F 1:1).
            console.error(
                spent
                    ? "[dbq] job permanently failed"
                    : "[dbq] job failed; will retry",
                { ...summary, error: reportable },
            );
        }
    }
}

/** Claim up to `limit` runnable jobs; a failed claim is gated and yields none. */
async function claimDbJobs(
    db: Db,
    limit: number,
    claimGate: PollFailureGate,
): Promise<DbJob[]> {
    const { data, error, status } = await db.rpc("claim_db_jobs", {
        p_limit: limit,
        p_stale_seconds: STALE_SECONDS,
    });
    if (error) {
        // Table/function missing (migration not applied yet) or transient DB
        // trouble: log and try again later — never crash the server.
        //
        // asReportableError keeps the PostgREST object as the cause, so its
        // `code` (PGRST202 = RPC missing) reaches failure_code and the issue
        // title says why; re-wrapping `error.message` in a new Error lost it.
        const failure = asReportableError(withResponseStatus(error, status), claimDbJobs);
        if (claimGate.failure(failure).report) {
            reportError(failure, {
                tags: { component: "dbq", stage: "claim" },
                fingerprint: ["dbq-claim-failed"],
            });
            // The Error object, not a string: the console bridge dedupes a
            // reported object, a message string it files as a new event.
            console.error("[dbq] claim failed", failure);
        }
        return [];
    }
    claimGate.success();
    return (data ?? []) as DbJob[];
}

export type DbJobPool = {
    /** Claim jobs for every free slot (no-op while a claim is in flight). */
    fill(): Promise<void>;
    /** Jobs currently executing. */
    readonly running: number;
    /** Stop refilling and wait for the claim and every running job. */
    drain(): Promise<void>;
};

/**
 * A fixed number of job slots. The old loop claimed a batch and awaited the
 * whole batch before the next claim, so one three-minute extraction held
 * four idle slots hostage and throughput collapsed to `CLAIM_BATCH` jobs per
 * slowest job. Here each finished job frees its slot and immediately asks
 * for more work, so a slow job only ever occupies its own slot. Concurrency
 * is still capped at `capacity` per process, as before.
 */
export function createDbJobPool(
    db: Db,
    handlers: DbJobHandlers,
    failureHooks: Readonly<Record<string, DbJobFailureHook>> = {},
    opts: { capacity?: number; claimGate?: PollFailureGate } = {},
): DbJobPool {
    const capacity = opts.capacity ?? CLAIM_BATCH;
    const claimGate = opts.claimGate ?? defaultClaimGate;
    const running = new Set<Promise<void>>();
    let claiming: Promise<void> | null = null;
    let stopped = false;

    const fill = (): Promise<void> => {
        if (claiming) return claiming;
        const free = capacity - running.size;
        if (stopped || free <= 0 || !claimGate.ready()) return Promise.resolve();
        claiming = (async () => {
            let jobs: DbJob[];
            try {
                jobs = await claimDbJobs(db, free, claimGate);
            } catch (err) {
                // fill() is also called fire-and-forget from a finishing
                // job, so it must never reject.
                reportError(err, { tags: { component: "dbq", stage: "tick" } });
                console.error("[dbq] tick failed", err);
                return;
            }
            for (const job of jobs) {
                // processClaimedJob contains its own failures; the catch is
                // defence so one unexpected rejection cannot leak a slot.
                const run: Promise<void> = processClaimedJob(db, handlers, job, failureHooks)
                    .catch((err) => {
                        console.error("[dbq] job crashed outside its handler", err);
                    })
                    .finally(() => {
                        running.delete(run);
                        void fill();
                    });
                running.add(run);
            }
        })().finally(() => {
            claiming = null;
        });
        return claiming;
    };

    return {
        fill,
        get running() {
            return running.size;
        },
        async drain() {
            stopped = true;
            if (claiming) await claiming;
            await Promise.allSettled([...running]);
        },
    };
}

/**
 * Retention sweep. Export artifacts get their storage object removed before
 * the row goes (the row's result is the only pointer to the file — deleting
 * it first would leak the object forever).
 */
export async function runDbJobRetentionSweep(
    db: Db,
    opts?: {
        deleteStoredFile?: (path: string) => Promise<void>;
        exportRetentionMs?: number;
    },
): Promise<void> {
    const deleteStoredFile = opts?.deleteStoredFile ?? deleteFile;
    const exportRetentionMs =
        opts?.exportRetentionMs ?? 24 * 60 * 60 * 1000;

    // 1. Expire export artifacts (their download links stop working here —
    //    documented as a 24h availability window).
    const exportCutoff = new Date(Date.now() - exportRetentionMs).toISOString();
    //    Drain the backlog in keyset batches: one capped batch per hourly
    //    sweep fell behind for good once more than 2,400 exports finished
    //    in a day. Rows kept after a failed file delete sort before the
    //    cursor, so a retrying row can never pin the loop.
    let after: string | null = null;
    for (let batch = 0; batch < EXPORT_EXPIRY_MAX_BATCHES; batch++) {
        let query = db
            .from("db_jobs")
            .select("id, result")
            .eq("kind", "export.build")
            .eq("status", "done")
            .lt("finished_at", exportCutoff)
            .order("id", { ascending: true })
            .limit(EXPORT_EXPIRY_BATCH);
        if (after) query = query.gt("id", after);
        const { data: expired } = await query;
        const rows = (expired ?? []) as Pick<DbJob, "id" | "result">[];
        // Objects are removed a few at a time rather than one after another,
        // and the rows whose object is gone are deleted together.
        const removable = await mapWithConcurrency(rows, STORAGE_DELETE_CONCURRENCY, async (row) => {
            const paths = exportArtifactPaths(row.result);
            if (paths.length > 0) {
                try {
                    for (const path of paths) await deleteStoredFile(path);
                } catch (err) {
                    // Keep the row so the next sweep retries the file delete.
                    console.error("[dbq] export artifact delete failed", {
                        id: row.id,
                        err,
                    });
                    return null;
                }
            }
            return row.id;
        });
        try {
            await mutateInBatches(
                "export row expiry",
                removable.filter((id): id is string => id !== null),
                (ids) => db.from("db_jobs").delete().in("id", ids),
            );
        } catch (err) {
            // As before, a failed row delete leaves the row for the next sweep.
            console.error("[dbq] export row delete failed", { err });
        }
        if (rows.length < EXPORT_EXPIRY_BATCH) break;
        after = rows[rows.length - 1].id;
    }

    // 2. Drop old finished rows — EXCEPT export.build. Step 1 is the only
    //    deleter of done export rows because it removes the storage object
    //    before the row: a row it kept after a failed file delete is retry
    //    state, and this generic purge sweeping it at the 7-day boundary
    //    would erase the only pointer to the artifact and leak a full copy
    //    of the user's data — the exact leak the docstring above promises
    //    not to commit.
    const doneCutoff = new Date(Date.now() - DONE_RETENTION_MS).toISOString();
    await db
        .from("db_jobs")
        .delete()
        .eq("status", "done")
        .neq("kind", "export.build")
        .lt("finished_at", doneCutoff);
    const failedCutoff = new Date(
        Date.now() - FAILED_RETENTION_MS,
    ).toISOString();
    await db
        .from("db_jobs")
        .delete()
        .eq("status", "failed")
        .neq("kind", "storage.cleanup")
        .neq("kind", "document.cleanup")
        .lt("finished_at", failedCutoff);

    // 3. Curator receipts. memory_consolidation_results rows exist so a
    //    retried memory.consolidate job applies each scope once; they are
    //    useless after the job row itself has been swept, and nothing else
    //    deletes them.
    await db
        .from("memory_consolidation_results")
        .delete()
        .lt("created_at", doneCutoff);
}

let pollTimer: ReturnType<typeof setInterval> | null = null;
let sweepTimer: ReturnType<typeof setInterval> | null = null;
let pool: DbJobPool | null = null;

export function dbJobsEnabled(): boolean {
    return process.env.DB_JOBS_ENABLED !== "false";
}

/**
 * Start the poll loop (idempotent). Each interval tops up the job pool's
 * free slots; claims never overlap, and a finished job refills its own slot
 * without waiting for the interval.
 */
export function startDbJobRunner(handlers: DbJobHandlers, failureHooks: Readonly<Record<string, DbJobFailureHook>> = {}): void {
    if (!dbJobsEnabled()) {
        log.info("dbq", "disabled via DB_JOBS_ENABLED=false");
        return;
    }
    if (pollTimer) return;
    const db = createServerSupabase();

    const jobPool = createDbJobPool(db, handlers, failureHooks);
    pool = jobPool;
    // While claims keep failing, fill() skips until the backed-off retry
    // time instead of hitting the broken dependency every interval.
    const tick = () => void jobPool.fill();
    pollTimer = setInterval(tick, pollMs());
    pollTimer.unref();
    // First tick shortly after boot so work queued before a restart resumes
    // without waiting a full interval.
    setTimeout(tick, 1_000).unref();

    const sweep = () =>
        void runDbJobRetentionSweep(db).catch((err) => {
            reportError(err, { tags: { component: "dbq", stage: "retention" } });
            console.error("[dbq] retention sweep failed", err);
        });
    sweepTimer = setInterval(sweep, SWEEP_EVERY_MS);
    sweepTimer.unref();
    setTimeout(sweep, 60_000).unref();

    log.info(tpl`[dbq] runner started (poll ${pollMs()}ms, driver ${redisEnabled() ? "redis" : "postgres"})`,
    );
}

/** Stop polling and wait for the in-flight jobs to finish (shutdown path). */
export async function stopDbJobRunner(): Promise<void> {
    if (pollTimer) clearInterval(pollTimer);
    if (sweepTimer) clearInterval(sweepTimer);
    pollTimer = null;
    sweepTimer = null;
    const draining = pool;
    pool = null;
    if (draining) await draining.drain();
}
