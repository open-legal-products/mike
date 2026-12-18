import { redisEnabled } from "../dbq/driver";
import { mapWithConcurrency } from "../concurrency";
import { withRedisTimeout } from "./connection";
import { getConversionQueue } from "./conversionQueue";
import { getExtractionQueue } from "./extractionQueue";

/**
 * Of these conversion or extraction job ids, the ones an earlier release
 * left queued in Redis.
 *
 * A release before the db_jobs outbox queued the whole job in Redis under
 * this id, with no db_jobs row until a worker delivers it
 * (workers/legacyDelivery.ts). The stale-work sweeps judge liveness by the
 * db_jobs row, so without this they would close a document or a generation
 * whose job is still waiting after an upgrade. A current delivery carries
 * only a row id (`dbJobId`) and proves nothing: its row decides. Throws when
 * Redis does not answer; callers treat that as live.
 */
export async function queuedRedisJobs(
    kind: "conversion" | "extraction",
    jobIds: readonly string[],
): Promise<string[]> {
    if (!redisEnabled() || jobIds.length === 0) return [];
    const queue = kind === "conversion" ? getConversionQueue() : getExtractionQueue();
    const found = await mapWithConcurrency(jobIds, 8, async (jobId) => {
        const job = await withRedisTimeout(`${kind} job lookup`, () => queue.getJob(jobId));
        const data = job?.data as Record<string, unknown> | undefined;
        return data && typeof data === "object" && !("dbJobId" in data) ? jobId : null;
    });
    return found.filter((jobId): jobId is string => jobId !== null);
}
