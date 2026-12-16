import { createHash } from "node:crypto";
import type { Queue } from "bullmq";
import { enqueueDbJob } from "../dbq/enqueue";
import { createServerSupabase, type Db } from "../supabase";
import {
    CONVERSION_QUEUE,
    closeConversionDeliveryQueue,
    getDeliveryQueue,
    type AppJobDelivery,
} from "./appJobsQueue";

/**
 * Legacy Office (.doc/.ppt) → PDF conversion off the request thread. DOCX and
 * PPTX get no rendition: the browser renders them.
 *
 * Every conversion is a conversion.convert row in db_jobs, queued through
 * enqueue_job. With Redis configured the row's id (and nothing else) is
 * delivered on the CONVERSION_QUEUE, whose worker claims the row and reads
 * the job from it; without Redis the poller runs it.
 */
export { CONVERSION_QUEUE };

export interface ConversionJobData {
    /** documents.id — the row whose status flips processing → ready. */
    documentId: string;
    /** document_versions.id — the row whose pdf_storage_path the worker fills. */
    versionId: string;
    /** Owner — used to derive the converted-PDF storage key. */
    userId: string;
    /** Storage key of the uploaded original (the DOC/PPT). */
    storagePath: string;
    /** "doc" | "ppt". */
    fileType: string;
    /**
     * Storage key the rendition should be written to. Version flows use a
     * per-version key (`converted-pdfs/<user>/<doc>/<slug>.pdf`) so renditions
     * of different versions never collide; when omitted the worker falls back
     * to the document-level `convertedPdfKey`.
     */
    pdfKey?: string;
    /**
     * When false, the worker only fills the version's pdf_storage_path and
     * never touches documents.status. Version add/replace/copy flows use this:
     * their document is already "ready" and a rendition failure must not
     * flip a healthy document to "error". Defaults to true (the initial-upload
     * flow, where the document is parked "processing" until conversion ends).
     */
    finalizeDocumentStatus?: boolean;
}

/**
 * The conversion delivery queue. Its jobs carry only a db_jobs id; the
 * stale-document sweep looks deliveries up by conversionJobId.
 */
export function getConversionQueue(): Queue<AppJobDelivery> {
    return getDeliveryQueue(CONVERSION_QUEUE);
}

/**
 * Deterministic id for a conversion: the db_jobs dedupe key, and the delivery
 * job's BullMQ id. Underscore separator, NOT ':' — BullMQ reserves ':' as its
 * Redis key separator and rejects most colon-containing custom ids.
 *
 * The id is keyed on the version AND the bytes being converted. Replace-file
 * reuses the versionId, so a version-only id makes two replaces inside the
 * conversion window collide: the second enqueue dedupes into the first job,
 * which is still carrying the FIRST upload's storage key. Every upload path
 * mints a fresh storage key (a per-version random slug), so hashing it gives
 * each distinct content its own job while an honest retry of the SAME content
 * still dedupes. enqueue_job derives the same key in SQL for a signed-in
 * caller and refuses any other.
 */
export function conversionJobId(
    versionId: string,
    storagePath: string,
): string {
    const token = createHash("sha256")
        .update(storagePath)
        .digest("hex")
        .slice(0, 12);
    return `convert_${versionId}_${token}`;
}

/**
 * Queue a conversion (three attempts with the runner's backoff). A double
 * submit of the same file dedupes into the live job; a genuine re-upload gets
 * its own. Durable state lives in document_versions/documents.
 *
 * `db` is the caller's database handle: in user mode the signed-in user's
 * client, so enqueue_job authorises the document, version and keys for them.
 */
export async function enqueueConversion(
    data: ConversionJobData,
    db: Db = createServerSupabase(),
) {
    return enqueueDbJob(db, {
        kind: "conversion.convert",
        payload: data as unknown as Record<string, unknown>,
        dedupeKey: conversionJobId(data.versionId, data.storagePath),
        maxAttempts: 3,
    });
}

export function closeConversionQueue(): Promise<void> {
    return closeConversionDeliveryQueue();
}
