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
import type { Db, DbJob } from "../lib/dbq/types";

/**
 * The fast half of the DB queue when Redis is configured: BullMQ delivers a
 * db_jobs row id, this worker CLAIMS the row through Postgres and runs it
 * through the shared state machine (processClaimedJob).
 *
 * Claiming through Postgres — not trusting the delivery — is what makes the
 * outbox safe: a duplicate delivery (BullMQ replay, poll backstop racing the
 * delivery, an operator re-enqueue) matches zero rows on the conditional
 * claim and becomes a no-op. A delivery for a row that is not yet due (clock
 * skew on a delayed retry) also claims nothing; the poll backstop runs it
 * when it is due. Delivery jobs themselves never retry (attempts: 1) — the
 * durable record and the poller are the retry mechanism.
 */
export async function runAppJobDelivery(
    data: AppJobDelivery,
    db: Db = createServerSupabase(),
): Promise<void> {
    const { data: rows, error } = await db.rpc("claim_db_job", {
        p_id: data.dbJobId,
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
            extra: { db_job_id: data.dbJobId },
            fingerprint: ["app-jobs-claim-failed"],
        });
        console.error("[app-jobs] claim failed", {
            dbJobId: data.dbJobId,
            error: failure,
        });
        return;
    }
    const job = ((rows ?? []) as DbJob[])[0];
    if (!job) return; // already claimed/finished elsewhere, or not yet due
    await processClaimedJob(db, DB_JOB_HANDLERS, job, DB_JOB_FAILURE_HOOKS);
}

let workers: Worker<AppJobDelivery>[] = [];

/** Start the worker for each delivery queue (idempotent). */
export function createAppJobsWorker(): void {
    if (workers.length) return;
    workers = [
        createWorker(APP_JOBS_QUEUE, 5),
        // One: a process reads one document at a time (lib/extraction). None
        // where requests read documents themselves, without claiming the job.
        ...(dbJobsEnabled() ? [createWorker(TEXT_JOBS_QUEUE, 1)] : []),
    ];
}

function createWorker(
    queue: string,
    concurrency: number,
): Worker<AppJobDelivery> {
    const worker = new Worker<AppJobDelivery>(
        queue,
        async (job: Job<AppJobDelivery>) => {
            await runAppJobDelivery(job.data);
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
            tags: { component: "app-jobs", stage: "delivery" },
            extra: { job_id: job?.id },
        });
        console.error("[app-jobs] delivery processing failed", {
            jobId: job?.id,
            err,
        });
    });
    return worker;
}

export async function stopAppJobsWorker(): Promise<void> {
    const running = workers;
    workers = [];
    await Promise.all(running.map((worker) => worker.close()));
}
