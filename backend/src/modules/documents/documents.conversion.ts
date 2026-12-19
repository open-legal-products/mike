// conversion body — implementation behind the module facade.
import { enqueueDbJob } from "../../lib/dbq/enqueue";
import { type ConversionJobData } from "../../lib/queue/conversionQueue";
import { downloadFile, uploadFile } from "../../lib/storage";
import { docxToPdf, convertedPdfKey } from "../../lib/convert";
import { markStage, reportError, setOperation } from "../../lib/observability/sentry";
import { createServerSupabase, type Db } from "../../lib/supabase";
import { log } from "../../lib/log";

/**
 * Convert one stored legacy Office file (.doc/.ppt) to PDF and finalize the
 * document. DOCX and PPTX are never queued: the browser renders them.
 *
 * Extracted from the worker callback so it can be unit-tested with injected
 * deps. Mirrors the synchronous upload path's semantics: a *conversion*
 * failure is non-fatal — the document is still usable (just without a PDF
 * rendition), so we still flip it to "ready".
 *
 * WHAT IS AND IS NOT SWALLOWED. Exactly one thing is non-fatal: LibreOffice
 * failing to render the document. Everything else — a missing original, a
 * failed upload of the rendition, a failed database write — is thrown, because
 * those are the failures a retry can actually fix, and a retry budget only
 * protects the code it wraps. The earlier shape put the upload and both
 * updates inside the conversion try/catch and ignored the updates' `error`
 * field, so a storage blip or a DB hiccup was logged as "DOCX→PDF failed" and
 * the job reported success: no rendition, no retry, and (on the initial-upload
 * flow) a document flipped to "ready" that would never get its PDF.
 */
export async function runConversionJob(
    data: ConversionJobData,
    db: Db = createServerSupabase(),
): Promise<void> {
    setOperation("documents.convert");
    const { documentId, versionId, userId, storagePath } = data;
    const finalize = data.finalizeDocumentStatus !== false;

    const original = await downloadFile(storagePath);
    if (!original) {
        // Transient (eventual-consistency) or a real miss — let BullMQ retry.
        throw new Error(
            `[conversion-worker] original not found at ${storagePath}`,
        );
    }

    let pdfBuf: Buffer | null = null;
    try {
        markStage("docx-to-pdf");
        pdfBuf = await docxToPdf(Buffer.from(original));
    } catch (err) {
        // Conversion failure is non-fatal (mirrors the sync path): the version
        // stays usable without a PDF rendition. Retrying LibreOffice on the
        // same bytes just fails the same way.
        reportError(err, {
            level: "warning",
            tags: { component: "conversion-worker", stage: "docx-to-pdf" },
            extra: { document_id: documentId, version_id: versionId },
            fingerprint: ["conversion-worker-docx-to-pdf"],
        });
        console.error(
            "[conversion-worker] DOCX→PDF failed; finalizing without a PDF rendition",
            { err, documentId, versionId },
        );
    }

    if (pdfBuf) {
        const pdfKey = data.pdfKey ?? convertedPdfKey(userId, documentId);
        // The rendition is written where the job says: only ever under the
        // rendition prefix for this user and document.
        if (!isRenditionKeyFor(pdfKey, userId, documentId)) {
            throw new Error("[conversion-worker] refusing a rendition key outside the document's namespace");
        }
        await uploadFile(
            pdfKey,
            pdfBuf.buffer.slice(
                pdfBuf.byteOffset,
                pdfBuf.byteOffset + pdfBuf.byteLength,
            ) as ArrayBuffer,
            "application/pdf",
        );
        // Fenced on the storage key this job converted. Replace-file reuses
        // the versionId, so two conversions of one version can be in flight;
        // whichever finishes last would otherwise win, and that can be the
        // one holding the OLDER bytes. Matching on storage_path means a job
        // whose source is no longer the version's current file writes nothing
        // (zero rows matched is not an error — it is the point).
        const { data: updated, error } = await db
            .from("document_versions")
            .update({ pdf_storage_path: pdfKey })
            .eq("id", versionId)
            .eq("storage_path", storagePath)
            .eq("document_id", documentId)
            .is("deleted_at", null)
            .select("id")
            .maybeSingle();
        if (error || !updated) {
            // A deleted/replaced version cannot accept this late rendition.
            // The reference-aware cleanup job also safely handles an ambiguous
            // database failure: it keeps the PDF if a live row did commit it.
            await enqueueDbJob(db, {
                kind: "document.cleanup",
                payload: { versionId, keys: [pdfKey] },
            });
        }
        if (error)
            throw new Error(
                `[conversion-worker] version rendition update failed: ${error.message}`,
            );
    }

    // Only the initial-upload flow (finalize) has a document parked
    // "processing" waiting on this job.
    if (finalize) {
        const { error } = await db
            .from("documents")
            .update({
                status: "ready",
                updated_at: new Date().toISOString(),
            })
            .eq("id", documentId);
        if (error)
            throw new Error(
                `[conversion-worker] document finalize failed: ${error.message}`,
            );
    }
    if (pdfBuf)
        log.info("conversion-worker", "converted", { documentId, versionId });
}

/**
 * Move a document to a terminal status (e.g. "error"). Extracted so the
 * permanent-failure path is unit-testable without a live queue/Redis.
 */
export async function setDocumentTerminalStatus(
    db: Db,
    documentId: string,
    status: string,
): Promise<void> {
    await db
        .from("documents")
        .update({ status, updated_at: new Date().toISOString() })
        .eq("id", documentId);
}

const KEY_SLUG = "[A-Za-z0-9_-]{1,64}";

/** convertedPdfKey's forms for this user and document: one segment at most. */
export function isRenditionKeyFor(key: string, userId: string, documentId: string): boolean {
    const prefix = `converted-pdfs/${userId}/${documentId}`;
    if (!key.startsWith(prefix)) return false;
    return new RegExp(`^(?:\\.pdf|/${KEY_SLUG}\\.pdf)$`).test(key.slice(prefix.length));
}
