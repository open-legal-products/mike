import { enqueueDbJob } from "../lib/dbq/enqueue";
import type { Db } from "../lib/dbq/types";
import { CONVERSION_QUEUE, EXTRACTION_QUEUE } from "../lib/queue/appJobsQueue";
import { conversionJobId } from "../lib/queue/conversionQueue";
import { extractionJobId } from "../lib/queue/extractionQueue";
import { log } from "../lib/log";

// Releases before the db_jobs outbox carried a conversion's or an
// extraction's whole payload through Redis, on the queues that now carry
// db_jobs ids. Jobs such a release left waiting or delayed in Redis at deploy
// have no db_jobs row, so a worker that only claimed rows would acknowledge
// and lose them. A delivery in that shape is written to db_jobs (with the key
// a new enqueue would use, so it collapses into an equal live job) and then
// runs like any other row.
//
// The payload is checked against the database first, as enqueue_job checks a
// signed-in request's: the version must still hold that file, and the row must
// belong to that review in its current generation. A forged delivery can
// therefore only ask for work an earlier request already set up.

const UUID_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Payload = Record<string, unknown>;

function isUuid(value: unknown): value is string {
    return typeof value === "string" && UUID_RE.test(value);
}

function onlyKeys(data: Payload, allowed: readonly string[]): boolean {
    return Object.keys(data).every((key) => allowed.includes(key));
}

function optionalString(value: unknown): boolean {
    return value === undefined || (typeof value === "string" && value.length <= 1024);
}

async function conversionPayload(data: Payload, db: Db): Promise<Payload | null> {
    const { documentId, versionId, userId, storagePath, fileType, pdfKey, finalizeDocumentStatus } = data;
    if (
        !onlyKeys(data, ["documentId", "versionId", "userId", "storagePath", "fileType", "pdfKey", "finalizeDocumentStatus"]) ||
        !isUuid(documentId) || !isUuid(versionId) || !isUuid(userId) ||
        typeof storagePath !== "string" || !optionalString(storagePath) ||
        typeof fileType !== "string" || !/^[a-z0-9]{1,16}$/.test(fileType) ||
        !optionalString(pdfKey) ||
        (finalizeDocumentStatus !== undefined && typeof finalizeDocumentStatus !== "boolean")
    ) {
        return null;
    }
    const prefix = `converted-pdfs/${userId}/${documentId}`;
    if (
        typeof pdfKey === "string" &&
        pdfKey !== `${prefix}.pdf` &&
        !new RegExp(`^${prefix}/[A-Za-z0-9_-]{1,64}\\.pdf$`).test(pdfKey)
    ) {
        return null;
    }
    const { data: version, error } = await db
        .from("document_versions")
        .select("id")
        .eq("id", versionId)
        .eq("document_id", documentId)
        .eq("storage_path", storagePath)
        .is("deleted_at", null)
        .maybeSingle();
    if (error) throw error;
    return version ? data : null;
}

async function extractionPayload(data: Payload, db: Db): Promise<Payload | null> {
    const { reviewId, userId, rowId, generationId, columnIndex, canceled } = data;
    if (
        !onlyKeys(data, ["reviewId", "userId", "rowId", "generationId", "columnIndex", "canceled"]) ||
        !isUuid(reviewId) || !isUuid(userId) || !isUuid(rowId) ||
        (generationId !== undefined && !isUuid(generationId)) ||
        (columnIndex !== undefined &&
            !(Number.isInteger(columnIndex) && (columnIndex as number) >= 0 && (columnIndex as number) <= 100_000))
    ) {
        return null;
    }
    // Cleared by clear-cells before it ran: the old worker returned at once.
    if (canceled === true) return null;
    const { data: row, error } = await db
        .from("tabular_review_rows")
        .select("id")
        .eq("id", rowId)
        .eq("review_id", reviewId)
        .maybeSingle();
    if (error) throw error;
    if (!row) return null;
    if (generationId !== undefined) {
        const { data: review, error: reviewError } = await db
            .from("tabular_reviews")
            .select("active_generation_id")
            .eq("id", reviewId)
            .maybeSingle();
        if (reviewError) throw reviewError;
        if (review?.active_generation_id !== generationId) return null;
    }
    const { canceled: _dropped, ...payload } = data;
    return payload;
}

/**
 * The db_jobs id for a delivery a previous release left in Redis, after
 * writing its row; null when the delivery is not one it sent, or names work
 * that no longer exists. Throws on database failure, so BullMQ retries the
 * delivery rather than losing it.
 */
export async function requeueLegacyDelivery(
    queueName: string,
    data: unknown,
    db: Db,
): Promise<string | null> {
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    const legacy = data as Payload;
    let job: { kind: string; payload: Payload; dedupeKey: string } | null = null;
    if (queueName === CONVERSION_QUEUE) {
        const payload = await conversionPayload(legacy, db);
        if (payload) {
            job = {
                kind: "conversion.convert",
                payload,
                dedupeKey: conversionJobId(payload.versionId as string, payload.storagePath as string),
            };
        }
    } else if (queueName === EXTRACTION_QUEUE) {
        const payload = await extractionPayload(legacy, db);
        if (payload) {
            job = {
                kind: "extraction.extract",
                payload,
                dedupeKey: extractionJobId(
                    payload.reviewId as string,
                    payload.rowId as string,
                    payload.columnIndex as number | undefined,
                    payload.generationId as string | undefined,
                ),
            };
        }
    }
    if (!job) return null;
    const queued = await enqueueDbJob(db, { ...job, maxAttempts: 3 });
    log.info("app-jobs", "previous release's delivery moved to db_jobs", {
        kind: job.kind,
        dbJobId: queued.id,
        deduped: queued.deduped,
    });
    return queued.id;
}
