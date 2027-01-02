import {
  completeInlineDocumentCleanup,
  createDocumentVersion,
  isHeldFileError,
  isLocalFileVersion,
  localFileInUse,
  updateDocumentVersion,
  withLocalDocumentLock,
} from "../documents/documents.service";
// Background processing for sealed upload-session files.
//
// The upload protocol has two halves: the HTTP control plane in
// uploads.routes.ts / uploads.sessions.ts, which hands the browser signed URLs
// and seals what it uploads, and this file, which turns a sealed object into
// the document, version, or replacement the session asked for. It runs on the
// worker (see workerRuntime.ts, which reaches it through uploads.service.ts),
// not on a request, so everything here is DB + storage orchestration with no
// req/res in sight.

import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, open, readdir, readFile, rm, stat } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";

import { resolveContentOrgId } from "../../lib/access";
import { AppError } from "../../lib/appError";
import { recordAudit } from "../../lib/audit";
import { loadCreatorProfiles } from "../../lib/userLookup";
import { enqueueDbJob, enqueueStorageCleanup } from "../../lib/dbq/enqueue";
import { runIsolated } from "../../lib/dbq/jobScope";
import { convertedPdfKey, officeFileToPdf } from "../../lib/convert";
import {
  markStage,
  reportError,
  setOperation,
} from "../../lib/observability/sentry";
import { createPollFailureGate } from "../../lib/observability/pollFailureGate";
import { asReportableError, withResponseStatus } from "../../lib/httpError";
import { shouldConvertToPdf } from "../../lib/documentTypes";
import { countPagesWithoutText } from "../../lib/pdfText";
import { uploadJobWallClockMs } from "../../lib/runtimeConfig";
import {
  copyFile,
  createFileReadStream,
  deleteFileBestEffort,
  deleteFilesBestEffort,
  StorageOperationError,
  storageKey,
  uploadFileFromPath,
  versionStorageKey,
} from "../../lib/storage";
import { createServerSupabase, type Db } from "../../lib/supabase";
import { ExtractionBusyError, ExtractionLimitError, withBackgroundExtraction } from "../../lib/extraction/isolated";
import { isAllocationFailure } from "../../lib/extraction/limits";
import { MAX_UPLOAD_SIZE_BYTES, UPLOAD_VERIFICATION_LEASE_SECONDS, type UploadSessionRequest } from "./uploads.manifest";
import { validateDestinationAccess, validateSkillAssetAccess } from "./uploads.access";
import { startClaimLoop } from "./uploads.claimLoop";
import { listenForRemoteUploadJobs, notifyUploadJobDueAt, onUploadJobQueued } from "./uploads.wake";
import { DB_REFUSAL_TEXT, dbRefusalKind, dbRefusalMessage } from "../../lib/dbRefusal";

type UploadSessionRow = {
  id: string;
  user_id: string;
  user_email: string | null;
  purpose: UploadSessionRequest["purpose"];
  destination: Record<string, unknown>;
  status: string;
};

type UploadFileRow = {
  id: string;
  session_id: string;
  resource_id: string;
  client_id: string;
  filename: string;
  file_type: string;
  content_type: string;
  expected_size_bytes: number;
  sealed_storage_path: string;
  target_folder_id: string | null;
  status: string;
  error_code: string | null;
  /**
   * When the worker wrote the destination documents row for this file. Null
   * until then, so a retry can tell "never created" from "created, then
   * deleted by the user" — the attempt counter cannot make that distinction.
   */
  document_created_at: string | null;
};

type UploadJobRow = {
  id: string;
  session_id: string;
  file_id: string;
  attempts: number;
  locked_by: string | null;
};

export const UPLOAD_JOB_MAX_ATTEMPTS = 3;
// A running job renews its lease every minute (UPLOAD_WORKER_HEARTBEAT_MS),
// so the lease only has to outlast a few missed renewals. It is how long a
// job whose worker died waits before another worker takes it over.
export const UPLOAD_JOB_LEASE_SECONDS = 5 * 60;
// Same bounds as the background text jobs (documents.textJobs.ts): wait up
// to a minute for the parser, then try again later without spending one of
// the job's attempts.
const PARSER_SLOT_WAIT_MS = 60_000;
const PARSER_BUSY_RETRY_MS = 30_000;
// An empty queue is polled at 1 s. A worker that hears the queue signal
// (uploads.wake.ts) is told about every job its own process queues or
// requeues, so its idle poll is only a backstop and doubles to this ceiling.
const UPLOAD_WORKER_POLL_MS = 1_000;
const UPLOAD_WORKER_MAX_IDLE_POLL_MS = 15_000;
/** Ceiling for the idle poll interval while every iteration keeps failing. */
const UPLOAD_WORKER_MAX_BACKOFF_MS = 30_000;
const UPLOAD_WORKER_HEARTBEAT_MS = 60_000;
const UPLOAD_SESSION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
// Outlasts the longest a job may run (UPLOAD_JOB_WALL_CLOCK_MS, at most an
// hour), so a running job's files are never removed from under it.
const UPLOAD_TEMP_RETENTION_MS = 60 * 60 * 1000;
// A job that has not renewed its lease for this long lost its worker, or ran
// past its wall-clock budget.
const UPLOAD_JOB_SILENT_MS = 3 * UPLOAD_WORKER_HEARTBEAT_MS;
/** Jobs this process has reported as abandoned, so each is reported once. */
const reportedAbandonedJobs = new Set<string>();
const TERMINAL_UPLOAD_ERROR_CODES = new Set([
  "direct_upload_failed",
  "size_mismatch",
  "content_type_mismatch",
  "invalid_pdf_file",
  "invalid_docx_package",
  "document_too_large",
  // The destination document no longer exists. Retrying cannot make it exist
  // again — it can only put it back, which is the bug this code prevents.
  "document_deleted",
  "document_changed",
  "upload_destination_changed",
]);

/**
 * The document this upload was destined for was deleted while it processed.
 *
 * Less a failure of the upload than a race the user already resolved: they
 * asked for the document to go, and it went. The only correct outcome is to
 * stop, mark the file failed, and clean up whatever bytes this job wrote —
 * never to recreate the row.
 */
class DeletedDocumentError extends AppError {
  /** Objects this job uploaded that nothing will reference now. */
  readonly orphanedKeys: string[];

  constructor(documentId: string, orphanedKeys: (string | null)[] = []) {
    super("upload.document_deleted", `document_deleted:${documentId}`);
    this.orphanedKeys = orphanedKeys.filter(
      (key): key is string => typeof key === "string" && key.length > 0,
    );
  }
}

class ChangedDocumentError extends AppError {
  constructor(readonly orphanedKeys: string[] = []) {
    super("upload.document_changed", "document_changed");
  }
}

/**
 * Desktop: the person's file is open in another program that will not let it
 * be replaced (Word on Windows), or is read-only. Nothing is wrong with the
 * save and nothing was written; trying the same job again would only find the
 * file still held, so the editor is told and the person saves again.
 */
class LocalFileHeldError extends AppError {
  constructor(options?: { cause?: unknown }) {
    super("upload.local_file_held", "local_file_held", options);
  }
}

class UploadDestinationChangedError extends AppError {
  constructor(readonly stagedKeys: string[] = []) {
    super("upload.destination_changed", "upload_destination_changed");
  }
}

// A retry can stage the same keys a previous attempt already committed.
// Both the durable job and its inline fallback check live references.
async function cleanupStagedFiles(db: Db, error: unknown) {
  if (!(error instanceof UploadDestinationChangedError)) return;
  const keys = error.stagedKeys;
  if (!keys.length) return;
  if (process.env.DB_JOBS_ENABLED !== "false") {
    try {
      await enqueueDbJob(db, { kind: "document.cleanup", payload: { keys } });
      return;
    } catch (cause) {
      reportError(cause, { tags: { component: "upload-worker", stage: "enqueue-cleanup" } });
    }
  }
  await completeInlineDocumentCleanup(db, keys);
}

// A signed session may wait in the queue while the skill is published or
// an edit grant is revoked. Recheck before copying any bytes. A failed read
// remains retryable, a refused destination must end this session's attempt.
async function recheckDestination(
  db: Db,
  session: UploadSessionRow,
  file: UploadFileRow,
) {
  const access = await validateDestinationAccess(
    { purpose: session.purpose, destination: session.destination, files: [file] },
    session.user_id,
    session.user_email ?? undefined,
    db,
  );
  if (access.ok) return access;
  if (access.kind === "internal") throw access.error;
  throw new UploadDestinationChangedError();
}

class InvalidPdfFileError extends Error {
  constructor() {
    super("invalid_pdf_file");
    this.name = "InvalidPdfFileError";
  }
}

class DocxValidationError extends AppError {
  constructor(
    readonly code: "invalid_docx_package" | "document_too_large" | "processing_failed",
    cause?: unknown,
  ) {
    super("upload.docx_validation_failed", code, { cause });
  }
}

async function validateDocxFile(artifact: SealedFileArtifact): Promise<void> {
  // Bound the compressed source before reading it. Reuse the parser's
  // existing admission and OS budgets.
  if (artifact.size > MAX_UPLOAD_SIZE_BYTES) throw new DocxValidationError("invalid_docx_package");
  try {
    // Wait for the parser as the background text jobs do; a validation queued
    // behind another file's parse is not a failure. The background gate lets
    // one upload at a time into the parser's own queue, so a batch of
    // UPLOAD_PROCESSING_CONCURRENCY workers cannot fill it and turn away
    // interactive parses. Only that one upload holds its (size-bounded)
    // bytes while it waits; the rest wait outside the gate holding nothing.
    await withBackgroundExtraction({ waitMs: PARSER_SLOT_WAIT_MS }, async (extract) => {
      const bytes = await readFile(artifact.filePath);
      const result = await extract("validateDocxPackage", bytes.buffer.slice(
        bytes.byteOffset, bytes.byteOffset + bytes.byteLength,
      ) as ArrayBuffer);
      if (!result.valid) throw new DocxValidationError("invalid_docx_package");
    });
  } catch (error) {
    // Still busy after the wait: processUploadJob requeues without charging
    // an attempt, so it must arrive unwrapped.
    if (error instanceof DocxValidationError || error instanceof ExtractionBusyError) throw error;
    // Unexpected child/I/O failures remain retryable, not malformed.
    throw new DocxValidationError(
      error instanceof ExtractionLimitError || isAllocationFailure(error)
        ? "document_too_large" : "processing_failed",
      error,
    );
  }
}

const PDF_HEADER_SIGNATURE = Buffer.from("%PDF-");
// ISO 32000 lets a reader accept the header anywhere in the first 1024 bytes
// (Annex H, implementation note 13), and pdf.js — which renders and page-counts
// these files downstream — scans exactly that window.
const PDF_HEADER_SEARCH_WINDOW_BYTES = 1024;

async function hasPdfSignature(filePath: string): Promise<boolean> {
  const handle = await open(filePath, "r");
  try {
    const window = Buffer.alloc(PDF_HEADER_SEARCH_WINDOW_BYTES);
    const { bytesRead } = await handle.read(window, 0, window.length, 0);
    return window.subarray(0, bytesRead).indexOf(PDF_HEADER_SIGNATURE) !== -1;
  } finally {
    await handle.close();
  }
}

// Refuse bytes that cannot be a PDF (a renamed .txt, a ZIP, a truncated or
// empty file) before anything is written for them. The signature search is
// the cheap path; when it misses, the decision is handed to the same parser
// that renders the file downstream, because pdf.js keeps going without a
// header and rebuilds the cross-reference table by scanning, so a file it
// can open must never be refused here as "not a PDF".
async function validatePdfFile(filePath: string): Promise<void> {
  if (await hasPdfSignature(filePath)) return;
  if ((await countPdfPages(filePath)) !== null) return;
  throw new InvalidPdfFileError();
}

/**
 * create_document_version raises document_not_found (P0002) when the parent
 * row is gone. Before the lifecycle RPCs the same race surfaced as a foreign
 * key violation (23503) on the versions insert; both are recognised so this
 * still holds if a caller ever inserts directly again.
 */
function isMissingDocumentError(error: unknown): boolean {
  if (dbRefusalKind(error) === "not_found") return true;
  if ((error as { code?: unknown } | null)?.code === "23503") return true;
  return dbRefusalMessage(error).includes(DB_REFUSAL_TEXT.documentNotFound);
}

type SealedFileArtifact = {
  directory: string;
  filePath: string;
  size: number;
  sha256: string;
};

async function countPdfPages(filePath: string): Promise<number | null> {
  let loadingTask:
    | {
        promise: Promise<{ numPages: number }>;
        destroy?: () => Promise<void>;
      }
    | undefined;
  try {
    const pdfjsLib = await import("pdfjs-dist/legacy/build/pdf.mjs" as string);
    loadingTask = (
      pdfjsLib as unknown as {
        getDocument: (options: unknown) => {
          promise: Promise<{ numPages: number }>;
          destroy?: () => Promise<void>;
        };
      }
    ).getDocument({ url: pathToFileURL(filePath).href });
    const pdf = await loadingTask.promise;
    return pdf.numPages;
  } catch {
    return null;
  } finally {
    await loadingTask?.destroy?.().catch(() => {});
  }
}

// Measured once at upload so the document list can flag scanned PDFs without
// re-reading them. Null when the PDF cannot be parsed.
async function countTextlessPdfPages(filePath: string): Promise<number | null> {
  try {
    const bytes = await readFile(filePath);
    return await countPagesWithoutText(
      bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength,
      ) as ArrayBuffer,
    );
  } catch {
    return null;
  }
}

async function buildPdfRendition(args: {
  sourceFilePath: string;
  workingDirectory: string;
  fileType: string;
  userId: string;
  documentId: string;
  versionSlug?: string;
  sourceStoragePath: string;
}): Promise<string | null> {
  if (args.fileType === "pdf") return args.sourceStoragePath;
  if (!shouldConvertToPdf(args.fileType)) return null;
  try {
    markStage("conversion");
    const pdfPath = await officeFileToPdf(
      args.sourceFilePath,
      args.workingDirectory,
    );
    const key = convertedPdfKey(
      args.userId,
      args.documentId,
      args.versionSlug,
    );
    await uploadFileFromPath(key, pdfPath, "application/pdf");
    return key;
  } catch (error) {
    // Non-fatal for the upload (the original stays usable) but a conversion
    // that fails is either a LibreOffice regression or a malformed file we
    // should know about — grouped by file type so a format-wide break is one
    // issue with a count, not noise.
    reportError(error, {
      level: "warning",
      tags: {
        component: "upload-worker",
        stage: "conversion",
        file_type: args.fileType,
      },
      extra: { document_id: args.documentId },
      fingerprint: ["upload-conversion-failed", args.fileType],
    });
    console.error("[upload-worker] document conversion failed", {
      documentId: args.documentId,
      fileType: args.fileType,
      error,
    });
    return null;
  }
}

/** What the stored object says now, read through. */
async function storedSha256(key: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of await createFileReadStream(key)) hash.update(chunk);
  return hash.digest("hex");
}

/** All three writes finish slow file processing before the final permission
 * check. Standalone uploads need no extra DB reads. */
async function prepareVersionFiles(
  db: Db,
  args: {
    session: UploadSessionRow;
    file: UploadFileRow;
    artifact: SealedFileArtifact;
    documentId: string;
    skillId?: string | null;
    /**
     * Desktop: the version is the person's own file. The save replaces that
     * file, under the key it already has, instead of going to a new object.
     * The key is never among the returned `keys`: those are deleted when the
     * save loses, and deleting this one would remove the document's file.
     *
     * `sha256` is what the file said when it was found safe to replace. It
     * is read again here, after every wait on the database and immediately
     * before the write: a save in another program meanwhile is not replaced.
     */
    inPlace?: { key: string; sha256: string };
  },
) {
  const { session, file, artifact, documentId, skillId } = args;
  const inPlaceKey = args.inPlace?.key;
  const versionSlug = session.purpose === "document_create"
    ? undefined
    : file.resource_id.replace(/-/g, "");
  const sourcePath = inPlaceKey ?? (versionSlug
    ? versionStorageKey(session.user_id, documentId, versionSlug, file.filename)
    : storageKey(session.user_id, documentId, file.filename));
  if (inPlaceKey) {
    // Nothing written here can be taken back, so the last permission check
    // comes before the write as well as after the slow work below.
    if (skillId) {
      const access = await validateSkillAssetAccess(skillId, session.user_id, session.user_email ?? undefined, db);
      if (!access.ok) throw new UploadDestinationChangedError();
    }
    if ((await storedSha256(inPlaceKey)) !== args.inPlace!.sha256) throw new ChangedDocumentError();
    try {
      await copyFile(file.sealed_storage_path, inPlaceKey);
    } catch (error) {
      // Storage wraps what the disk said; the code is on its cause. The
      // disk's own error is kept as the cause here, not the wrapper: this is
      // a held file and is named as one, not as a storage failure.
      if (isHeldFileError(error)) {
        throw new LocalFileHeldError({ cause: error instanceof StorageOperationError ? error.cause : error });
      }
      throw error;
    }
  } else {
    await copyFile(file.sealed_storage_path, sourcePath);
  }
  // Editor saves may skip conversion. An uploaded PDF is its own rendition.
  const skipPdf = session.purpose === "document_version_replace" &&
    session.destination.generate_pdf === false && file.file_type !== "pdf";
  const pdfPath = skipPdf ? null : await buildPdfRendition({
    sourceFilePath: artifact.filePath,
    workingDirectory: artifact.directory,
    fileType: file.file_type,
    userId: session.user_id,
    documentId,
    versionSlug,
    sourceStoragePath: sourcePath,
  });
  const pageCount =
    file.file_type === "pdf" ? await countPdfPages(artifact.filePath) : null;
  const textlessPageCount =
    file.file_type === "pdf"
      ? await countTextlessPdfPages(artifact.filePath)
      : null;
  const keys = [sourcePath, pdfPath].filter(
    (key, index, all): key is string => Boolean(key) && key !== inPlaceKey && all.indexOf(key) === index,
  );
  if (skillId) {
    const access = await validateSkillAssetAccess(skillId, session.user_id, session.user_email ?? undefined, db);
    if (!access.ok) throw new UploadDestinationChangedError(keys);
  }
  return {
    keys,
    metadata: {
      storage_path: sourcePath,
      pdf_storage_path: pdfPath,
      file_type: file.file_type,
      size_bytes: artifact.size,
      page_count: pageCount,
      textless_page_count: textlessPageCount,
    },
  };
}

async function removeTemporaryArtifact(directory: string): Promise<void> {
  await rm(directory, { recursive: true, force: true }).catch((error) => {
    console.error("[upload-worker] temporary file cleanup failed", {
      directory,
      error,
    });
  });
}

function uploadProcessingTempRoot(): string {
  return process.env.UPLOAD_PROCESSING_TEMP_DIR?.trim() || tmpdir();
}

export async function cleanupUploadProcessingTempFiles(
  now = Date.now(),
): Promise<void> {
  const root = uploadProcessingTempRoot();
  await mkdir(root, { recursive: true });
  const entries = await readdir(root, { withFileTypes: true });
  await Promise.all(
    entries
      .filter(
        (entry) => entry.isDirectory() && entry.name.startsWith("mike-upload-"),
      )
      .map(async (entry) => {
        const directory = join(root, entry.name);
        const metadata = await stat(directory).catch(() => null);
        if (!metadata || now - metadata.mtimeMs < UPLOAD_TEMP_RETENTION_MS) {
          return;
        }
        await removeTemporaryArtifact(directory);
      }),
  );
}

async function requireSealedFile(
  file: UploadFileRow,
): Promise<SealedFileArtifact> {
  const temporaryRoot = uploadProcessingTempRoot();
  await mkdir(temporaryRoot, { recursive: true });
  const directory = await mkdtemp(join(temporaryRoot, "mike-upload-"));
  const extension = /^[a-z0-9]{1,16}$/.test(file.file_type)
    ? file.file_type
    : "bin";
  const filePath = join(directory, `source.${extension}`);
  const hash = createHash("sha256");
  let size = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      size += chunk.byteLength;
      hash.update(chunk);
      callback(null, chunk);
    },
  });

  try {
    await pipeline(
      createFileReadStream(file.sealed_storage_path),
      meter,
      createWriteStream(filePath, { flags: "wx" }),
    );
    if (size !== file.expected_size_bytes) {
      throw new Error("sealed_upload_size_mismatch");
    }
    return {
      directory,
      filePath,
      size,
      sha256: hash.digest("hex"),
    };
  } catch (error) {
    await removeTemporaryArtifact(directory);
    if (error instanceof StorageOperationError) {
      throw new AppError("upload.sealed_missing", "sealed_upload_not_found", {
        cause: error,
      });
    }
    throw error;
  }
}

async function processCreatedDocument(
  db: Db,
  session: UploadSessionRow,
  file: UploadFileRow,
  artifact: SealedFileArtifact,
) {
  const destination = session.destination;
  const scope = destination.scope as
    | "standalone"
    | "project"
    | "library"
    | "skill";
  const projectId =
    scope === "project" ? (destination.project_id as string) : null;
  const folderId =
    scope === "project"
      ? (file.target_folder_id ??
        (destination.folder_id as string | null | undefined) ??
        null)
      : null;
  const libraryFolderId =
    scope === "library"
      ? (file.target_folder_id ??
        (destination.folder_id as string | null | undefined) ??
        null)
      : null;
  const libraryKind =
    scope === "skill"
      ? "skill_asset"
      : scope === "library"
        ? (destination.library_kind as "file" | "template")
        : "file";
  const skillId =
    scope === "skill" ? (destination.skill_id as string) : null;
  const documentId = file.resource_id;
  const versionId = file.id;

  // A document created inside an org project belongs to the organization —
  // the org_id stamp is an authorization input, so a failed lookup must fail
  // the job (the durable worker retries) rather than quietly filing a firm's
  // document as personal content.
  const resolvedOrg = await resolveContentOrgId(db, { projectId });
  if (!resolvedOrg.ok) throw new Error(resolvedOrg.detail);
  let orgId = resolvedOrg.orgId;
  if (scope === "skill") {
    orgId = (await recheckDestination(db, session, file)).skillOrgId ?? null;
  }
  if (!orgId && (scope === "standalone" || scope === "library")) {
    // Uploaded on its own: the workspace the session named, which was
    // checked against the uploader's memberships when it was opened.
    orgId = (destination.org_id as string | null | undefined) ?? null;
  }

  // The upsert below is what makes a retry idempotent — and, on a retry, what
  // would silently RESURRECT a document the user deleted while this job was
  // running. Only a row this job already wrote can have been deleted: the
  // marker on the file row is set right after a successful upsert, so
  // "marker set, row missing" means removed, while "marker unset, row
  // missing" means an earlier attempt failed before it got this far (a
  // storage read, the org lookup, the upsert itself) and the row is still
  // ours to create. The attempt counter cannot tell those two apart.
  if (file.document_created_at) {
    const { data: existing, error: existingError } = await db
      .from("documents")
      .select("id")
      .eq("id", documentId)
      .maybeSingle();
    if (existingError) throw existingError;
    if (!existing)
      throw new DeletedDocumentError(documentId, [
        storageKey(session.user_id, documentId, file.filename),
        convertedPdfKey(session.user_id, documentId),
      ]);
  }

  const { error: documentError } = await db.from("documents").upsert(
    {
      id: documentId,
      project_id: projectId,
      user_id: session.user_id,
      status: "processing",
      org_id: orgId,
      folder_id: folderId,
      library_kind: libraryKind,
      library_folder_id: libraryFolderId,
      skill_id: skillId,
    },
    { onConflict: "id" },
  );
  if (documentError) throw documentError;

  // Remember that the row now exists before writing anything else, so a
  // retry after any later failure checks for deletion instead of recreating.
  // (Re-stamping on a retry that had the marker already is harmless.)
  if (!file.document_created_at) {
    const stampedAt = new Date().toISOString();
    const { error: markerError } = await db
      .from("upload_session_files")
      .update({ document_created_at: stampedAt, updated_at: stampedAt })
      .eq("id", file.id)
      .eq("session_id", session.id);
    if (markerError) throw markerError;
  }

  const { metadata, keys } = await prepareVersionFiles(db, {
    session, file, artifact, documentId, skillId,
  });

  const { error: versionError } = await createDocumentVersion(db, {
    id: versionId,
    document_id: documentId,
    ...metadata,
    source: "upload",
    version_number: 1,
    filename: file.filename,
    content_sha256: artifact.sha256,
  });
  // The document went while we were converting: stop, and hand the bytes we
  // just uploaded to cleanup rather than leaving them for a retry to adopt.
  if (versionError && isMissingDocumentError(versionError))
    throw new DeletedDocumentError(documentId, keys);
  if (versionError) throw versionError;

  const { data: document, error: updateError } = await db
    .from("documents")
    .update({
      status: "ready",
      updated_at: new Date().toISOString(),
    })
    .eq("id", documentId)
    .eq("user_id", session.user_id)
    .select("*")
    .single();
  if (updateError || !document) {
    throw updateError ?? new Error("document_update_returned_no_data");
  }

  await recordAudit(db, {
    userId: session.user_id,
    userEmail: session.user_email,
    action: "document.uploaded",
    orgId: document.org_id ?? null,
    title: file.filename,
    surface: projectId ? "project" : "assistant",
    projectId,
    documentId,
  });

  // The same uploader label document listings carry, so the new row names
  // its uploader before the list is next reloaded.
  const uploader = (await loadCreatorProfiles(db, [document])).get(session.user_id);
  return {
    ...document,
    ...metadata,
    owner_email: null,
    owner_display_name: uploader?.display_name ?? null,
    filename: file.filename,
    folder_id:
      scope === "library"
        ? ((document.library_folder_id as string | null | undefined) ?? null)
        : ((document.folder_id as string | null | undefined) ?? null),
    active_version_number: 1,
  };
}

async function processNewDocumentVersion(
  db: Db,
  session: UploadSessionRow,
  file: UploadFileRow,
  artifact: SealedFileArtifact,
) {
  const access = await recheckDestination(db, session, file);
  const documentId = uploadedDocumentId(session, file);
  if (!documentId) throw new UploadDestinationChangedError();
  const versionId = file.resource_id;
  const requestedFilename =
    (session.destination.filename as string | undefined)?.trim() ||
    file.filename;
  const { metadata, keys } = await prepareVersionFiles(db, {
    session, file, artifact, documentId, skillId: access.skillId,
  });

  const { data: version, error } = await createDocumentVersion(db, {
    id: versionId,
    document_id: documentId,
    ...metadata,
    source: "user_upload",
    filename: requestedFilename,
    content_sha256: artifact.sha256,
  });
  // Adding a version to a document that has been deleted is the same race as
  // the create path, with the same answer: stop, and clean up these bytes.
  if (error && isMissingDocumentError(error))
    throw new DeletedDocumentError(documentId, keys);
  if (error || !version)
    throw error ?? new Error("version_insert_returned_no_data");

  const {
    id,
    version_number,
    source,
    created_at,
    filename,
    file_type,
    size_bytes,
    page_count,
    textless_page_count,
  } = version;
  return {
    id,
    version_number,
    source,
    created_at,
    filename,
    file_type,
    size_bytes,
    page_count,
    textless_page_count,
  };
}

async function processReplacementDocumentVersion(
  db: Db,
  session: UploadSessionRow,
  file: UploadFileRow,
  artifact: SealedFileArtifact,
) {
  const documentId = session.destination.document_id as string;
  const versionId = session.destination.version_id as string;
  const { data: current, error: currentError } = await db
    .from("document_versions")
    .select(
      "id, storage_path, pdf_storage_path, version_number, source, created_at, filename, file_type, size_bytes, page_count, content_sha256",
    )
    .eq("id", versionId)
    .eq("document_id", documentId)
    .is("deleted_at", null)
    .single();
  if (currentError || !current) {
    throw currentError ?? new Error("version_not_found");
  }

  // Desktop: a save to the version that is the person's own file goes into
  // that file. A save to an assistant's proposal is not that version, and
  // stays out of the file until its changes are accepted.
  if (await isLocalFileVersion(db, documentId, current.storage_path)) {
    return withLocalDocumentLock(documentId, () =>
      replaceLocalFile(db, { session, file, artifact, documentId, versionId }),
    );
  }

  const expectedHash = session.destination.expected_content_sha256 as string | undefined;
  if (expectedHash) {
    // A worker retry after committing the replacement must be idempotent.
    if (current.content_sha256 === artifact.sha256) return {
      id: current.id,
      version_number: current.version_number,
      source: current.source,
      created_at: current.created_at,
      filename: current.filename,
      file_type: current.file_type,
      size_bytes: current.size_bytes,
      page_count: current.page_count,
    };
    let currentHash = current.content_sha256 as string | null;
    if (!currentHash) {
      const hash = createHash("sha256");
      for await (const chunk of await createFileReadStream(current.storage_path)) hash.update(chunk);
      currentHash = hash.digest("hex");
    }
    if (currentHash !== expectedHash) throw new ChangedDocumentError();
  }

  const access = await recheckDestination(db, session, file);
  const { metadata, keys } = await prepareVersionFiles(db, {
    session, file, artifact, documentId, skillId: access.skillId,
  });

  const { data: updated, error } = await updateDocumentVersion(
    db,
    documentId,
    versionId,
    {
      ...metadata,
      filename: file.filename,
      content_sha256: artifact.sha256,
      created_at: new Date().toISOString(),
    },
    expectedHash ? {
      expectedStoragePath: current.storage_path,
      expectedContentSha256: current.content_sha256 ?? null,
    } : undefined,
  );
  if (!error && !updated && expectedHash)
    throw new ChangedDocumentError(keys);
  if (error || !updated)
    throw error ?? new Error("version_update_returned_no_data");

  return updated;
}

const LOCAL_VERSION_COLUMNS =
  "id, storage_path, pdf_storage_path, version_number, source, created_at, filename, file_type, size_bytes, page_count, content_sha256";

/**
 * Desktop: replace the person's file with a saved version of it, and record
 * what the file now says. Runs one at a time for a document.
 *
 * What is compared with the hash the editor loaded is the file itself, read
 * here, not the row: another program may have saved since the folder was last
 * read. It is read twice: here, to decide what kind of save this is, and
 * again once the save has been authorized, immediately before the write
 * (prepareVersionFiles). A read and the replacement cannot be made one step,
 * so a save in another program that lands between that second read and the
 * write (the time the write takes) is still replaced.
 */
async function replaceLocalFile(
  db: Db,
  args: {
    session: UploadSessionRow;
    file: UploadFileRow;
    artifact: SealedFileArtifact;
    documentId: string;
    versionId: string;
  },
) {
  const { session, file, artifact, documentId, versionId } = args;
  const readVersion = async () => {
    const { data, error } = await db
      .from("document_versions")
      .select(LOCAL_VERSION_COLUMNS)
      .eq("id", versionId)
      .eq("document_id", documentId)
      .is("deleted_at", null)
      .maybeSingle();
    if (error) throw error;
    return data;
  };
  // Read again now that nothing else is deciding on this document.
  const current = await readVersion();
  if (!current || !(await isLocalFileVersion(db, documentId, current.storage_path))) {
    throw new ChangedDocumentError();
  }
  const key = current.storage_path as string;

  const onDisk = await storedSha256(key);
  const expectedHash = session.destination.expected_content_sha256 as string | undefined;
  // Already there: this job ran before and stopped after writing the file.
  const written = onDisk === artifact.sha256;
  if (!written && expectedHash && onDisk !== expectedHash) throw new ChangedDocumentError();
  if (!written && (await localFileInUse(db, documentId))) throw new LocalFileHeldError();

  if (written && current.content_sha256 === artifact.sha256) return current;
  const access = await recheckDestination(db, session, file);
  const { metadata, keys } = written
    ? {
        // What was made to show the old file is not shown for the new one.
        // A PDF is shown as it is: that path is the file's own.
        metadata: file.file_type === "pdf"
          ? { size_bytes: artifact.size }
          : { size_bytes: artifact.size, pdf_storage_path: null },
        keys: [] as string[],
      }
    : await prepareVersionFiles(db, {
        session, file, artifact, documentId, skillId: access.skillId, inPlace: { key, sha256: onDisk },
      });

  // The name stays the file's own: the save replaced its contents, not its name.
  const patch = { ...metadata, content_sha256: artifact.sha256, created_at: new Date().toISOString() };
  const first = await updateDocumentVersion(db, documentId, versionId, patch, {
    expectedStoragePath: key,
    expectedContentSha256: current.content_sha256 ?? null,
  });
  if (first.error) throw first.error;
  if (first.data) return first.data;
  // The folder was read between the write and this record, and the new
  // contents recorded first. Anything else means the version is no longer
  // this file; the file keeps what was saved and the folder's next reading
  // records it.
  const second = await updateDocumentVersion(db, documentId, versionId, patch, {
    expectedStoragePath: key,
    expectedContentSha256: artifact.sha256,
  });
  if (second.error) throw second.error;
  if (second.data) return second.data;
  throw new ChangedDocumentError(keys);
}

/** The document an upload session file lands in, including legacy references. */
function uploadedDocumentId(session: UploadSessionRow, file: UploadFileRow): string | null {
  switch (session.purpose) {
    case "document_create":
    case "skill_reference_create":
      return file.resource_id;
    case "document_version_create":
    case "document_version_replace":
      return (session.destination.document_id as string | undefined) ?? null;
    case "skill_reference_replace":
      return (session.destination.reference_id as string | undefined) ?? null;
  }
  return null;
}

export async function processUploadFile(
  db: Db,
  session: UploadSessionRow,
  file: UploadFileRow,
) {
  const artifact = await requireSealedFile(file);
  try {
    if (file.file_type === "pdf") await validatePdfFile(artifact.filePath);
    if (file.file_type === "docx") await validateDocxFile(artifact);
    switch (session.purpose) {
      case "document_create":
        return await processCreatedDocument(db, session, file, artifact);
      case "document_version_create":
      case "skill_reference_replace":
        // A legacy replacement is retained as a new version. Keep its
        // original skill and reference IDs for the access check.
        return await processNewDocumentVersion(db, session, file, artifact);
      case "document_version_replace":
        return await processReplacementDocumentVersion(
          db,
          session,
          file,
          artifact,
        );
      case "skill_reference_create":
        // Complete upload sessions created by the previous release using the
        // standard skill-asset document path.
        return await processCreatedDocument(
          db,
          {
            ...session,
            purpose: "document_create",
            destination: {
              scope: "skill",
              skill_id: session.destination.skill_id,
            },
          },
          file,
          artifact,
        );
    }
  } finally {
    await removeTemporaryArtifact(artifact.directory);
  }
}

async function heartbeatJob(db: Db, jobId: string, workerId: string) {
  const { data, error } = await db
    .from("upload_processing_jobs")
    .update({
      locked_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq("id", jobId)
    .eq("status", "running")
    .eq("locked_by", workerId)
    .select("id")
    .maybeSingle();
  if (error || !data) throw error ?? leaseLost();
}

/**
 * The job row no longer says this worker holds it: another worker claimed
 * it after the lease aged out, or a sweep retired it. Named, so Sentry files
 * it under its own kind (MIKE-BACKEND-M grouped every code-less iteration
 * failure as one anonymous "Failure in upload-worker / iteration").
 */
function leaseLost(): AppError {
  return new AppError("upload.lease_lost", "upload_job_lease_lost");
}

async function refreshUploadSessionStatus(
  db: Db,
  sessionId: string,
): Promise<void> {
  const { error } = await db.rpc("refresh_upload_session_status", {
    target_session_id: sessionId,
  });
  if (error) throw error;
}

async function markCreatedDocumentFailed(
  db: Db,
  session: UploadSessionRow,
  file: UploadFileRow,
): Promise<void> {
  if (session.purpose !== "document_create" && session.purpose !== "skill_reference_create") return;
  const { error } = await db
    .from("documents")
    .update({ status: "error", updated_at: new Date().toISOString() })
    .eq("id", file.resource_id)
    .eq("user_id", session.user_id)
    .eq("status", "processing");
  if (error) throw error;
}

async function removeFailedCreatedDocument(
  db: Db,
  session: UploadSessionRow,
  file: UploadFileRow,
): Promise<void> {
  if (session.purpose !== "document_create" && session.purpose !== "skill_reference_create") return;
  markStage("failed-document-remove");
  // The row goes first, and the objects only if the row went. An earlier
  // attempt of this job may have committed a version (which sets
  // current_version_id) and then lost its worker; the row survives this
  // delete, and its version still points at these same storage keys.
  const { data: removed, error } = await db
    .from("documents")
    .delete()
    .eq("id", file.resource_id)
    .eq("user_id", session.user_id)
    .eq("status", "error")
    .is("current_version_id", null)
    .select("id")
    .maybeSingle();
  if (error) throw error;
  if (!removed) return;
  await deleteFilesBestEffort(
    [
      storageKey(session.user_id, file.resource_id, file.filename),
      convertedPdfKey(session.user_id, file.resource_id),
    ],
    "failed-document-remove",
  );
}

/**
 * Put a claimed job back in the queue without spending an attempt: the claim
 * RPC charged one, and a busy parser says nothing about the file. Mirrors
 * DbJobDeferredError for db_jobs, which upload jobs (their own table) do not use.
 */
async function deferUploadJob(
  db: Db,
  job: UploadJobRow,
  sessionId: string,
  workerId: string,
): Promise<void> {
  const now = new Date();
  const { data: deferred, error: deferError } = await db
    .from("upload_processing_jobs")
    .update({
      status: "queued",
      attempts: Math.max(0, job.attempts - 1),
      available_at: new Date(now.getTime() + PARSER_BUSY_RETRY_MS).toISOString(),
      locked_at: null,
      locked_by: null,
      error_code: "document_extraction_busy",
      updated_at: now.toISOString(),
    })
    .eq("id", job.id)
    .eq("locked_by", workerId)
    .select("id")
    .maybeSingle();
  if (deferError || !deferred) throw deferError ?? leaseLost();
  notifyUploadJobDueAt(now.getTime() + PARSER_BUSY_RETRY_MS);
  const { error: fileError } = await db
    .from("upload_session_files")
    .update({ status: "uploaded", error_code: null, updated_at: now.toISOString() })
    .eq("id", job.file_id)
    .eq("session_id", sessionId)
    .eq("status", "processing");
  if (fileError) throw fileError;
  await refreshUploadSessionStatus(db, sessionId);
}

export async function processUploadJob(
  db: Db,
  jobId: string,
  workerId: string,
): Promise<void> {
  setOperation("documents.upload.complete");
  markStage("claim");
  // maybeSingle(): zero rows is a missing row, named below, not a PostgREST
  // PGRST116 error. Database failures still arrive on the error path.
  const { data: job, error: jobError } = await db
    .from("upload_processing_jobs")
    .select("id, session_id, file_id, attempts, locked_by")
    .eq("id", jobId)
    .eq("status", "running")
    .eq("locked_by", workerId)
    .maybeSingle();
  if (jobError || !job)
    throw jobError ?? new AppError("upload.job_missing", "upload_job_not_found");
  const typedJob = job as UploadJobRow;
  const { data: session, error: sessionError } = await db
    .from("upload_sessions")
    .select("id, user_id, user_email, purpose, destination, status")
    .eq("id", typedJob.session_id)
    .maybeSingle();
  if (sessionError || !session) {
    throw sessionError
      ?? new AppError("upload.session_missing", "upload_session_not_found");
  }
  const typedSession = session as UploadSessionRow;
  const { data: fileRow, error: filesError } = await db
    .from("upload_session_files")
    .select("*")
    .eq("session_id", typedSession.id)
    .eq("id", typedJob.file_id)
    .maybeSingle();
  if (filesError || !fileRow) {
    throw filesError
      ?? new AppError("upload.file_missing", "upload_session_file_not_found");
  }
  const file = fileRow as UploadFileRow;
  const terminalUploadFailure =
    file.status === "error" &&
    !!file.error_code &&
    TERMINAL_UPLOAD_ERROR_CODES.has(file.error_code);

  const startedAt = Date.now();
  const wallClockMs = uploadJobWallClockMs();
  const heartbeat: NodeJS.Timeout = setInterval(() => {
    // Past the wall-clock budget, stop renewing the lease. A wedged job then
    // ages out and claim_upload_processing_job can steal it for a retry
    // instead of the slot being held forever.
    if (Date.now() - startedAt >= wallClockMs) {
      clearInterval(heartbeat);
      return;
    }
    void heartbeatJob(db, jobId, workerId).catch((error) => {
      reportError(error, {
        level: "warning",
        tags: { component: "upload-worker", stage: "heartbeat" },
        extra: { job_id: jobId, worker_id: workerId },
      });
      console.error("[upload-worker] heartbeat failed", { jobId, error });
    });
  }, UPLOAD_WORKER_HEARTBEAT_MS);
  heartbeat.unref();

  let failed = false;
  let terminalProcessingFailure = false;
  try {
    if (file.status !== "completed" && !terminalUploadFailure) {
      await heartbeatJob(db, jobId, workerId);
      const { error: statusError } = await db
        .from("upload_session_files")
        .update({
          status: "processing",
          error_code: null,
          updated_at: new Date().toISOString(),
        })
        .eq("id", file.id)
        .eq("session_id", typedSession.id);
      if (statusError) throw statusError;

      let result: unknown;
      try {
        markStage("process-file");
        result = await processUploadFile(db, typedSession, file);
      } catch (error) {
        // A failed timer heartbeat makes ownership uncertain. Re-prove the
        // lease before recording even a failure result.
        await heartbeatJob(db, jobId, workerId);
        if (error instanceof ExtractionBusyError) {
          // Other files held the parser for the whole wait. Nothing is wrong
          // with this one: requeue it, give back the attempt the claim
          // charged, and report nothing.
          await deferUploadJob(db, typedJob, typedSession.id, workerId);
          return;
        }
        failed = true;
        // These failures cannot be fixed by retrying the same upload.
        terminalProcessingFailure =
          error instanceof DeletedDocumentError ||
          error instanceof ChangedDocumentError ||
          error instanceof LocalFileHeldError ||
          error instanceof UploadDestinationChangedError ||
          error instanceof InvalidPdfFileError ||
          (error instanceof DocxValidationError && error.code !== "processing_failed");
        if (
          !(error instanceof ChangedDocumentError) &&
          // Handled where it is shown: the editor keeps the edits open and
          // says the save did not go through.
          !(error instanceof LocalFileHeldError) &&
          !(error instanceof UploadDestinationChangedError) &&
          !(error instanceof InvalidPdfFileError) &&
          !(error instanceof DocxValidationError && error.code === "invalid_docx_package")
        ) {
          reportError(error, {
            tags: {
              component: "upload-worker",
              stage: "process-file",
              purpose: typedSession.purpose,
            },
            extra: {
              job_id: jobId,
              session_id: typedSession.id,
              file_id: file.id,
            },
          });
          console.error("[upload-worker] file processing failed", {
            jobId,
            sessionId: typedSession.id,
            fileId: file.id,
            purpose: typedSession.purpose,
            error,
          });
        }
        const { error: updateError } = await db
          .from("upload_session_files")
          .update({
            status: "error",
            error_code: error instanceof ChangedDocumentError
              ? "document_changed"
              : error instanceof UploadDestinationChangedError ? "upload_destination_changed"
              : error instanceof DeletedDocumentError ? "document_deleted"
              : error instanceof InvalidPdfFileError ? "invalid_pdf_file"
              : error instanceof DocxValidationError ? error.code
              : "processing_failed",
            updated_at: new Date().toISOString(),
          })
          .eq("id", file.id)
          .eq("session_id", typedSession.id);
        if (updateError) throw updateError;
        if (error instanceof DeletedDocumentError || error instanceof ChangedDocumentError) {
          // Durable, best-effort: these objects have no row pointing at them
          // any more, so this job is the last place that knows their keys.
          await enqueueStorageCleanup(db, error.orphanedKeys);
        } else {
          await cleanupStagedFiles(db, error);
        }
        await markCreatedDocumentFailed(db, typedSession, file);
        await heartbeatJob(db, jobId, workerId);
      }

      if (!failed) {
        // Long conversions may outlive a lease heartbeat. Re-prove ownership
        // before publishing the result or deleting the sealed source object.
        await heartbeatJob(db, jobId, workerId);
        const { error } = await db
          .from("upload_session_files")
          .update({
            status: "completed",
            result,
            error_code: null,
            updated_at: new Date().toISOString(),
          })
          .eq("id", file.id)
          .eq("session_id", typedSession.id);
        if (error) throw error;
        markStage("sealed-source-after-process");
        await deleteFileBestEffort(file.sealed_storage_path, "sealed-source-after-process");
        await heartbeatJob(db, jobId, workerId);
      }
    }
  } finally {
    clearInterval(heartbeat);
  }

  const now = new Date().toISOString();
  // Invalid files, deleted destinations, and stale saves cannot succeed on retry.
  if (
    failed &&
    !terminalProcessingFailure &&
    typedJob.attempts < UPLOAD_JOB_MAX_ATTEMPTS
  ) {
    const retryAtMs = Date.now() + typedJob.attempts * 5_000;
    const retryAt = new Date(retryAtMs).toISOString();
    const { data: retried, error: retryError } = await db
      .from("upload_processing_jobs")
      .update({
        status: "queued",
        available_at: retryAt,
        locked_at: null,
        locked_by: null,
        error_code: "file_processing_failed",
        updated_at: now,
      })
      .eq("id", jobId)
      .eq("locked_by", workerId)
      .select("id")
      .maybeSingle();
    if (retryError || !retried) {
      throw retryError ?? leaseLost();
    }
    notifyUploadJobDueAt(retryAtMs);
    const { error: fileRetryError } = await db
      .from("upload_session_files")
      .update({
        status: "uploaded",
        error_code: null,
        updated_at: now,
      })
      .eq("id", typedJob.file_id)
      .eq("session_id", typedSession.id)
      .eq("status", "error")
      .eq("error_code", "processing_failed");
    if (fileRetryError) throw fileRetryError;
    await refreshUploadSessionStatus(db, typedSession.id);
    return;
  }

  const partialFailure = failed || terminalUploadFailure;
  if (partialFailure) {
    if (failed) await removeFailedCreatedDocument(db, typedSession, file);
    const { data: failedFiles } = await db
      .from("upload_session_files")
      .select("sealed_storage_path")
      .eq("session_id", typedSession.id)
      .eq("status", "error");
    markStage("failed-file-sealed");
    for (const failedFile of failedFiles ?? []) {
      if (failedFile.sealed_storage_path) {
        await deleteFileBestEffort(failedFile.sealed_storage_path, "failed-file-sealed");
      }
    }
  }
  const { data: finished, error: finishError } = await db
    .from("upload_processing_jobs")
    .update({
      status: "completed",
      locked_at: null,
      locked_by: null,
      error_code: partialFailure ? "partial_failure" : null,
      updated_at: now,
    })
    .eq("id", jobId)
    .eq("locked_by", workerId)
    .select("id")
    .maybeSingle();
  if (finishError || !finished) {
    throw finishError ?? leaseLost();
  }
  await refreshUploadSessionStatus(db, typedSession.id);
}

export async function cleanupUploadSessions(db: Db): Promise<void> {
  const now = new Date();
  const nowIso = now.toISOString();
  const { error: expireError } = await db
    .from("upload_sessions")
    .update({
      status: "expired",
      error_code: "session_expired",
      updated_at: nowIso,
    })
    .eq("status", "pending_upload")
    .lt("expires_at", nowIso);
  if (expireError) throw expireError;

  const verificationCutoff = new Date(
    now.getTime() - UPLOAD_VERIFICATION_LEASE_SECONDS * 1000,
  ).toISOString();
  const { error: verificationError } = await db
    .from("upload_sessions")
    .update({
      status: "error",
      error_code: "verification_timeout",
      updated_at: nowIso,
    })
    .eq("status", "verifying")
    .lt("updated_at", verificationCutoff);
  if (verificationError) throw verificationError;

  const staleLease = new Date(
    now.getTime() - UPLOAD_JOB_LEASE_SECONDS * 1000,
  ).toISOString();
  const { data: exhaustedJobs, error: exhaustedError } = await db
    .from("upload_processing_jobs")
    .select("id, session_id, file_id")
    .eq("status", "running")
    .gte("attempts", UPLOAD_JOB_MAX_ATTEMPTS)
    .lt("locked_at", staleLease)
    .limit(20);
  if (exhaustedError) throw exhaustedError;
  for (const job of exhaustedJobs ?? []) {
    const { error: jobError } = await db
      .from("upload_processing_jobs")
      .update({
        status: "error",
        locked_at: null,
        locked_by: null,
        error_code: "retry_limit_exceeded",
        updated_at: nowIso,
      })
      .eq("id", job.id)
      .eq("status", "running");
    if (jobError) throw jobError;
    const { error: fileError } = await db
      .from("upload_session_files")
      .update({
        status: "error",
        error_code: "processing_failed",
        updated_at: nowIso,
      })
      .eq("id", job.file_id)
      .eq("session_id", job.session_id)
      .eq("status", "processing");
    if (fileError) throw fileError;
    await refreshUploadSessionStatus(db, job.session_id);
  }

  // Abandoned jobs are retried once their lease expires. Reported, so that
  // how often a worker dies mid-job, and what it costs, can be seen.
  const { data: abandonedJobs, error: abandonedError } = await db
    .from("upload_processing_jobs")
    .select("id, attempts, locked_at")
    .eq("status", "running")
    .lt("locked_at", new Date(now.getTime() - UPLOAD_JOB_SILENT_MS).toISOString())
    .limit(20);
  if (abandonedError) throw abandonedError;
  if (reportedAbandonedJobs.size > 1000) reportedAbandonedJobs.clear();
  for (const job of abandonedJobs ?? []) {
    if (reportedAbandonedJobs.has(job.id)) continue;
    reportedAbandonedJobs.add(job.id);
    reportError(new AppError("upload.job_abandoned", "upload_job_stopped_renewing"), {
      level: "warning",
      fingerprint: ["upload-job-abandoned"],
      tags: { component: "upload-worker", stage: "lease" },
      extra: {
        job_id: job.id,
        attempts: job.attempts,
        silent_seconds: Math.round((now.getTime() - Date.parse(job.locked_at)) / 1000),
      },
    });
  }

  const { data: sessions, error: sessionsError } = await db
    .from("upload_sessions")
    .select("id")
    .in("status", ["expired", "cancelled", "error"])
    .is("cleaned_at", null)
    .limit(20);
  if (sessionsError) throw sessionsError;
  for (const session of sessions ?? []) {
    const { data: files, error: filesError } = await db
      .from("upload_session_files")
      .select("status, staging_storage_path, sealed_storage_path")
      .eq("session_id", session.id);
    if (filesError) throw filesError;
    for (const file of files ?? []) {
      // A session can expire while an earlier file is already queued or being
      // processed. Never remove its sealed source out from under the worker.
      if (["uploaded", "processing", "completed"].includes(file.status)) {
        continue;
      }
      // Null/empty paths are skipped inside; one warning per file at most.
      markStage("session-expiry");
      await deleteFilesBestEffort(
        [file.staging_storage_path, file.sealed_storage_path],
        "session-expiry",
      );
    }
    const { error } = await db
      .from("upload_sessions")
      .update({ cleaned_at: nowIso, updated_at: nowIso })
      .eq("id", session.id)
      .is("cleaned_at", null);
    if (error) throw error;
  }

  const retentionCutoff = new Date(
    now.getTime() - UPLOAD_SESSION_RETENTION_MS,
  ).toISOString();
  const { data: retained, error: retentionError } = await db
    .from("upload_sessions")
    .select("id")
    .in("status", ["completed", "expired", "cancelled", "error"])
    .not("cleaned_at", "is", null)
    .lt("updated_at", retentionCutoff)
    .limit(20);
  if (retentionError) throw retentionError;
  const retainedIds = (retained ?? []).map((session) => session.id);
  if (retainedIds.length > 0) {
    const { error } = await db
      .from("upload_sessions")
      .delete()
      .in("id", retainedIds);
    if (error) throw error;
  }
}

async function claimNextUploadJob(
  db: Db,
  workerId: string,
  maxRunningPerUser: number,
) {
  const { data, error, status } = await db.rpc("claim_upload_processing_job", {
    target_worker_id: workerId,
    target_lease_seconds: UPLOAD_JOB_LEASE_SECONDS,
    target_max_running_per_user: maxRunningPerUser,
  });
  // A PostgREST error is a plain object: give it a stack here and keep its
  // `code` (PGRST202 = RPC missing, i.e. migrations not applied) on the
  // cause chain, where the Sentry boundary reads it into failure_code.
  if (error) throw asReportableError(withResponseStatus(error, status), claimNextUploadJob);
  return typeof data === "string" && data ? data : null;
}

export function startUploadProcessingWorkers(options: {
  concurrency: number;
  maxRunningPerUser: number;
  /**
   * False in a standalone worker process: the API that queues jobs is in
   * another process, and its signal arrives only through Redis. Whenever that
   * is not connected, polling is how jobs are found, every second.
   */
  hearsQueueSignal?: boolean;
}) {
  const concurrency = Math.max(1, Math.floor(options.concurrency));
  const maxRunningPerUser = Math.max(
    1,
    Math.min(concurrency, Math.floor(options.maxRunningPerUser)),
  );
  const workerId = `${hostname()}:${process.pid}:${randomUUID()}`;
  // One report per failure class per PROCESS, quiet repeats, backed-off
  // polling: a broken RPC fails every claim, and reporting each one filed an
  // event per tick for hours (MIKE-BACKEND-K: 2,451 events from one worker
  // thread).
  const failures = createPollFailureGate({
    label: "[upload-worker] iteration",
    baseDelayMs: UPLOAD_WORKER_POLL_MS,
    maxDelayMs: UPLOAD_WORKER_MAX_BACKOFF_MS,
  });
  let lastCleanupAt = 0;

  // One claim loop for all `concurrency` job slots; see uploads.claimLoop.ts
  // for why the slots do not each poll.
  const remote =
    options.hearsQueueSignal === false
      ? listenForRemoteUploadJobs(() => loop.wake())
      : null;
  const loop = startClaimLoop({
    concurrency,
    idleDelayMs: UPLOAD_WORKER_POLL_MS,
    maxIdleDelayMs: () =>
      remote && !remote.listening
        ? UPLOAD_WORKER_POLL_MS
        : UPLOAD_WORKER_MAX_IDLE_POLL_MS,
    failures,
    claim: async () => {
      const db = createServerSupabase();
      if (Date.now() - lastCleanupAt >= 60_000) {
        // Own scope: the stages cleanup marks must not land on a later job.
        await Promise.all([
          runIsolated(() => cleanupUploadSessions(db)),
          cleanupUploadProcessingTempFiles(),
        ]);
        lastCleanupAt = Date.now();
      }
      return claimNextUploadJob(db, workerId, maxRunningPerUser);
    },
    // Each job in its own Sentry isolation scope: several run in this
    // process at once, and the operation/stages one job records must not
    // land on another's failure.
    run: (jobId) =>
      runIsolated(() => processUploadJob(createServerSupabase(), jobId, workerId)),
    onFailure: (thrown, verdict) => {
      // Nothing above this loop: an error here means claiming or the job
      // wrapper itself broke, and without a report the worker just polls on.
      if (!verdict.report) return;
      const error = asReportableError(thrown);
      reportError(error, {
        tags: { component: "upload-worker", stage: "iteration" },
        extra: { worker_id: workerId },
      });
      // The Error object itself, not its message: the console bridge
      // recognises an already-reported object and files no duplicate.
      console.error("[upload-worker] iteration failed", { workerId, error });
    },
  });
  const stopListening = onUploadJobQueued(() => loop.wake());

  return () => {
    stopListening();
    remote?.stop();
    loop.stop();
  };
}
