import { Queue } from "bullmq";
import type IORedis from "ioredis";
import { getRedisProducerConnection, withRedisTimeout, watchQueueErrors } from "./connection";

/**
 * BullMQ *delivery* queues for the DB-backed registry jobs (audit, deletion,
 * storage cleanup, exports, conversion, extraction, …) — the fast half of the
 * transactional-outbox pattern.
 *
 * The db_jobs row is the durable record and the ONLY authority on execution:
 * a delivery carries nothing but the row's id, so a worker picks it up
 * immediately instead of waiting for the poller. The worker claims the row
 * through Postgres (claim_db_job) and reads everything else from it, so a
 * lost delivery is recovered by the poll backstop, a duplicated delivery
 * claims zero rows, and a delivery forged by anything that can reach Redis
 * can only make a worker claim a row that was already queued through
 * enqueue_job. Consequently these jobs need no BullMQ retries (attempts: 1)
 * and no history (removed on completion either way).
 *
 * Conversion and extraction keep their own queues, and so their own worker
 * concurrency: a long tabular run must not hold every slot that the audit
 * trail, exports and account erasure share.
 */
export const APP_JOBS_QUEUE = "app-jobs";
/** Legacy Office → PDF conversion deliveries (conversion.convert rows). */
export const CONVERSION_QUEUE = "document-conversion";
/** Tabular cell extraction deliveries (extraction.extract rows). */
export const EXTRACTION_QUEUE = "tabular-extraction";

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
    /** db_jobs.id to claim and run. Nothing else is read from a delivery. */
    dbJobId: string;
}

const QUEUE_BY_KIND: Readonly<Record<string, string>> = {
    "conversion.convert": CONVERSION_QUEUE,
    "extraction.extract": EXTRACTION_QUEUE,
};

/** The delivery queue a job kind's ids travel on. */
export function deliveryQueueName(kind?: string | null): string {
    return (kind && QUEUE_BY_KIND[kind]) || queueNameFor(kind ?? undefined);
}

const queues = new Map<
    string,
    { queue: Queue<AppJobDelivery>; connection: IORedis }
>();

export function getDeliveryQueue(name: string): Queue<AppJobDelivery> {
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

export function getAppJobsQueue(
    name: string = APP_JOBS_QUEUE,
): Queue<AppJobDelivery> {
    return getDeliveryQueue(name);
}

/**
 * Deliver one db_jobs row id, optionally delayed (used to redeliver a retry
 * at its backoff time). The jobId carries the attempt so a retry's delivery
 * never dedupes against a still-draining earlier delivery of the same row;
 * `jobId` overrides it (conversion and extraction use the row's dedupe key,
 * which is also what their stale-work sweeps look a job up by).
 * Pass the row's `kind` where it may be one with a queue of its own.
 */
export function enqueueAppJobDelivery(
    dbJobId: string,
    opts?: {
        delayMs?: number;
        attempt?: number;
        /** The row's kind, which picks its delivery queue. */
        kind?: string | null;
        jobId?: string;
    },
) {
    // Deadline-bounded: this runs on request threads (chat audit fan-out,
    // account deletion, export scheduling). The db_jobs row is already
    // committed, so a timeout here costs latency on the job, never the job.
    return withRedisTimeout("app-jobs delivery", () =>
        getDeliveryQueue(deliveryQueueName(opts?.kind)).add(
            "deliver",
            { dbJobId },
            {
                // Underscores, not ':' — BullMQ reserves ':' in custom ids.
                jobId: opts?.jobId ?? `dbjob_${dbJobId}_${opts?.attempt ?? 0}`,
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

async function closeDeliveryQueue(name: string): Promise<void> {
    const held = queues.get(name);
    if (!held) return;
    queues.delete(name);
    await held.queue.close();
}

/** The shared queue and text extraction's: both are the app-jobs worker's. */
export async function closeAppJobsQueue(): Promise<void> {
    await Promise.all([APP_JOBS_QUEUE, TEXT_JOBS_QUEUE].map(closeDeliveryQueue));
}

export function closeConversionDeliveryQueue(): Promise<void> {
    return closeDeliveryQueue(CONVERSION_QUEUE);
}

export function closeExtractionDeliveryQueue(): Promise<void> {
    return closeDeliveryQueue(EXTRACTION_QUEUE);
}
