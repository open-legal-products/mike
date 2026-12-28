import { Queue } from "bullmq";
import type IORedis from "ioredis";
import { getRedisProducerConnection, withRedisTimeout, watchQueueErrors } from "./connection";

/**
 * BullMQ *delivery* queue for the DB-backed registry jobs (audit, deletion,
 * storage cleanup, exports, …) — the fast half of the transactional-outbox
 * pattern.
 *
 * The db_jobs row is the durable record and the ONLY authority on execution:
 * this queue merely carries the row's id to a worker immediately instead of
 * waiting for the poller. The worker claims the row through Postgres
 * (claim_db_job), so a lost delivery is recovered by the poll backstop and a
 * duplicated delivery claims zero rows. Consequently these jobs need no
 * BullMQ retries (attempts: 1) and no history (removed on completion either
 * way).
 */
export const APP_JOBS_QUEUE = "app-jobs";

/**
 * Text extraction has a queue and a worker of its own. A process reads one
 * document at a time, so a bulk upload's deliveries would fill every slot of
 * the shared worker waiting for that turn, and hold up exports and deletions.
 */
export const TEXT_JOBS_QUEUE = "app-jobs-text";

function queueNameFor(kind: string | undefined): string {
    // Its worker does not run where requests read documents themselves; a retry
    // left over from before that was set stays with the shared one.
    return kind === "document.extract_text" && process.env.DB_JOBS_ENABLED !== "false"
        ? TEXT_JOBS_QUEUE
        : APP_JOBS_QUEUE;
}

export interface AppJobDelivery {
    /** db_jobs.id to claim and run. */
    dbJobId: string;
}

const queues = new Map<
    string,
    { queue: Queue<AppJobDelivery>; connection: IORedis }
>();

export function getAppJobsQueue(
    name: string = APP_JOBS_QUEUE,
): Queue<AppJobDelivery> {
    // The producer connection is replaced when it wedges (see connection.ts);
    // a Queue still holding the dead client can never deliver again, so
    // compare identity on every call and rebuild on a fresh connection.
    const connection = getRedisProducerConnection();
    const current = queues.get(name);
    if (current?.connection === connection) return current.queue;
    if (current) {
        void Promise.resolve()
            .then(() => current.queue.close())
            .catch(() => {});
    }
    const queue = new Queue<AppJobDelivery>(name, { connection });
    watchQueueErrors(queue, "producer", name);
    queues.set(name, { queue, connection });
    // BullMQ keeps a first connection that failed for good: every later add
    // would fail with it, on a connection that has long recovered.
    queue.waitUntilReady().catch(() => {
        if (queues.get(name)?.queue !== queue) return;
        queues.delete(name);
        void queue.close().catch(() => {});
    });
    return queue;
}

/**
 * Deliver one db_jobs row id, optionally delayed (used to redeliver a retry
 * at its backoff time). The jobId carries the attempt so a retry's delivery
 * never dedupes against a still-draining earlier delivery of the same row.
 * Pass the row's `kind` where it may be one with a queue of its own.
 */
export function enqueueAppJobDelivery(
    dbJobId: string,
    opts?: { delayMs?: number; attempt?: number; kind?: string },
) {
    // Deadline-bounded: this runs on request threads (chat audit fan-out,
    // account deletion, export scheduling). The db_jobs row is already
    // committed, so a timeout here costs latency on the job, never the job.
    return withRedisTimeout("app-jobs delivery", () =>
        getAppJobsQueue(queueNameFor(opts?.kind)).add(
            "deliver",
            { dbJobId },
            {
                // Underscores, not ':' — see conversionJobId's note on BullMQ ids.
                jobId: `dbjob_${dbJobId}_${opts?.attempt ?? 0}`,
                attempts: 1,
                ...(opts?.delayMs && opts.delayMs > 0
                    ? { delay: opts.delayMs }
                    : {}),
                removeOnComplete: true,
                removeOnFail: true,
            },
        ),
    );
}

export async function closeAppJobsQueue(): Promise<void> {
    const open = [...queues.values()];
    queues.clear();
    await Promise.all(open.map(({ queue }) => queue.close()));
}
