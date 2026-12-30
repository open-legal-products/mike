import { Worker, type Job } from "bullmq";
import { getRedisConnection, watchQueueErrors } from "../lib/queue/connection";
import { reportError } from "../lib/observability/sentry";
import { asReportableError } from "../lib/httpError";
import {
    APP_JOBS_QUEUE,
    TEXT_JOBS_QUEUE,
    type AppJobDelivery,
} from "../lib/queue/appJobsQueue";
import { dbJobsEnabled, processClaimedJob } from "../lib/dbq/runner";
import { DB_JOB_HANDLERS, DB_JOB_FAILURE_HOOKS } from "../jobs/registry";
import { createServerSupabase } from "../lib/supabase";
import { log } from "../lib/log";
import type { Db, DbJob } from "../lib/dbq/types";
import { requeueLegacyDelivery } from "./legacyDelivery";

const UUID_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The db_jobs id a delivery names, or null. A delivery is trusted for that id
 * and nothing else: every other field is ignored, and the job itself is read
 * from the row the claim returns. Anything that can write to Redis can
 * therefore only ask a worker to claim a row that enqueue_job (or the secret
 * key) already wrote, and only once it is due.
 */
export function deliveredJobId(data: unknown): string | null {
    const id = (data as { dbJobId?: unknown } | null | undefined)?.dbJobId;
    return typeof id === "string" && UUID_RE.test(id) ? id : null;
}

/**
 * The fast half of the DB queue when Redis is configured: BullMQ delivers a
 * db_jobs row id, this worker CLAIMS the row through Postgres and runs it
 * through the shared state machine (processClaimedJob).
 *
 * Claiming through Postgres — not trusting the delivery — is what makes the
 * outbox safe: a duplicate delivery (BullMQ replay, poll backstop racing the
 * delivery, an operator re-enqueue) matches zero rows on the conditional
 * claim and becomes a no-op, as does an id that names no row. A delivery for
 * a row that is not yet due (clock skew on a delayed retry) also claims
 * nothing; the poll backstop runs it when it is due. Delivery jobs themselves
 * never retry (attempts: 1) — the durable record and the poller are the retry
 * mechanism.
 */
export async function runAppJobDelivery(
    data: AppJobDelivery,
    db: Db = createServerSupabase(),
    queueName: string = APP_JOBS_QUEUE,
): Promise<void> {
    // A conversion or extraction an older release left in Redis carries its
    // whole payload and no row: it is written to db_jobs first (legacyDelivery.ts).
    const dbJobId =
        deliveredJobId(data) ?? (await requeueLegacyDelivery(queueName, data, db));
    if (!dbJobId) {
        // Not a delivery this code or the previous release sends (a malformed
        // id, or a payload naming work that no longer exists). Dropped: the
        // payload is never acted on.
        log.warn("app-jobs", "delivery without a db_jobs id dropped", {});
        return;
    }
    const { data: rows, error } = await db.rpc("claim_db_job", {
        p_id: dbJobId,
        p_stale_seconds: 600,
    });
    if (error) {
        // Claim failure (transient DB trouble): do nothing — the row is
        // untouched and the poll backstop will claim it. Reported with its
        // PostgREST code on the cause chain (failure_code), and logged as the
        // same Error OBJECT: a logged message string is new text to the
        // console bridge, which then files a second, context-free event.
        const failure = asReportableError(error, runAppJobDelivery);
        reportError(failure, {
            tags: { component: "app-jobs", stage: "claim" },
            extra: { db_job_id: dbJobId },
            fingerprint: ["app-jobs-claim-failed"],
        });
        console.error("[app-jobs] claim failed", {
            dbJobId,
            error: failure,
        });
        return;
    }
    const job = ((rows ?? []) as DbJob[])[0];
    if (!job) return; // already claimed/finished elsewhere, unknown, or not yet due
    await processClaimedJob(db, DB_JOB_HANDLERS, job, DB_JOB_FAILURE_HOOKS);
}

/**
 * A worker on one delivery queue. App-jobs, conversion and extraction differ
 * only in their queue and concurrency: each delivery is a db_jobs id run by
 * runAppJobDelivery.
 */
export function createDeliveryWorker(
    queueName: string,
    concurrency: number,
    component: string,
): Worker<AppJobDelivery> {
    const worker = new Worker<AppJobDelivery>(
        queueName,
        async (job: Job<AppJobDelivery>) => {
            await runAppJobDelivery(job.data, undefined, queueName);
        },
        {
            connection: getRedisConnection(),
            concurrency,
            stalledInterval: 30_000,
            maxStalledCount: 2,
        },
    );
    watchQueueErrors(worker, "worker");
    worker.on("failed", (job, err) => {
        // Only infrastructure errors land here (processClaimedJob contains
        // handler errors itself); the db_jobs row stays claimable.
        reportError(err, {
            tags: { component, stage: "delivery" },
            extra: { job_id: job?.id },
        });
        console.error(`[${component}] delivery processing failed`, {
            jobId: job?.id,
            err,
        });
    });
    return worker;
}

let workers: Worker<AppJobDelivery>[] = [];

/** Start the worker for each of the app-jobs delivery queues (idempotent). */
export function createAppJobsWorker(): void {
    if (workers.length) return;
    workers = [
        createDeliveryWorker(APP_JOBS_QUEUE, 5, "app-jobs"),
        // One: a process reads one document at a time (lib/extraction). None
        // where requests read documents themselves, without claiming the job.
        ...(dbJobsEnabled()
            ? [createDeliveryWorker(TEXT_JOBS_QUEUE, 1, "app-jobs")]
            : []),
    ];
}

export async function stopAppJobsWorker(): Promise<void> {
    const running = workers;
    workers = [];
    await Promise.all(running.map((worker) => worker.close()));
}
