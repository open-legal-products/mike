import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { scriptedDb } from "../../../__tests__/helpers/scriptedDb";
import type { DbJob } from "../../../lib/dbq/types";
const mocks = vi.hoisted(() => ({ download: vi.fn(), docx: vi.fn(), pdf: vi.fn(), convert: vi.fn(), sheet: vi.fn(), slides: vi.fn(), mammoth: vi.fn(), storageEnabled: true }));
vi.mock("../../../lib/storage", () => ({
  downloadFile: mocks.download,
  storageBackendKind: () => "s3",
  storageFailureClass: (failure: unknown) => (failure == null ? (mocks.storageEnabled ? "not_found" : "storage_unconfigured") : "other"),
}));
vi.mock("../../../lib/docxTrackedChanges", () => ({ extractDocxBodyText: mocks.docx }));
vi.mock("../../../lib/pdfText", () => ({ extractPdfTextForIndex: mocks.pdf }));
vi.mock("../../../lib/convert", () => ({ docxToPdf: mocks.convert }));
vi.mock("../../../lib/spreadsheet", () => ({ spreadsheetToLLMText: mocks.sheet }));
vi.mock("../../../lib/officeText", () => ({ extractPresentationText: mocks.slides }));
vi.mock("mammoth", () => ({ extractRawText: mocks.mammoth }));
import { NonRetryableJobError, processClaimedJob } from "../../../lib/dbq/runner";
import { ExtractionLimitError, withBackgroundExtraction } from "../../../lib/extraction/isolated";
const sentry = vi.hoisted(() => ({ reportError: vi.fn(), setOperation: vi.fn(), setDiagnosticTags: vi.fn() }));
vi.mock("../../../lib/observability/sentry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../lib/observability/sentry")>();
  sentry.reportError.mockImplementation(actual.reportError);
  return { ...actual, reportError: sentry.reportError, setOperation: sentry.setOperation, setDiagnosticTags: sentry.setDiagnosticTags };
});
import { diagnosticErrorTags } from "../../../lib/observability/sentryPrivacy";
import { extractDocumentText, handleDocumentExtractText, markDocumentTextFailed, backfillDocumentText, processDocumentTextInline, fileTypeClass, sizeBucket, textJobOrigin } from "../documents.indexing";
const job = { id: "job", kind: "document.extract_text", payload: { versionId: "v1", revision: "r1" }, status: "pending", attempts: 0, max_attempts: 3, run_at: "", claimed_at: null, finished_at: null, last_error: null, dedupe_key: null, result: null, created_at: "" } satisfies DbJob;
const bytes = new TextEncoder().encode("source bytes").buffer;
const version = { id: "v1", storage_path: "source", file_type: "docx", text_revision: "r1" };
beforeEach(() => { vi.resetAllMocks(); mocks.storageEnabled = true; mocks.download.mockResolvedValue(bytes); mocks.docx.mockResolvedValue("Complete clause\n\nAnother clause"); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

describe("version text extraction", () => {
  it("returns a busy claim to Postgres without download, terminal failure, or spending its last attempt", async () => {
    let release!: () => void;
    const held = withBackgroundExtraction({}, () => new Promise<void>((resolve) => { release = resolve; }));
    const fake = scriptedDb([{ table: "db_jobs", op: "update" }]);
    vi.useFakeTimers();
    const claimed = { ...job, status: "running" as const, attempts: 3, claimed_at: "2026-10-27T00:00:00Z" };
    try {
      const processing = processClaimedJob(fake.db, { "document.extract_text": handleDocumentExtractText }, claimed);
      await vi.advanceTimersByTimeAsync(60_000);
      await processing;
      expect(mocks.download).not.toHaveBeenCalled();
      expect(fake.calls[0].payload).toMatchObject({ status: "pending", attempts: 2 });
      expect(fake.calls[0].filters).toEqual(expect.arrayContaining([
        ["eq", "id", "job"], ["eq", "status", "running"], ["eq", "attempts", 3], ["eq", "claimed_at", claimed.claimed_at],
      ]));
      fake.done();
    } finally { release(); await held; }
  });
  it("waits for busy inline work and publishes it without a later sweep", async () => {
    vi.stubEnv("DB_JOBS_ENABLED", "false");
    let release!: () => void;
    const held = withBackgroundExtraction({}, () => new Promise<void>((resolve) => { release = resolve; }));
    const fake = scriptedDb([
      { table: "db_jobs", data: [job] },
      { table: "document_versions", data: version },
      { table: "document_version_texts", op: "update", data: { version_id: "v1" } },
      { rpc: "publish_document_text", data: true },
      { table: "db_jobs", op: "update" },
    ]);
    const processing = processDocumentTextInline(fake.db);
    try {
      await Promise.resolve();
      expect(mocks.download).not.toHaveBeenCalled();
    } finally { release(); await held; }
    await processing;
    expect(mocks.download).toHaveBeenCalledOnce();
    expect(fake.calls[4].payload).toMatchObject({ status: "done" });
    fake.done();
  });
  it("publishes complete text against the revision and source hash, removing only unsupported NUL", async () => {
    mocks.docx.mockResolvedValue("Full\0 text\n" + "x".repeat(100000));
    const fake = scriptedDb([{ table: "document_versions", data: version }, { table: "document_version_texts", op: "update", data: { version_id: "v1" } }, { rpc: "publish_document_text", data: true }]);
    await handleDocumentExtractText(fake.db, job);
    expect(fake.calls[0].filters).toContainEqual(["eq", "text_revision", "r1"]);
    expect(fake.calls[2].args).toEqual({ p_version_id: "v1", p_revision: "r1", p_text: "Full text\n" + "x".repeat(100000), p_sha256: createHash("sha256").update(Buffer.from(bytes)).digest("hex"), p_textless_pages: null });
    fake.done();
  });
  it("does not download superseded or deleted work", async () => {
    const fake = scriptedDb([{ table: "document_versions", data: null }]);
    await handleDocumentExtractText(fake.db, job); expect(mocks.download).not.toHaveBeenCalled(); fake.done();
  });
  it("skips an already-published revision", async () => {
    const fake = scriptedDb([{ table: "document_versions", data: version }, { table: "document_version_texts", op: "update", data: null }]);
    await handleDocumentExtractText(fake.db, job); expect(mocks.download).not.toHaveBeenCalled(); fake.done();
  });
  it("rejects source bytes that disagree with the persisted hash", async () => {
    const fake = scriptedDb([{ table: "document_versions", data: { ...version, content_sha256: "different" } }, { table: "document_version_texts", op: "update", data: { version_id: "v1" } }]);
    await expect(handleDocumentExtractText(fake.db, job)).rejects.toThrow("source_changed"); expect(mocks.docx).not.toHaveBeenCalled(); fake.done();
  });
  it("preserves successful empty extraction and OCR coverage", async () => {
    mocks.pdf.mockResolvedValue({ text: "", textlessPageCount: 4 });
    const fake = scriptedDb([{ table: "document_versions", data: { ...version, file_type: "pdf" } }, { table: "document_version_texts", op: "update", data: { version_id: "v1" } }, { rpc: "publish_document_text", data: true }]);
    await handleDocumentExtractText(fake.db, job);
    expect(fake.calls[2].args).toMatchObject({ p_text: "", p_textless_pages: 4 }); fake.done();
  });
  it("leaves a newer revision unchanged on terminal failure", async () => {
    const fake = scriptedDb([{ table: "document_version_texts", op: "update" }]);
    await markDocumentTextFailed(fake.db, job);
    expect(fake.calls[0].filters).toContainEqual(["eq", "source_revision", "r1"]);
    expect(fake.calls[0].payload).toMatchObject({ status: "failed", error_code: "extraction_failed" }); fake.done();
  });
  it("fails a file over the download backstop terminally without downloading it", async () => {
    const fake = scriptedDb([{ table: "document_versions", data: { ...version, file_type: "xlsx", size_bytes: 200 * 1024 * 1024 } }, { table: "document_version_texts", op: "update" }]);
    await handleDocumentExtractText(fake.db, job);
    expect(mocks.download).not.toHaveBeenCalled(); expect(mocks.sheet).not.toHaveBeenCalled();
    expect(fake.calls[1].payload).toMatchObject({ status: "failed", error_code: "too_large" }); fake.done();
  });
  it("fails a file that hits an extraction limit terminally instead of retrying", async () => {
    mocks.sheet.mockImplementation(() => { throw new ExtractionLimitError("took longer than 180s"); });
    const fake = scriptedDb([{ table: "document_versions", data: { ...version, file_type: "xlsx", size_bytes: 65 * 1024 * 1024 } }, { table: "document_version_texts", op: "update", data: { version_id: "v1" } }, { table: "document_version_texts", op: "update" }]);
    await handleDocumentExtractText(fake.db, job);
    expect(fake.calls[2].payload).toMatchObject({ status: "failed", error_code: "too_large" }); fake.done();
  });
  // The other half of that pair: a converter that could not start says
  // nothing about the bytes. The next attempt may find it, so the job keeps
  // its retries instead of failing a valid document on its first attempt.
  it("retries a document whose converter failed to start", async () => {
    const { AppError } = await import("../../../lib/appError.js");
    const spawnFailure = Object.assign(new Error("spawn soffice ENOENT"), { code: "ENOENT", syscall: "spawn soffice" });
    mocks.convert.mockRejectedValue(new AppError("conversion.unavailable", "LibreOffice could not be started", { cause: spawnFailure }));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fake = scriptedDb([
      { table: "document_versions", data: { ...version, file_type: "doc" } },
      { table: "document_version_texts", op: "update", data: { version_id: "v1" } },
      { table: "db_jobs", op: "update" },
    ]);
    await processClaimedJob(
      fake.db,
      { "document.extract_text": handleDocumentExtractText },
      { ...job, status: "running", attempts: 1 },
      { "document.extract_text": markDocumentTextFailed },
    );
    expect(fake.calls[2].payload).toMatchObject({ status: "pending" });
    expect(fake.calls[2].payload).not.toMatchObject({ status: "failed" });
    fake.done();
    expect(diagnosticErrorTags(sentry.reportError.mock.calls[0]![0])).toMatchObject({ error_kind: "conversion.unavailable", failure_code: "ENOENT" });
  });
  // The source hash already matched, so a parser rejection repeats on every
  // attempt: max_attempts=3 used to parse the same corrupt file three times.
  it("fails an unreadable document once instead of spending its retries", async () => {
    // JSZip's own rejection of a .docx that is not a ZIP container.
    mocks.docx.mockRejectedValue(new Error("Can't find end of central directory : is this a zip file ?"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fake = scriptedDb([
      { table: "document_versions", data: version },
      { table: "document_version_texts", op: "update", data: { version_id: "v1" } },
      { table: "db_jobs", op: "update" },
      { table: "document_version_texts", op: "update" },
    ]);
    await processClaimedJob(
      fake.db,
      { "document.extract_text": handleDocumentExtractText },
      { ...job, status: "running", attempts: 1 },
      { "document.extract_text": markDocumentTextFailed },
    );
    expect(fake.calls[2].payload).toMatchObject({ status: "failed", last_error: "document_text_unreadable" });
    expect(fake.calls[3].payload).toMatchObject({ status: "failed", error_code: "extraction_failed" });
    fake.done();
    // The user's own file, and nothing in Mike can read it: logged on the
    // server, not sent to Sentry.
    expect(sentry.setOperation).toHaveBeenCalledWith("documents.extract");
    expect(sentry.reportError).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith("[dbq] job permanently failed", expect.objectContaining({ kind: "document.extract_text", message: "document_text_unreadable" }));
  });
  // MIKE-BACKEND-KC: storage answered "no such object" for the version's file.
  // It used to be a plain Error, so each version was downloaded three times
  // and reported three times (warning, warning, error).
  it("fails a version whose source file is not in storage once, as a warning with its own kind and code", async () => {
    mocks.download.mockResolvedValue(null);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const fake = scriptedDb([
      { table: "document_versions", data: version },
      { table: "document_version_texts", op: "update", data: { version_id: "v1" } },
      { table: "document_version_texts", op: "update", data: [{ version_id: "v1" }] },
      { table: "db_jobs", op: "update" },
      { table: "document_version_texts", op: "update" },
    ]);
    await processClaimedJob(
      fake.db,
      { "document.extract_text": handleDocumentExtractText },
      { ...job, status: "running", attempts: 1 },
      { "document.extract_text": markDocumentTextFailed },
    );
    expect(mocks.download).toHaveBeenCalledOnce();
    expect(mocks.docx).not.toHaveBeenCalled();
    expect(fake.calls[2].payload).toMatchObject({ status: "failed", error_code: "source_unavailable" });
    expect(fake.calls[3].payload).toMatchObject({ status: "failed", last_error: "document_text_source_unavailable" });
    // The failure hook's generic code must not replace the specific one.
    expect(fake.calls[4].payload).toMatchObject({ error_code: "extraction_failed" });
    expect(fake.calls[4].filters).toContainEqual(["in", "status", ["pending", "processing"]]);
    fake.done();
    expect(sentry.reportError).toHaveBeenCalledOnce();
    const [reported, context] = sentry.reportError.mock.calls[0]!;
    expect(diagnosticErrorTags(reported)).toMatchObject({ error_kind: "extraction.source_unavailable" });
    expect(context).toMatchObject({ level: "warning", tags: { job_kind: "document.extract_text", attempt: 1, terminal: true } });
  });
  it("finishes a superseded version whose source was removed after the claim as a no-op, without a report", async () => {
    mocks.download.mockResolvedValue(null);
    const fake = scriptedDb([
      { table: "document_versions", data: version },
      { table: "document_version_texts", op: "update", data: { version_id: "v1" } },
      // The revision moved on: the guarded failure update matches no row.
      { table: "document_version_texts", op: "update", data: [] },
      { table: "db_jobs", op: "update" },
    ]);
    await processClaimedJob(fake.db, { "document.extract_text": handleDocumentExtractText }, { ...job, status: "running", attempts: 1 }, { "document.extract_text": markDocumentTextFailed });
    fake.done();
    expect(fake.calls[3].payload).toMatchObject({ status: "done" });
    expect(sentry.reportError).not.toHaveBeenCalled();
  });
  it("tags a source-unavailable failure with fixed words only: failure class, backend, origin, type class and size bucket", async () => {
    mocks.download.mockResolvedValue(null);
    const legacy = { ...version, filename: "Synthetic_Client_NDA.docx", size_bytes: 2_500_000, created_at: "2026-11-01T00:00:00Z" };
    const fake = scriptedDb([
      { table: "document_versions", data: legacy },
      { table: "document_version_texts", op: "update", data: { version_id: "v1" } },
      { table: "document_version_texts", op: "update", data: [{ version_id: "v1" }] },
    ]);
    await expect(handleDocumentExtractText(fake.db, { ...job, created_at: "2026-11-29T00:00:00Z" })).rejects.toThrow("document_text_source_unavailable");
    fake.done();
    const tags = Object.assign({}, ...sentry.setDiagnosticTags.mock.calls.map(([t]) => t));
    expect(tags).toEqual({ storage_backend: "s3", text_job_origin: "requeue_or_backfill", file_type_class: "word", size_bucket: "1mb_to_10mb", storage_failure: "not_found" });
    expect(JSON.stringify(tags)).not.toMatch(/Synthetic|source|v1|2500000/);
  });
  it("keeps a null download retryable when this worker has no storage configured", async () => {
    mocks.download.mockResolvedValue(null);
    mocks.storageEnabled = false;
    const fake = scriptedDb([
      { table: "document_versions", data: version },
      { table: "document_version_texts", op: "update", data: { version_id: "v1" } },
    ]);
    const error = await handleDocumentExtractText(fake.db, job).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(NonRetryableJobError);
    expect((error as Error).message).toBe("document_text_storage_unconfigured");
    fake.done();
    expect(sentry.setDiagnosticTags).toHaveBeenCalledWith({ storage_failure: "storage_unconfigured" });
  });
  it("tags a storage read that threw with its failure class and keeps it retryable", async () => {
    mocks.download.mockRejectedValue(Object.assign(new Error("connect timeout"), { code: "ETIMEDOUT" }));
    const fake = scriptedDb([
      { table: "document_versions", data: version },
      { table: "document_version_texts", op: "update", data: { version_id: "v1" } },
    ]);
    await expect(handleDocumentExtractText(fake.db, job)).rejects.toThrow("connect timeout");
    fake.done();
    expect(sentry.setDiagnosticTags).toHaveBeenCalledWith({ storage_failure: "other" });
  });
  it("classifies document facts into coarse buckets", () => {
    expect(["pdf", "DOCX", "rtf", "xlsx", "csv", "pptx", "txt", ""].map(fileTypeClass)).toEqual(["pdf", "word", "word", "spreadsheet", "spreadsheet", "presentation", "other", "other"]);
    expect([0, 1024 * 1024 - 1, 1024 * 1024, 10 * 1024 * 1024, 50 * 1024 * 1024, null, -1, Number.NaN, "12"].map(sizeBucket))
      .toEqual(["under_1mb", "under_1mb", "1mb_to_10mb", "10mb_to_50mb", "over_50mb", "unknown", "unknown", "unknown", "unknown"]);
    expect(textJobOrigin("2026-11-29T00:05:00Z", "2026-11-29T00:00:00Z")).toBe("new_version");
    expect(textJobOrigin("2026-11-29T00:11:00Z", "2026-11-29T00:00:00Z")).toBe("requeue_or_backfill");
    expect(textJobOrigin("", "2026-11-29T00:00:00Z")).toBe("unknown");
    expect(textJobOrigin("2026-11-29T00:00:00Z", undefined)).toBe("unknown");
  });
  // The counterexample: the same pdf_parse_failed kind, but pdf.js itself
  // could not load. That is the deployment, not the file, so it keeps its
  // retries and its report.
  it("still reports a PDF whose parser could not load", async () => {
    const { AppError } = await import("../../../lib/appError.js");
    const missing = Object.assign(new Error("Cannot find module 'pdfjs-dist'"), { code: "ERR_MODULE_NOT_FOUND" });
    mocks.pdf.mockRejectedValue(new AppError("extraction.pdf_parse_failed", "document_text_pdf_unreadable", {
      cause: new AppError("extraction.failed", "pdf.js could not be loaded", { cause: missing }),
    }));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const fake = scriptedDb([
      { table: "document_versions", data: { ...version, file_type: "pdf" } },
      { table: "document_version_texts", op: "update", data: { version_id: "v1" } },
      { table: "db_jobs", op: "update" },
    ]);
    await processClaimedJob(
      fake.db,
      { "document.extract_text": handleDocumentExtractText },
      { ...job, status: "running", attempts: 1 },
      { "document.extract_text": markDocumentTextFailed },
    );
    expect(fake.calls[2].payload).toMatchObject({ status: "pending" });
    fake.done();
    expect(sentry.reportError).toHaveBeenCalledOnce();
    expect(sentry.reportError.mock.calls[0]![1]).toMatchObject({ level: "warning", tags: { job_kind: "document.extract_text", terminal: false } });
  });
  it.each(["xlsx", "xlsm", "xls"])("uses the full spreadsheet reader for %s", async (type) => {
    mocks.sheet.mockReturnValue("Sheet and cell addresses");
    expect(await extractDocumentText(bytes, type)).toEqual({ text: "Sheet and cell addresses", textlessPageCount: null });
  });
  it.each(["doc", "ppt"])("converts legacy %s then uses strict PDF extraction", async (type) => {
    mocks.convert.mockResolvedValue(Buffer.from("pdf")); mocks.pdf.mockResolvedValue({ text: "Pages", textlessPageCount: 0 });
    expect(await extractDocumentText(bytes, type)).toEqual({ text: "Pages", textlessPageCount: 0 });
  });
  it("extracts slides and rejects unsupported formats", async () => {
    mocks.slides.mockResolvedValue("## Slide 1\nWords");
    expect((await extractDocumentText(bytes, "pptx")).text).toContain("Words");
    await expect(extractDocumentText(bytes, "exe")).rejects.toThrow("unsupported_format");
  });
  it("schedules a bounded resumable backfill with explicit failure retries", async () => {
    const fake = scriptedDb([{ rpc: "backfill_document_text", data: 3 }]);
    expect(await backfillDocumentText(fake.db, { limit: 25, retryFailed: true })).toBe(3);
    expect(fake.calls[0].args).toEqual({ p_limit: 25, p_retry_failed: true }); fake.done();
  });
  it("processes saved content inline when the queue runner is disabled", async () => {
    vi.stubEnv("DB_JOBS_ENABLED", "false");
    const fake = scriptedDb([{ table: "db_jobs", data: [job] }, { table: "document_versions", data: version }, { table: "document_version_texts", op: "update", data: { version_id: "v1" } }, { rpc: "publish_document_text", data: true }, { table: "db_jobs", op: "update" }]);
    await processDocumentTextInline(fake.db, ["v1"]);
    expect(fake.calls[0].filters).toContainEqual(["in", "payload->>versionId", ["v1"]]);
    expect(fake.calls[4].payload).toMatchObject({ status: "done" }); fake.done();
  });
  // The inline path has no runner above it: a failure was logged through
  // safeError and reached Sentry (if at all) as a context-free console line.
  // It is now reported once, named after the job, with the extractor's error
  // as the cause, and the console line carries the same object.
  it("reports an inline extraction failure once, named after the job", async () => {
    vi.stubEnv("DB_JOBS_ENABLED", "false");
    const cause = Object.assign(new Error("PRIVATE_NAME.docx is corrupt"), { code: "ENOENT" });
    mocks.docx.mockRejectedValue(cause);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const fake = scriptedDb([
      { table: "db_jobs", data: [job] },
      { table: "document_versions", data: version },
      { table: "document_version_texts", op: "update", data: { version_id: "v1" } },
      { table: "document_version_texts", op: "update" },
      { table: "db_jobs", op: "update" },
    ]);
    await processDocumentTextInline(fake.db, ["v1"]);
    expect(fake.calls[4].payload).toMatchObject({ status: "failed", last_error: "extraction_failed" }); fake.done();

    expect(sentry.reportError).toHaveBeenCalledOnce();
    const [reported, context] = sentry.reportError.mock.calls[0]!;
    // An errno is the environment, not the bytes: the extractor's own error
    // stays the cause, unwrapped, and the job keeps its retries.
    expect(diagnosticErrorTags(reported)).toEqual({ error_kind: "extraction.failed", failure_code: "ENOENT" });
    expect((reported as Error).cause).toBe(cause);
    expect(context).toMatchObject({ level: "error", tags: { component: "dbq", job_kind: "document.extract_text", terminal: true }, extra: { job_id: "job" } });
    expect(JSON.stringify(context)).not.toContain("PRIVATE_NAME");
    expect(log).toHaveBeenCalledWith(expect.any(String), reported);
    log.mockRestore();
  });
  it("keeps an extractor's own kind when the inline path reports it", async () => {
    vi.stubEnv("DB_JOBS_ENABLED", "false");
    const { AppError } = await import("../../../lib/appError.js");
    mocks.pdf.mockRejectedValue(new AppError("extraction.pdf_parse_failed", "document_text_pdf_unreadable"));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const fake = scriptedDb([
      { table: "db_jobs", data: [job] },
      { table: "document_versions", data: { ...version, file_type: "pdf" } },
      { table: "document_version_texts", op: "update", data: { version_id: "v1" } },
      { table: "document_version_texts", op: "update" },
      { table: "db_jobs", op: "update" },
    ]);
    await processDocumentTextInline(fake.db, ["v1"]);
    fake.done();
    const [reported] = sentry.reportError.mock.calls[0]!;
    expect(diagnosticErrorTags(reported)).toEqual({ error_kind: "extraction.pdf_parse_failed" });
  });
  // The inline path (DB_JOBS_ENABLED=false) reported a missing source as an
  // error while the job path reports it as a warning.
  it("reports a missing source inline with the job path's level and tags", async () => {
    mocks.download.mockResolvedValue(null);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const viaRunner = scriptedDb([
      { table: "document_versions", data: version },
      { table: "document_version_texts", op: "update", data: { version_id: "v1" } },
      { table: "document_version_texts", op: "update", data: [{ version_id: "v1" }] },
      { table: "db_jobs", op: "update" },
      { table: "document_version_texts", op: "update" },
    ]);
    await processClaimedJob(viaRunner.db, { "document.extract_text": handleDocumentExtractText }, { ...job, status: "running", attempts: 1 }, { "document.extract_text": markDocumentTextFailed });
    viaRunner.done();
    const runnerTags = Object.assign({}, ...sentry.setDiagnosticTags.mock.calls.map(([t]) => t));
    const [runnerError, runnerContext] = sentry.reportError.mock.calls[0]!;
    sentry.reportError.mockClear();
    sentry.setDiagnosticTags.mockClear();

    vi.stubEnv("DB_JOBS_ENABLED", "false");
    const inline = scriptedDb([
      { table: "db_jobs", data: [job] },
      { table: "document_versions", data: version },
      { table: "document_version_texts", op: "update", data: { version_id: "v1" } },
      { table: "document_version_texts", op: "update", data: [{ version_id: "v1" }] },
      { table: "document_version_texts", op: "update" },
      { table: "db_jobs", op: "update" },
    ]);
    await processDocumentTextInline(inline.db, ["v1"]);
    inline.done();
    expect(inline.calls[3].payload).toMatchObject({ status: "failed", error_code: "source_unavailable" });
    expect(sentry.reportError).toHaveBeenCalledOnce();
    const [inlineError, inlineContext] = sentry.reportError.mock.calls[0]!;
    expect(inlineContext.level).toBe("warning");
    expect(inlineContext.level).toBe(runnerContext.level);
    expect(diagnosticErrorTags(inlineError)).toEqual(diagnosticErrorTags(runnerError));
    const { attempt: _a, max_attempts: _m, ...runnerJobTags } = runnerContext.tags;
    expect(inlineContext.tags).toEqual(runnerJobTags);
    expect(Object.assign({}, ...sentry.setDiagnosticTags.mock.calls.map(([t]) => t))).toEqual(runnerTags);
  });
  it("leaves an unreadable file unreported inline, as the job path does", async () => {
    vi.stubEnv("DB_JOBS_ENABLED", "false");
    mocks.docx.mockRejectedValue(new Error("Can't find end of central directory : is this a zip file ?"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fake = scriptedDb([
      { table: "db_jobs", data: [job] },
      { table: "document_versions", data: version },
      { table: "document_version_texts", op: "update", data: { version_id: "v1" } },
      { table: "document_version_texts", op: "update" },
      { table: "db_jobs", op: "update" },
    ]);
    await processDocumentTextInline(fake.db, ["v1"]);
    fake.done();
    expect(fake.calls[4].payload).toMatchObject({ status: "failed" });
    expect(sentry.reportError).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith("[document-text-inline] extraction failed", { id: "job", message: "document_text_unreadable" });
  });
});
