import type { Queue } from "bullmq";
import { enqueueDbJob } from "../dbq/enqueue";
import { createServerSupabase, type Db } from "../supabase";
import {
    EXTRACTION_QUEUE,
    closeExtractionDeliveryQueue,
    getDeliveryQueue,
    type AppJobDelivery,
} from "./appJobsQueue";

/**
 * Tabular-review cell extraction off the request thread.
 *
 * One job == one (review, row) pair — a row is one document or a folder of
 * source documents extracted together. Every job is an extraction.extract row
 * in db_jobs, queued through enqueue_job; with Redis configured its id (and
 * nothing else) is delivered on the EXTRACTION_QUEUE. The job re-derives
 * everything it needs from the database at run time (review columns, current
 * cell state, the row's source documents, the owner's model + API keys), so
 * the payload stays tiny and carries NO secrets. This also makes the job
 * idempotent and retry-safe: on a retry it re-reads cell state and only
 * processes columns that are not already `done`.
 */
export { EXTRACTION_QUEUE };

export interface ExtractionJobData {
    /** tabular_reviews.id the cells belong to. */
    reviewId: string;
    /** The requesting user — whose model + API keys the extraction runs under. */
    userId: string;
    /** tabular_review_rows.id whose columns this job fills. */
    rowId: string;
    /**
     * The generation this job belongs to. The enqueuing request claimed the
     * review's generation lease under this id and stamped the targeted cells
     * with it; the worker renews the lease while it runs, guards its cell
     * writes with it, and releases the lease when no stamped cell is left.
     * Absent only for a job enqueued outside a leased run.
     */
    generationId?: string;
    /**
     * When set, the job targets ONE cell (regenerate-cell) instead of every
     * outstanding column of the row. Single-cell jobs get their own id
     * suffix so they never dedupe against a full-row job for the same row.
     */
    columnIndex?: number;
    /**
     * Set by clear-cells (cancel_extraction_jobs) on a job that was already
     * running. The worker's NEXT attempt re-reads the row and returns without
     * re-claiming the cleared cells. (An in-flight attempt is unaffected:
     * clear-cells drops the cells' generation stamp, so that attempt's
     * terminal writes — guarded by `.eq("generation_id", generationId)` —
     * match no rows.) Never accepted from a request.
     */
    canceled?: boolean;
}

/**
 * The extraction delivery queue. Its jobs carry only a db_jobs id; the
 * stale-cell sweep looks deliveries up by extractionJobId.
 */
export function getExtractionQueue(): Queue<AppJobDelivery> {
    return getDeliveryQueue(EXTRACTION_QUEUE);
}

/**
 * Deterministic id for one (review, row[, column]) extraction: the db_jobs
 * dedupe key and the delivery's BullMQ id. Underscore separator, NOT ':' —
 * BullMQ reserves ':' as its Redis key separator and rejects most
 * colon-containing custom ids. enqueue_job derives the same key in SQL for a
 * signed-in caller and refuses any other.
 */
export function extractionJobId(
    reviewId: string,
    rowId: string,
    columnIndex?: number,
    generationId?: string | null,
): string {
    const rowKey = `extract_${reviewId}_${rowId}`;
    if (columnIndex != null) return `${rowKey}_${columnIndex}`;
    return generationId ? `${rowKey}_${generationId}` : rowKey;
}

/**
 * Queue extraction for one row of a review (three attempts with the runner's
 * backoff). Full-row jobs dedupe within a generation, so a job whose reply
 * was lost cannot swallow a later generation's retry.
 *
 * `db` is the caller's database handle: in user mode the signed-in user's
 * client, so enqueue_job authorises the review and row for them.
 */
export async function enqueueExtraction(
    data: ExtractionJobData,
    db: Db = createServerSupabase(),
) {
    return enqueueDbJob(db, {
        kind: "extraction.extract",
        payload: data as unknown as Record<string, unknown>,
        dedupeKey: extractionJobId(
            data.reviewId,
            data.rowId,
            data.columnIndex,
            data.generationId,
        ),
        maxAttempts: 3,
    });
}

/**
 * Cancellation of queued extraction work for a set of rows — the queue half
 * of clear-cells. Deterministic ids make this a direct lookup: for each row
 * the full-row job (with and without the generation) and every possible
 * single-cell (regenerate) job.
 *
 * clear-cells only calls this once it HOLDS the review's generation lease, so
 * no healthy run is in play. What it reaps is the wreckage of a LAPSED one:
 * jobs a dead or stalled generation left behind, which would otherwise
 * re-fill the row moments after the user blanked it. cancel_extraction_jobs
 * removes the pending ones and marks the running ones canceled (their next
 * attempt honours it); it touches only this review's extraction jobs, and a
 * signed-in caller must be able to edit the review.
 */
export async function removeQueuedExtractionJobs(
    reviewId: string,
    rowIds: string[],
    columnIndexes: number[],
    generationId?: string | null,
    db: Db = createServerSupabase(),
): Promise<{ removed: number; canceled: number }> {
    const jobIds = rowIds.flatMap((rowId) => [
        extractionJobId(reviewId, rowId),
        ...(generationId ? [extractionJobId(reviewId, rowId, undefined, generationId)] : []),
        ...columnIndexes.map((c) => extractionJobId(reviewId, rowId, c)),
    ]);
    if (jobIds.length === 0) return { removed: 0, canceled: 0 };
    // One call deletes the pending rows and stamps a persisted `canceled`
    // marker into running ones; it reports one merged count.
    const { data, error } = await db.rpc("cancel_extraction_jobs", {
        p_review_id: reviewId,
        p_dedupe_keys: jobIds,
    });
    if (error) throw new Error(error.message);
    return { removed: (data as number) ?? 0, canceled: 0 };
}

export function closeExtractionQueue(): Promise<void> {
    return closeExtractionDeliveryQueue();
}
