import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { downloadFile, storageBackendKind, storageFailureClass } from "../../lib/storage";
import { EXTRACTION_MAX_BYTES, ExtractionLimitError, ExtractionBusyError, ExtractionParseError, withBackgroundExtraction } from "../../lib/extraction/isolated";
import { selectInBatches } from "../../lib/batchedQuery";
import { redisEnabled } from "../../lib/dbq/driver";
import { reportDeliveryFailure } from "../../lib/dbq/enqueue";
import { enqueueAppJobDelivery } from "../../lib/queue/appJobsQueue";
import { waitForRedisProducer } from "../../lib/queue/connection";
import { DbJobDeferredError, type Db, type DbJob } from "../../lib/dbq/types";
import { NonRetryableJobError } from "../../lib/dbq/runner";
import { AppError } from "../../lib/appError";
import { markErrorHandled, reportError, setDiagnosticTags, setOperation } from "../../lib/observability/sentry";
import { runIsolated } from "../../lib/dbq/jobScope";
import { logError } from "../../lib/log";
import { safeError } from "../../lib/safeError";
import { requestsActAsUser } from "../../lib/requestAccessMode";

export { extractDocumentText } from "../../lib/extraction/documentText";

/** Extract and publish only while the queued version revision still matches. */
export async function handleDocumentExtractText(db: Db, job: DbJob): Promise<void> {
  setOperation("documents.extract");
  const { versionId, revision } = job.payload;
  if (typeof versionId !== "string" || typeof revision !== "string") return;
  try {
    await withBackgroundExtraction({ waitMs: job.status === "running" ? 60_000 : undefined }, async (extract) => {
      const { data: version, error } = await db.from("document_versions")
        .select("id,storage_path,file_type,filename,content_sha256,text_revision,size_bytes,created_at")
        .eq("id", versionId).eq("text_revision", revision).is("deleted_at", null).maybeSingle();
      if (error) throw error;
      if (!version?.storage_path) return; // superseded/deleted work is a successful no-op
      const fileType = version.file_type || version.filename?.split(".").pop() || "";
      setDiagnosticTags({
        storage_backend: storageBackendKind(),
        text_job_origin: textJobOrigin(job.created_at, version.created_at),
        file_type_class: fileTypeClass(fileType),
        size_bucket: sizeBucket(version.size_bytes),
      });
      // Retrying cannot shrink the file, so too large is final, not a retry.
      if ((version.size_bytes ?? 0) > EXTRACTION_MAX_BYTES) {
        await markTextFailed(db, job, "too_large");
        return;
      }
      const { data: claim, error: claimError } = await db.from("document_version_texts")
        .update({ status: "processing", error_code: null, updated_at: new Date().toISOString() })
        .eq("version_id", versionId).eq("source_revision", revision)
        .in("status", ["pending", "processing", "failed"]).select("version_id").maybeSingle();
      if (claimError) throw claimError;
      if (!claim) return; // already published, replaced, or deleted
      const raw = await downloadFile(version.storage_path).catch((err: unknown) => {
        setDiagnosticTags({ storage_failure: storageFailureClass(err) });
        throw err;
      });
      if (!raw) {
        const failure = storageFailureClass(null);
        setDiagnosticTags({ storage_failure: failure });
        // No storage is configured on this worker, so no object was looked
        // up: another worker, or this one once configured, can read it.
        if (failure === "storage_unconfigured") throw new Error("document_text_storage_unconfigured");
        // The version names a file that storage does not hold. No retry
        // brings it back, so fail once, with a code
        // an operator can find and re-queue (backfill:document-text
        // --retry-failed) after restoring storage, and one warning under its
        // own kind rather than three reports that read like a parser bug.
        // A version replaced or deleted since the claim may have had its file
        // removed: its text row has moved on, so this work is obsolete.
        if (!(await markTextFailed(db, job, "source_unavailable"))) return;
        throw new NonRetryableJobError("document_text_source_unavailable", {
          cause: new AppError("extraction.source_unavailable", "document source file is not in storage"),
          reportLevel: "warning",
        });
      }
      const hash = createHash("sha256").update(Buffer.from(raw)).digest("hex");
      if (version.content_sha256 && version.content_sha256 !== hash) throw new Error("document_text_source_changed");
      let extracted: { text: string; textlessPageCount: number | null };
      try {
        extracted = await extract("documentText", raw, { fileType });
      } catch (err) {
        // The source hash matched, so the parser saw the same bytes it will
        // see on every retry: an unreadable file fails once, not three times.
        // The runner's failure hook marks the text failed. The bytes are the
        // user's (corrupt, encrypted) and nothing in Mike can fix them, so
        // the runner logs this instead of reporting it.
        if (err instanceof ExtractionParseError) throw new NonRetryableJobError("document_text_unreadable", { cause: err, reportLevel: null });
        if (!(err instanceof ExtractionLimitError)) throw err;
        await markTextFailed(db, job, "too_large");
        return;
      }
      const { text, textlessPageCount } = extracted;
      const { error: publishError } = await db.rpc("publish_document_text", {
        p_version_id: versionId, p_revision: revision,
        // PostgreSQL text cannot contain NUL; do not truncate otherwise.
        p_text: text.replaceAll("\0", ""), p_sha256: hash, p_textless_pages: textlessPageCount,
      });
      if (publishError) throw publishError;
    });
  } catch (error) {
    if (error instanceof ExtractionBusyError) {
      // Existing DB-queue deferral refunds the claim attempt and preserves its fence.
      throw new DbJobDeferredError(new Date(Date.now() + 30_000).toISOString(), "document_extraction_busy");
    }
    throw error;
  }
}

/**
 * Coarse, fixed-vocabulary facts about the document a text job read, for its
 * Sentry events (sentryPrivacy.ts DIAGNOSTIC_VOCABULARY). Never the name,
 * path, exact size or any id.
 */
export function fileTypeClass(fileType: string): "pdf" | "word" | "spreadsheet" | "presentation" | "other" {
  switch (fileType.toLowerCase()) {
    case "pdf": return "pdf";
    case "doc": case "docx": case "odt": case "rtf": return "word";
    case "xls": case "xlsx": case "xlsm": case "csv": return "spreadsheet";
    case "ppt": case "pptx": return "presentation";
    default: return "other";
  }
}

export function sizeBucket(bytes: unknown): "under_1mb" | "1mb_to_10mb" | "10mb_to_50mb" | "over_50mb" | "unknown" {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "unknown";
  const mb = bytes / (1024 * 1024);
  return mb < 1 ? "under_1mb" : mb < 10 ? "1mb_to_10mb" : mb < 50 ? "10mb_to_50mb" : "over_50mb";
}

const NEW_VERSION_WINDOW_MS = 10 * 60_000;

/**
 * What queued the job, inferred from timestamps because the payload names
 * only the version: a job created within ten minutes of its version was
 * queued by that version's own write (an upload, an edit). A later one comes
 * from the backfill sweep or from a re-queue of existing content; the two
 * cannot be told apart here.
 */
export function textJobOrigin(jobCreatedAt: unknown, versionCreatedAt: unknown): "new_version" | "requeue_or_backfill" | "unknown" {
  const queued = typeof jobCreatedAt === "string" ? Date.parse(jobCreatedAt) : Number.NaN;
  const written = typeof versionCreatedAt === "string" ? Date.parse(versionCreatedAt) : Number.NaN;
  if (!Number.isFinite(queued) || !Number.isFinite(written)) return "unknown";
  return queued - written <= NEW_VERSION_WINDOW_MS ? "new_version" : "requeue_or_backfill";
}

/**
 * Mark exhausted work failed without overwriting a newer revision or ready
 * text. Answers whether the current revision's text was marked.
 */
async function markTextFailed(db: Db, job: DbJob, errorCode = "extraction_failed"): Promise<boolean> {
  const { versionId, revision } = job.payload;
  if (typeof versionId !== "string" || typeof revision !== "string") return false;
  // The generic code comes from the failure hook, which runs after the handler
  // and must not replace a specific code the handler already recorded.
  const replaceable = errorCode === "extraction_failed" ? ["pending", "processing"] : ["pending", "processing", "failed"];
  const { data, error } = await db.from("document_version_texts")
    .update({ status: "failed", text_content: null, error_code: errorCode, updated_at: new Date().toISOString() })
    .eq("version_id", versionId).eq("source_revision", revision).in("status", replaceable).select("version_id");
  if (error) throw error;
  return (data?.length ?? 0) > 0;
}

/** The runner's failure hook for exhausted text work. */
export async function markDocumentTextFailed(db: Db, job: DbJob): Promise<void> {
  await markTextFailed(db, job);
}

/**
 * How long after the version is written its text job is delivered. The
 * database makes the job due two seconds after that write (queue_document_text),
 * so an edit made in quick steps is read once, and a claim before then finds
 * nothing and leaves the job to the poller, a minute later. Waited out here,
 * from after the commit, and not in BullMQ, which goes by the worker's clock;
 * the rest is margin for timers.
 */
const TEXT_JOB_DELIVERY_DELAY_MS = 2_250;

/**
 * Get the text of versions that were just written read. A database trigger
 * queues that job, so nothing has delivered it: call this once the write has
 * committed. Without it a Redis deployment, whose poller is only a backstop,
 * leaves a new document unindexed for up to a minute. Never throws.
 */
export async function startDocumentTextWork(db: Db, versionIds: string[]): Promise<void> {
  if (process.env.DB_JOBS_ENABLED === "false") {
    await processDocumentTextInline(db, versionIds)
      .catch((err) => logError("document-text", safeError(err)));
  } else if (redisEnabled() && !requestsActAsUser()) {
    // Not awaited: the version is saved, and a Redis that does not answer
    // must not hold up the request that saved it, let alone one saving many.
    // Not for a request that acts as its user: db_jobs is closed to it, and
    // the worker's poller runs the job the trigger queued.
    void deliverTextJobs(db, versionIds);
  }
}

type TextJobRow = { id: string; payload: { versionId: string }; created_at: string };

const CONNECT_TIMEOUT_MS = 5_000;
let connecting: Promise<boolean> | null = null;

async function deliverTextJobs(db: Db, versionIds: string[]): Promise<void> {
  try {
    await sleep(TEXT_JOB_DELIVERY_DELAY_MS, undefined, { ref: false });
    // One wait for all, and nothing handed to BullMQ before it is over: nobody
    // waits for these deliveries, so in an outage BullMQ would hold every one
    // of them until Redis returned, long after the poller had run the jobs.
    connecting ??= waitForRedisProducer(CONNECT_TIMEOUT_MS).finally(() => {
      connecting = null;
    });
    if (!(await connecting)) return;
    const jobs = await selectInBatches<TextJobRow>("document text jobs", versionIds, (batch) =>
      db.from("db_jobs").select("id, payload, created_at")
        .eq("kind", "document.extract_text").eq("status", "pending")
        // One that has run before waits for its retry, which is delivered already.
        .eq("attempts", 0)
        .in("payload->>versionId", batch));
    // Each edit queues a job, and those before it were delivered with theirs.
    const newest = new Map<string, TextJobRow>();
    for (const job of jobs) {
      const other = newest.get(job.payload.versionId);
      if (!other || other.created_at < job.created_at) newest.set(job.payload.versionId, job);
    }
    await Promise.all([...newest.values()].map((job) =>
      enqueueAppJobDelivery(job.id, { kind: "document.extract_text" })));
  } catch (err) {
    reportDeliveryFailure("text delivery failed", "document.extract_text", err);
  }
}

/** Escape-hatch deployments still process durable text work without a runner. */
export async function processDocumentTextInline(db: Db, versionIds?: string[]) {
  if (process.env.DB_JOBS_ENABLED !== "false") return;
  let query = db.from("db_jobs").select("*").eq("kind", "document.extract_text").eq("status", "pending");
  if (versionIds?.length) query = query.in("payload->>versionId", versionIds);
  const { data, error } = await query.order("created_at").limit(versionIds?.length ?? 5);
  if (error) throw error;
  for (const job of (data ?? []) as DbJob[]) {
    // Its own Sentry scope, as the runner gives a job: the handler's
    // operation and storage tags belong to this job alone.
    await runIsolated(() => processInlineJob(db, job));
  }
}

async function processInlineJob(db: Db, job: DbJob): Promise<void> {
  try {
    await handleDocumentExtractText(db, job);
    const { error: doneError } = await db.from("db_jobs").update({ status: "done", finished_at: new Date().toISOString() })
      .eq("id", job.id).eq("status", "pending");
    if (doneError) throw doneError;
  } catch (err) {
    await markDocumentTextFailed(db, job);
    const { error: failedError } = await db.from("db_jobs").update({ status: "failed", last_error: "extraction_failed", finished_at: new Date().toISOString() })
      .eq("id", job.id).eq("status", "pending");
    if (failedError) throw failedError;
    // No runner reports this path: report it as the runner reports a
    // terminal failure (same level, same tags), keep the real error as the
    // cause (its code reaches failure_code), and log the same object so the
    // console bridge files no second event.
    const failure = err instanceof AppError
      ? err
      : new AppError("extraction.failed", "document text extraction failed", { cause: err });
    const level = err instanceof NonRetryableJobError
      ? err.reportLevel
      : err instanceof ExtractionLimitError ? "warning" : "error";
    if (level === null) {
      markErrorHandled(failure);
      console.warn("[document-text-inline] extraction failed", { id: job.id, message: failure.message });
      return;
    }
    reportError(failure, {
      level,
      tags: { component: "dbq", job_kind: job.kind, terminal: true },
      extra: { job_id: job.id },
    });
    console.error("[document-text-inline] extraction failed", failure);
  }
}

/** Queue a bounded, resumable batch of missing text, optionally retrying failures. */
export async function backfillDocumentText(db: Db, options: { limit?: number; retryFailed?: boolean } = {}) {
  const { data, error } = await db.rpc("backfill_document_text", {
    p_limit: options.limit ?? 100, p_retry_failed: options.retryFailed ?? false,
  });
  if (error) throw error;
  await processDocumentTextInline(db);
  return Number(data ?? 0);
}
