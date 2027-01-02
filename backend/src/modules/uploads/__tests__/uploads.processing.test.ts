import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  utimes,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import JSZip from "jszip";
import { EXTRACTION_OPS } from "../../../lib/extraction/ops";
import { ExtractionBusyError, ExtractionLimitError, withExtractionRequest, withExtractionSlot } from "../../../lib/extraction/isolated";
import { Document, Packer, Paragraph } from "docx";
import { diagnosticErrorTags } from "../../../lib/observability/sentryPrivacy";
import { StorageOperationError } from "../../../lib/storage";

const mocks = vi.hoisted(() => ({
  maxUploadBytes: 100 * 1024 * 1024,
  deleteFile: vi.fn(),
  createFileReadStream: vi.fn(),
  copyFile: vi.fn(),
  officeFileToPdf: vi.fn(),
  recordAudit: vi.fn(),
  uploadFileFromPath: vi.fn(),
  createServerSupabase: vi.fn(),
  enqueueDbJob: vi.fn(),
  enqueueStorageCleanup: vi.fn(),
  requestDocumentCleanupDelivery: vi.fn(),
  reportError: vi.fn((_error: unknown, _context?: unknown) => null),
  setOperation: vi.fn(),
  markStage: vi.fn(),
  notifyUploadJobDueAt: vi.fn(),
  listenForRemoteUploadJobs: vi.fn(),
}));

vi.mock("../../../lib/observability/sentry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../lib/observability/sentry")>()),
  reportError: mocks.reportError,
  setOperation: mocks.setOperation,
  markStage: mocks.markStage,
}));

vi.mock("../../../lib/storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../lib/storage")>();
  return {
    ...actual,
    assertStorageConfigured: vi.fn(),
    deleteFile: mocks.deleteFile,
    // The best-effort wrapper resolves through the mocked delete so the
    // assertions on which objects were removed keep working.
    deleteFileBestEffort: (key: string) =>
      Promise.resolve(mocks.deleteFile(key)).catch(() => undefined),
    deleteFilesBestEffort: async (keys: Array<string | null | undefined>) => {
      for (const key of keys.filter(Boolean)) {
        await Promise.resolve(mocks.deleteFile(key)).catch(() => undefined);
      }
    },
    createFileReadStream: mocks.createFileReadStream,
    copyFile: mocks.copyFile,
    uploadFileFromPath: mocks.uploadFileFromPath,
  };
});

vi.mock("../../../lib/convert", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../lib/convert")>();
  return { ...actual, officeFileToPdf: mocks.officeFileToPdf };
});

vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readFile: vi.fn(actual.readFile),
    mkdir: vi.fn(actual.mkdir),
    readdir: vi.fn(actual.readdir),
  };
});
vi.mock("../uploads.manifest", async (original) => ({
  ...(await original<typeof import("../uploads.manifest")>()),
  get MAX_UPLOAD_SIZE_BYTES() { return mocks.maxUploadBytes; },
}));

vi.mock("../uploads.wake", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../uploads.wake")>()),
  notifyUploadJobDueAt: mocks.notifyUploadJobDueAt,
  listenForRemoteUploadJobs: mocks.listenForRemoteUploadJobs,
}));

vi.mock("../../../lib/audit", () => ({ recordAudit: mocks.recordAudit }));
vi.mock("../../../lib/dbq/enqueue", () => ({
  enqueueDbJob: mocks.enqueueDbJob,
  enqueueStorageCleanup: mocks.enqueueStorageCleanup,
  requestDocumentCleanupDelivery: mocks.requestDocumentCleanupDelivery,
}));
vi.mock("../../../lib/supabase", () => ({
  createServerSupabase: mocks.createServerSupabase,
}));

import {
  cleanupUploadProcessingTempFiles,
  cleanupUploadSessions,
  processUploadFile,
  processUploadJob,
  startUploadProcessingWorkers,
} from "../uploads.processing";
import { notifyUploadJobQueued } from "../uploads.wake";

type QueryResult = { data?: unknown; error?: unknown };

// The worker sweeps its temp directory before a claim, once a minute. Real
// file I/O does not complete while fake time advances, so a worker test that
// let it through would measure a claim loop stalled behind the sweep.
async function withInstantTempSweep(body: () => Promise<void>): Promise<void> {
  const actual = await vi.importActual<typeof import("node:fs/promises")>(
    "node:fs/promises",
  );
  vi.mocked(mkdir).mockResolvedValue(undefined);
  vi.mocked(readdir).mockResolvedValue([]);
  try {
    await body();
  } finally {
    vi.mocked(mkdir).mockImplementation(actual.mkdir);
    vi.mocked(readdir).mockImplementation(actual.readdir as typeof readdir);
  }
}

function fakeDb(
  singleResults: Record<string, QueryResult[]> = {},
  rows: Record<string, unknown[]> = {},
) {
  const calls: Array<{ table: string; operation: string; payload?: unknown }> = [];
  class Query {
    constructor(private readonly table: string) {}
    select() {
      return this;
    }
    insert() {
      return this;
    }
    update(payload: unknown) {
      calls.push({ table: this.table, operation: "update", payload });
      return this;
    }
    upsert(payload: unknown) {
      calls.push({ table: this.table, operation: "upsert", payload });
      return this;
    }
    delete() {
      calls.push({ table: this.table, operation: "delete" });
      return this;
    }
    eq() {
      return this;
    }
    is() {
      return this;
    }
    in() {
      return this;
    }
    not() {
      return this;
    }
    lt() {
      return this;
    }
    gte() {
      return this;
    }
    order() {
      return this;
    }
    limit() {
      return this;
    }
    single() {
      return Promise.resolve(
        singleResults[this.table]?.shift() ?? { data: null, error: null },
      );
    }
    maybeSingle() {
      return this.single();
    }
    then(resolve: (result: QueryResult) => unknown) {
      return Promise.resolve({ data: rows[this.table] ?? null, error: null }).then(resolve);
    }
  }

  return {
    calls,
    from: vi.fn((table: string) => new Query(table)),
    rpc: vi.fn(async (name: string, args: { p_version?: Record<string, unknown>; p_patch?: unknown }): Promise<QueryResult> => {
      // A version replacement is a function call; recorded as the update it is.
      if (name === "update_document_version_file") {
        calls.push({ table: "document_versions", operation: "update", payload: args.p_patch });
        return singleResults.document_versions?.shift() ?? { data: null, error: null };
      }
      return name === "create_document_version"
        ? { data: { ...args.p_version, version_number: args.p_version?.version_number ?? 3 }, error: null }
        : { data: "processing", error: null };
    }),
  };
}

function scriptedDb(results: QueryResult[]) {
  const calls: Array<{
    table: string;
    operation?: string;
    payload?: unknown;
  }> = [];
  const next = () =>
    Promise.resolve(results.shift() ?? { data: null, error: null });

  class Query {
    private readonly call: (typeof calls)[number];
    constructor(table: string) {
      this.call = { table };
      calls.push(this.call);
    }
    select() {
      this.call.operation ??= "select";
      return this;
    }
    insert(payload: unknown) {
      this.call.operation = "insert";
      this.call.payload = payload;
      return this;
    }
    update(payload: unknown) {
      this.call.operation = "update";
      this.call.payload = payload;
      return this;
    }
    upsert(payload: unknown) {
      this.call.operation = "upsert";
      this.call.payload = payload;
      return this;
    }
    delete() {
      this.call.operation = "delete";
      return this;
    }
    eq() {
      return this;
    }
    is() {
      return this;
    }
    in() {
      return this;
    }
    not() {
      return this;
    }
    lt() {
      return this;
    }
    gte() {
      return this;
    }
    order() {
      return this;
    }
    limit() {
      return this;
    }
    single() {
      return next();
    }
    maybeSingle() {
      return next();
    }
    then(resolve: (result: QueryResult) => unknown) {
      return next().then(resolve);
    }
  }

  return {
    calls,
    from: vi.fn((table: string) => new Query(table)),
    rpc: vi.fn(async (name: string, args: { p_version?: Record<string, unknown>; p_patch?: unknown }): Promise<QueryResult> => {
      if (name === "update_document_version_file") {
        calls.push({ table: "document_versions", operation: "update", payload: args.p_patch });
        return next();
      }
      return name === "create_document_version"
        ? { data: { ...args.p_version, version_number: args.p_version?.version_number ?? 3 }, error: null }
        : { data: "processing", error: null };
    }),
    remaining: results,
  };
}

const pdfBytes = Buffer.from("%PDF-1.7\n");

/** The smallest PDF pdf.js opens: one empty page, a cross-reference table, a trailer. */
function buildOnePagePdf(): Buffer {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>",
  ];
  let pdf = "%PDF-1.7\n";
  const offsets: number[] = [];
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xrefOffset = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, "binary");
}

const baseFile = {
  id: "22222222-2222-4222-8222-222222222222",
  session_id: "11111111-1111-4111-8111-111111111111",
  resource_id: "33333333-3333-4333-8333-333333333333",
  client_id: "client-1",
  filename: "contract.pdf",
  file_type: "pdf",
  content_type: "application/pdf",
  expected_size_bytes: pdfBytes.length,
  sealed_storage_path: "upload-sessions/user/session/file/sealed",
  target_folder_id: null,
  status: "uploaded",
  error_code: null,
  document_created_at: null as string | null,
};

// A file row whose first attempt already wrote the destination document.
const createdFile = {
  ...baseFile,
  document_created_at: "2026-09-16T00:00:00.000Z",
};

const baseSession = {
  id: "11111111-1111-4111-8111-111111111111",
  user_id: "44444444-4444-4444-8444-444444444444",
  user_email: "owner@example.com",
  purpose: "document_create" as const,
  destination: { scope: "standalone" },
  status: "processing",
};

function withDeclaredZipEntrySize(
  bytes: Buffer,
  entryName: string,
  declaredSize: number,
): Buffer {
  const result = Buffer.from(bytes);
  const nameBytes = Buffer.from(entryName);
  let nameOffset = 0;
  while ((nameOffset = result.indexOf(nameBytes, nameOffset)) !== -1) {
    const centralDirectoryOffset = nameOffset - 46;
    if (
      centralDirectoryOffset >= 0 &&
      result.readUInt32LE(centralDirectoryOffset) === 0x02014b50 &&
      result.readUInt16LE(centralDirectoryOffset + 28) === nameBytes.length
    ) {
      result.writeUInt32LE(declaredSize, centralDirectoryOffset + 24);
      return result;
    }
    nameOffset += nameBytes.length;
  }
  throw new Error(`ZIP entry not found: ${entryName}`);
}

async function minimalDocxBytes(
  contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`,
): Promise<Buffer> {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", contentTypesXml);
  zip.file(
    "_rels/.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`,
  );
  zip.file(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body><w:p><w:r><w:t>Hello</w:t></w:r></w:p></w:body>
</w:document>`,
  );
  return await zip.generateAsync({ type: "nodebuffer" });
}

describe("upload processing", () => {
  let processingTempRoot: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.maxUploadBytes = 100 * 1024 * 1024;
    processingTempRoot = await mkdtemp(join(tmpdir(), "mike-upload-test-"));
    process.env.UPLOAD_PROCESSING_TEMP_DIR = processingTempRoot;
    mocks.createFileReadStream.mockImplementation(() =>
      Readable.from([pdfBytes]),
    );
    mocks.copyFile.mockResolvedValue(undefined);
    mocks.officeFileToPdf.mockResolvedValue("/tmp/converted.pdf");
    mocks.uploadFileFromPath.mockResolvedValue(undefined);
    mocks.deleteFile.mockResolvedValue(undefined);
    mocks.recordAudit.mockResolvedValue(undefined);
    mocks.enqueueStorageCleanup.mockResolvedValue(undefined);
    mocks.requestDocumentCleanupDelivery.mockResolvedValue(0);
  });

  afterEach(async () => {
    expect(await readdir(processingTempRoot)).toEqual([]);
    await rm(processingTempRoot, { recursive: true, force: true });
    delete process.env.UPLOAD_PROCESSING_TEMP_DIR;
  });

  it("creates a document and V1 from a sealed object without an HTTP upload body", async () => {
    const document = {
      id: baseFile.resource_id,
      user_id: baseSession.user_id,
      folder_id: null,
      library_folder_id: null,
    };
    const db = fakeDb({ documents: [{ data: document, error: null }] });

    const result = await processUploadFile(db as never, baseSession, baseFile);

    expect(mocks.createFileReadStream).toHaveBeenCalledWith(
      baseFile.sealed_storage_path,
    );
    expect(mocks.copyFile).toHaveBeenCalledWith(
      baseFile.sealed_storage_path,
      expect.stringContaining(baseFile.resource_id),
    );
    expect(db.from).toHaveBeenCalledWith("documents");
    expect(db.rpc).toHaveBeenCalledWith("create_document_version", expect.objectContaining({ p_activate: true }));
    expect(mocks.recordAudit).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        action: "document.uploaded",
        documentId: baseFile.resource_id,
        userEmail: baseSession.user_email,
      }),
    );
    expect(result).toMatchObject({
      id: baseFile.resource_id,
      filename: "contract.pdf",
      active_version_number: 1,
    });
  });

  it("names the uploader on the created document, as document listings do", async () => {
    const document = { id: baseFile.resource_id, user_id: baseSession.user_id };
    const db = fakeDb(
      { documents: [{ data: document, error: null }] },
      { user_profiles: [{ user_id: baseSession.user_id, display_name: "Alice Example", email: "alice@example.com" }] },
    );

    const result = await processUploadFile(db as never, baseSession, baseFile);

    expect(result).toMatchObject({ owner_display_name: "Alice Example", owner_email: null });
  });

  it.each([
    ["nothing", pdfBytes],
    ["whitespace", Buffer.concat([Buffer.from(" \t\r\n\f"), pdfBytes])],
    ["a UTF-8 BOM", Buffer.concat([Buffer.from("\uFEFF"), pdfBytes])],
    ["whitespace and a BOM", Buffer.concat([Buffer.from(" \n\uFEFF\t"), pdfBytes])],
    // pdf.js accepts a header anywhere in the first 1024 bytes, so a
    // preamble that ends exactly there must still pass.
    ["a short binary preamble", Buffer.concat([Buffer.from("junk"), pdfBytes])],
    ["a preamble that fills the window", Buffer.concat([Buffer.from("x".repeat(1024 - "%PDF-".length)), pdfBytes])],
    // Past the window the signature search misses, but pdf.js still opens
    // the file by rebuilding its cross-reference table, so it must pass too.
    ["a preamble longer than the window, on a file pdf.js can parse", Buffer.concat([Buffer.from("x".repeat(1020)), buildOnePagePdf()])],
  ])(
    "accepts a PDF preceded by %s",
    async (_label, bytes) => {
      mocks.createFileReadStream.mockImplementation(() => Readable.from([bytes]));
      const db = fakeDb({ documents: [{ data: { id: baseFile.resource_id } }] });
      await processUploadFile(db as never, baseSession, {
        ...baseFile, expected_size_bytes: bytes.length,
      });
      expect(mocks.copyFile).toHaveBeenCalledOnce();
      expect(mocks.officeFileToPdf).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["an empty file", ""],
    ["a renamed text file", "plain text"],
    ["a ZIP container", "PK\u0003\u0004Office bytes"],
    ["a signature missing its dash", "%PDF"],
    ["whitespace only", " \uFEFF\n"],
    // The signature search misses and pdf.js has nothing to parse either.
    ["a bare header past 1024 bytes with no document behind it", "x".repeat(1024 - "%PDF-".length + 1) + "%PDF-1.7"],
  ])(
    "rejects %s before destination writes and removes the artifact",
    async (_label, content) => {
      const bytes = Buffer.from(content);
      mocks.createFileReadStream.mockImplementation(() => Readable.from([bytes]));
      const db = fakeDb();
      await expect(processUploadFile(db as never, baseSession, {
        ...baseFile, expected_size_bytes: bytes.length,
      })).rejects.toThrow("invalid_pdf_file");
      expect(db.from).not.toHaveBeenCalled();
      expect(db.rpc).not.toHaveBeenCalled();
      expect(mocks.copyFile).not.toHaveBeenCalled();
      expect(mocks.uploadFileFromPath).not.toHaveBeenCalled();
      expect(mocks.officeFileToPdf).not.toHaveBeenCalled();
      expect(await readdir(processingTempRoot)).toEqual([]);
    },
  );

  it.each([false, true])("keeps invalid PDFs terminal when already failed=%s", async (alreadyFailed) => {
    const bytes = Buffer.from("not a PDF");
    mocks.createFileReadStream.mockImplementation(() => Readable.from([bytes]));
    const db = scriptedDb([
      { data: { id: "job-1", session_id: baseSession.id, file_id: baseFile.id, attempts: 1, locked_by: "worker-1" } },
      { data: baseSession },
      { data: { ...baseFile, expected_size_bytes: bytes.length,
        ...(alreadyFailed ? { status: "error", error_code: "invalid_pdf_file" } : {}),
      } },
      ...(!alreadyFailed ? [
        { data: { id: "job-1" } }, // Initial heartbeat.
        { error: null }, // Processing status.
        { data: { id: "job-1" } }, // Failure heartbeat.
        { error: null }, // File error.
        { error: null }, // Document error.
        { data: { id: "job-1" } }, // Final heartbeat.
        { error: null }, // Remove failed document.
      ] : []),
      { data: [{ sealed_storage_path: baseFile.sealed_storage_path }] },
      { data: { id: "job-1" } },
    ]);
    await processUploadJob(db as never, "job-1", "worker-1");
    if (alreadyFailed) {
      expect(mocks.createFileReadStream).not.toHaveBeenCalled();
    } else {
      expect(db.calls).toContainEqual(expect.objectContaining({
        table: "upload_session_files", operation: "update",
        payload: expect.objectContaining({ status: "error", error_code: "invalid_pdf_file" }),
      }));
    }
    expect(db.calls.some((call) => (call.payload as { status?: string })?.status === "queued")).toBe(false);
    expect(db.calls).toContainEqual(expect.objectContaining({
      table: "upload_processing_jobs", operation: "update",
      payload: expect.objectContaining({ status: "completed", error_code: "partial_failure" }),
    }));
    expect(mocks.deleteFile).toHaveBeenCalledWith(baseFile.sealed_storage_path);
    expect(mocks.copyFile).not.toHaveBeenCalled();
    expect(db.remaining).toHaveLength(0);
  });

  it.each(["invalid_docx_package", "document_too_large"])("does not retry or reopen a DOCX already failed with %s", async (code) => {
    const job = { id: "job-1", session_id: baseSession.id, file_id: baseFile.id, attempts: 1, locked_by: "worker-1" };
    const db = fakeDb({
      upload_processing_jobs: [{ data: job }, { data: job }],
      upload_sessions: [{ data: baseSession }],
      upload_session_files: [{ data: { ...baseFile, file_type: "docx", status: "error", error_code: code } }],
    });
    await processUploadJob(db as never, job.id, "worker-1");
    expect(mocks.createFileReadStream).not.toHaveBeenCalled();
    expect(mocks.copyFile).not.toHaveBeenCalled();
    expect(db.from).not.toHaveBeenCalledWith("documents");
    expect(db.calls.some((call) => (call.payload as { status?: string })?.status === "queued")).toBe(false);
    expect(db.calls).toContainEqual(expect.objectContaining({ table: "upload_processing_jobs", payload: expect.objectContaining({ status: "completed", error_code: "partial_failure" }) }));
  });

  it("enforces the compressed-size ceiling before loading the archive (tiny injected limit)", async () => {
    const bytes = await minimalDocxBytes();
    mocks.maxUploadBytes = bytes.length - 1;
    mocks.createFileReadStream.mockImplementation(() => Readable.from([bytes]));
    const db = fakeDb();
    await expect(processUploadFile(db as never, baseSession, {
      ...baseFile, file_type: "docx", expected_size_bytes: bytes.length,
    })).rejects.toMatchObject({ code: "invalid_docx_package" });
    expect(readFile).not.toHaveBeenCalled();
    expect(db.from).not.toHaveBeenCalled();
    expect(mocks.copyFile).not.toHaveBeenCalled();
  });

  it("waits for a parser another file holds, then validates", async () => {
    const bytes = await minimalDocxBytes();
    mocks.createFileReadStream.mockImplementation(() => Readable.from([bytes]));
    const file = { ...baseFile, file_type: "docx", expected_size_bytes: bytes.length };
    // Another file's parse holds the single slot when this upload arrives.
    let release!: () => void;
    const held = withExtractionSlot({}, () => new Promise<void>((resolve) => { release = resolve; }));
    const db = fakeDb({ documents: [{ data: { id: file.resource_id } }] });
    const upload = processUploadFile(db as never, baseSession, file);
    const settled = vi.fn();
    void upload.then(settled, settled);
    await vi.waitFor(() => expect(mocks.createFileReadStream).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).not.toHaveBeenCalled();
    expect(mocks.copyFile).not.toHaveBeenCalled();
    release();
    await held;
    await expect(upload).resolves.toMatchObject({ id: file.resource_id });
    expect(readFile).toHaveBeenCalledOnce();
    expect(mocks.copyFile).toHaveBeenCalledOnce();
  });

  it("leaves room in the parser queue for an interactive parse while a DOCX batch waits", async () => {
    // Nine validations against a held parser: more than the parser queue
    // admits. Only one may sit in that queue; an interactive request arriving
    // meanwhile must be queued (and served first), not refused as busy.
    const bytes = await minimalDocxBytes();
    mocks.createFileReadStream.mockImplementation(() => Readable.from([bytes]));
    const file = { ...baseFile, file_type: "docx", expected_size_bytes: bytes.length };
    let release!: () => void;
    const held = withExtractionSlot({}, () => new Promise<void>((resolve) => { release = resolve; }));
    const db = fakeDb({ documents: Array.from({ length: 9 }, () => ({ data: { id: file.resource_id } })) });
    const uploads = Array.from({ length: 9 }, () => processUploadFile(db as never, baseSession, file));
    const order: string[] = [];
    void uploads[0]!.then(() => order.push("upload"), () => order.push("upload"));
    await vi.waitFor(() => expect(mocks.createFileReadStream).toHaveBeenCalledTimes(9));
    const interactive = withExtractionRequest(async () => { order.push("interactive"); });
    const refused = vi.fn();
    void interactive.catch(refused);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(refused).not.toHaveBeenCalled();
    release();
    await held;
    await interactive;
    const outcomes = await Promise.allSettled(uploads);
    expect(outcomes.map((outcome) => outcome.status)).toEqual(Array(9).fill("fulfilled"));
    expect(order[0]).toBe("interactive");
  });

  it("requeues a DOCX the parser stayed too busy for without spending an attempt or reporting", async () => {
    const parse = vi.spyOn(EXTRACTION_OPS, "validateDocxPackage").mockRejectedValueOnce(new ExtractionBusyError());
    const bytes = await minimalDocxBytes();
    mocks.createFileReadStream.mockImplementation(() => Readable.from([bytes]));
    const file = { ...baseFile, file_type: "docx", expected_size_bytes: bytes.length };
    const job = { id: "job-1", session_id: baseSession.id, file_id: file.id, attempts: 2, locked_by: "worker-1" };
    const db = fakeDb({
      upload_processing_jobs: Array.from({ length: 4 }, () => ({ data: job })),
      upload_sessions: [{ data: baseSession }],
      upload_session_files: [{ data: file }],
    });
    const startedAt = Date.now();
    try {
      await processUploadJob(db as never, job.id, "worker-1");
    } finally { parse.mockRestore(); }
    expect(db.calls).toContainEqual(expect.objectContaining({
      table: "upload_processing_jobs",
      payload: expect.objectContaining({ status: "queued", attempts: 1 }),
    }));
    // The worker is told when the deferral ends (30 s), so an idle loop
    // claims the job then instead of at its next poll.
    expect(mocks.notifyUploadJobDueAt).toHaveBeenCalledOnce();
    const deferredUntil = mocks.notifyUploadJobDueAt.mock.calls[0][0] as number;
    expect(deferredUntil).toBeGreaterThanOrEqual(startedAt + 30_000);
    expect(deferredUntil).toBeLessThanOrEqual(Date.now() + 30_000);
    expect(db.calls).toContainEqual(expect.objectContaining({
      table: "upload_session_files", payload: expect.objectContaining({ status: "uploaded" }),
    }));
    expect(db.calls.some((call) => (call.payload as { status?: string })?.status === "error")).toBe(false);
    expect(mocks.reportError).not.toHaveBeenCalled();
    expect(mocks.copyFile).not.toHaveBeenCalled();
  });

  it.each([
    ["malformed", null, "invalid_docx_package", false],
    ["deadline", new ExtractionLimitError("parser deadline exceeded"), "document_too_large", false],
    ["memory", new ExtractionLimitError("parser memory budget exceeded"), "document_too_large", false],
    ["off-mode allocation", new RangeError("Array buffer allocation failed"), "document_too_large", false],
    ["unexpected child exit", new Error("extraction process exited without a result"), "processing_failed", true],
  ] as const)("classifies DOCX %s without destination mutations", async (_label, error, code, retry) => {
    const parse = vi.spyOn(EXTRACTION_OPS, "validateDocxPackage");
    if (error) parse.mockRejectedValueOnce(error);
    else parse.mockResolvedValueOnce({ text: "", valid: false });
    const bytes = await minimalDocxBytes();
    mocks.createFileReadStream.mockImplementation(() => Readable.from([bytes]));
    const file = { ...baseFile, file_type: "docx", filename: "ordinary.docx", expected_size_bytes: bytes.length };
    const job = { id: "job-1", session_id: baseSession.id, file_id: file.id, attempts: 1, locked_by: "worker-1" };
    const db = fakeDb({
      upload_processing_jobs: Array.from({ length: 8 }, () => ({ data: job })),
      upload_sessions: [{ data: baseSession }],
      upload_session_files: [{ data: file }],
    });
    try {
      await processUploadJob(db as never, job.id, "worker-1");
      expect(db.calls).toContainEqual(expect.objectContaining({ table: "upload_session_files", payload: expect.objectContaining({ status: "error", error_code: code }) }));
      expect(db.calls.some((call) => call.table === "upload_processing_jobs" && (call.payload as { status?: string })?.status === "queued")).toBe(retry);
      // No document is created, but the failure runs the same destination
      // cleanup as any other, so a row an earlier attempt left behind is closed.
      expect(db.calls.some((call) => call.table === "documents" && call.operation === "upsert")).toBe(false);
      expect(db.calls).toContainEqual(expect.objectContaining({
        table: "documents", operation: "update", payload: expect.objectContaining({ status: "error" }),
      }));
      expect(db.from).not.toHaveBeenCalledWith("document_versions");
      expect(mocks.copyFile).not.toHaveBeenCalled();
      expect(mocks.officeFileToPdf).not.toHaveBeenCalled();
      expect(mocks.uploadFileFromPath).not.toHaveBeenCalled();
      expect(await readdir(processingTempRoot)).toEqual([]);
    } finally { parse.mockRestore(); }
  });

  it("closes the document an earlier attempt created when a reclaimed DOCX job fails validation", async () => {
    // Attempt 1 validated, upserted the document row and stamped the marker,
    // then lost its worker mid-conversion. The reclaimed job validates again;
    // this time the parser's budget runs out. The document must not stay
    // "processing" forever because the failure happened before the destination.
    const parse = vi.spyOn(EXTRACTION_OPS, "validateDocxPackage")
      .mockRejectedValueOnce(new ExtractionLimitError("parser deadline exceeded"));
    const bytes = await minimalDocxBytes();
    mocks.createFileReadStream.mockImplementation(() => Readable.from([bytes]));
    const file = {
      ...baseFile, file_type: "docx", filename: "ordinary.docx", expected_size_bytes: bytes.length,
      status: "processing", document_created_at: "2026-11-11T10:00:00.000Z",
    };
    const job = { id: "job-1", session_id: baseSession.id, file_id: file.id, attempts: 2, locked_by: "worker-1" };
    const db = fakeDb({
      upload_processing_jobs: Array.from({ length: 8 }, () => ({ data: job })),
      upload_sessions: [{ data: baseSession }],
      upload_session_files: [{ data: file }],
      // The row has no version yet, so the guarded delete removes it.
      documents: [{ data: { id: file.resource_id } }],
    });
    try {
      await processUploadJob(db as never, job.id, "worker-1");
    } finally { parse.mockRestore(); }
    expect(db.calls).toContainEqual(expect.objectContaining({
      table: "upload_session_files", payload: expect.objectContaining({ status: "error", error_code: "document_too_large" }),
    }));
    expect(db.calls).toContainEqual(expect.objectContaining({
      table: "documents", operation: "update", payload: expect.objectContaining({ status: "error" }),
    }));
    expect(db.calls).toContainEqual(expect.objectContaining({ table: "documents", operation: "delete" }));
    expect(mocks.deleteFile).toHaveBeenCalledWith(`documents/${baseSession.user_id}/${file.resource_id}/source.docx`);
    expect(db.calls.some((call) => call.table === "documents" && call.operation === "upsert")).toBe(false);
    expect(db.calls.some((call) => (call.payload as { status?: string })?.status === "queued")).toBe(false);
  });

  it("keeps the files of a version an earlier attempt committed when a reclaimed DOCX job fails", async () => {
    // Attempt 1 got as far as create_document_version, which set
    // current_version_id, then lost its worker before marking the upload
    // completed. The reclaimed attempt's validation fails terminally. The
    // guarded row delete keeps the document, so its version's source and
    // rendition objects must survive too.
    const parse = vi.spyOn(EXTRACTION_OPS, "validateDocxPackage")
      .mockRejectedValueOnce(new ExtractionLimitError("parser memory budget exceeded"));
    const bytes = await minimalDocxBytes();
    mocks.createFileReadStream.mockImplementation(() => Readable.from([bytes]));
    const file = {
      ...baseFile, file_type: "docx", filename: "ordinary.docx", expected_size_bytes: bytes.length,
      status: "processing", document_created_at: "2026-11-11T10:00:00.000Z",
    };
    const job = { id: "job-1", session_id: baseSession.id, file_id: file.id, attempts: 2, locked_by: "worker-1" };
    const db = fakeDb({
      upload_processing_jobs: Array.from({ length: 8 }, () => ({ data: job })),
      upload_sessions: [{ data: baseSession }],
      upload_session_files: [{ data: file }],
      // current_version_id is set, so the guarded delete matches no row.
      documents: [{ data: null }],
    });
    try {
      await processUploadJob(db as never, job.id, "worker-1");
    } finally { parse.mockRestore(); }
    expect(db.calls).toContainEqual(expect.objectContaining({ table: "documents", operation: "delete" }));
    const documentKeys = mocks.deleteFile.mock.calls
      .map(([key]) => String(key))
      .filter((key) => key.startsWith(`documents/${baseSession.user_id}/${file.resource_id}/`));
    expect(documentKeys).toEqual([]);
    expect(db.calls).toContainEqual(expect.objectContaining({
      table: "upload_session_files", payload: expect.objectContaining({ status: "error", error_code: "document_too_large" }),
    }));
  });

  it("rejects a .docx upload that is a ZIP but not a Word package", async () => {
    const zip = new JSZip();
    zip.file("not-word.txt", "hello");
    const bytes = await zip.generateAsync({ type: "nodebuffer" });
    mocks.createFileReadStream.mockImplementation(() =>
      Readable.from([bytes]),
    );

    const db = fakeDb();
    await expect(
      processUploadFile(db as never, baseSession, {
        ...baseFile,
        filename: "fake.docx",
        file_type: "docx",
        content_type:
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        expected_size_bytes: bytes.length,
      }),
    ).rejects.toThrow("invalid_docx_package");

    expect(mocks.copyFile).not.toHaveBeenCalled();
    expect(db.from).not.toHaveBeenCalled();
  });

  it("rejects a DOCX whose package relationship points at another part", async () => {
    const zip = await JSZip.loadAsync(await minimalDocxBytes());
    const relationships = await zip.file("_rels/.rels")!.async("string");
    zip.file("_rels/.rels", relationships.replace('Target="word/document.xml"', 'Target="word/other.xml"'));
    zip.file("word/other.xml", "not a Word document");
    const bytes = await zip.generateAsync({ type: "nodebuffer" });
    mocks.createFileReadStream.mockImplementation(() => Readable.from([bytes]));
    const db = fakeDb({ documents: [{ data: { id: baseFile.resource_id }, error: null }] });

    await expect(processUploadFile(db as never, baseSession, {
      ...baseFile,
      filename: "fake.docx",
      file_type: "docx",
      expected_size_bytes: bytes.length,
    })).rejects.toThrow("invalid_docx_package");
    expect(mocks.copyFile).not.toHaveBeenCalled();
    expect(mocks.officeFileToPdf).not.toHaveBeenCalled();
    expect(db.from).not.toHaveBeenCalled();
  });

  it("rejects a DOCX whose main part is not WordprocessingML", async () => {
    const zip = await JSZip.loadAsync(await minimalDocxBytes());
    zip.file("word/document.xml", '<document xmlns="urn:not-word"><body/></document>');
    const bytes = await zip.generateAsync({ type: "nodebuffer" });
    mocks.createFileReadStream.mockImplementation(() => Readable.from([bytes]));
    const db = fakeDb({ documents: [{ data: { id: baseFile.resource_id }, error: null }] });

    await expect(processUploadFile(db as never, baseSession, {
      ...baseFile,
      filename: "fake.docx",
      file_type: "docx",
      expected_size_bytes: bytes.length,
    })).rejects.toThrow("invalid_docx_package");
    expect(mocks.copyFile).not.toHaveBeenCalled();
    expect(mocks.officeFileToPdf).not.toHaveBeenCalled();
    expect(db.from).not.toHaveBeenCalled();
  });

  it.each([
    ["no office-document relationship", (xml: string) => xml.replace(/<Relationship Id[^>]+\/>/, "")],
    ["wrong relationship type", (xml: string) => xml.replace(/\/officeDocument"/, '/image"')],
    ["external main relationship", (xml: string) => xml.replace('Target="', 'TargetMode="External" Target="')],
    ["external URL", (xml: string) => xml.replace('Target="word/', 'Target="https://example.invalid/word/')],
    ["network-path target", (xml: string) => xml.replace('Target="word/', 'Target="//docx.invalid/word/')],
    ["whitespace-prefixed network target", (xml: string) => xml.replace('Target="word/', 'Target=" //docx.invalid/word/')],
    ["backslash target", (xml: string) => xml.replace('word/document.xml"', 'word\\\\document.xml"')],
    ["unknown target mode", (xml: string) => xml.replace('Target="', 'TargetMode="Other" Target="')],
    ["missing target", (xml: string) => xml.replace('Target="word/document.xml"', "")],
    ["fragment target", (xml: string) => xml.replace('word/document.xml"', 'word/document.xml#part"')],
    ["wrong package namespace", (xml: string) => xml.replace('package/2006/relationships', 'package/2006/not-relationships')],
    ["extra colon in relationships root QName", (xml: string) => xml.replace(/Relationships/g, 'r:Relationships:extra').replace(/<Relationship /g, '<r:Relationship ').replace('xmlns=', 'xmlns:r=')],
    ["extra colon in relationship QName", (xml: string) => xml.replace(/Relationships/g, 'r:Relationships').replace(/<Relationship /g, '<r:Relationship:extra ').replace('xmlns=', 'xmlns:r=')],
    ["duplicate main relationships", (xml: string) => xml.replace(/(<Relationship Id[^>]+\/>)/, '$1$1')],
    ["malformed relationships XML", (xml: string) => xml.replace('</Relationships>', '')],
    ["entity declaration", (xml: string) => '<!DOCTYPE Relationships [<!ENTITY target SYSTEM "https://example.invalid/word/document.xml">]>' + xml.replace(/<\?xml[^>]+\?>/, '')],
  ])("rejects DOCX package XML with %s", async (_name, change) => {
    const zip = await JSZip.loadAsync(await minimalDocxBytes());
    zip.file("_rels/.rels", change(await zip.file("_rels/.rels")!.async("string")));
    const bytes = await zip.generateAsync({ type: "nodebuffer" });
    mocks.createFileReadStream.mockImplementation(() => Readable.from([bytes]));
    const db = fakeDb({ documents: [{ data: { id: baseFile.resource_id }, error: null }] });

    await expect(processUploadFile(db as never, baseSession, {
      ...baseFile, filename: "fake.docx", file_type: "docx", expected_size_bytes: bytes.length,
    })).rejects.toThrow("invalid_docx_package");
    expect(mocks.copyFile).not.toHaveBeenCalled();
    expect(mocks.officeFileToPdf).not.toHaveBeenCalled();
    expect(db.from).not.toHaveBeenCalled();
  });

  it.each(["word/document.xml", "_rels/.rels", "[Content_Types].xml"])(
    "accepts whitespace before a processing instruction in %s",
    async (part) => {
      const zip = await JSZip.loadAsync(await minimalDocxBytes());
      const xml = await zip.file(part)!.async("string");
      zip.file(part, xml.replace("?>", '?>\n \t<?mso-application progid="Word.Document"?>'));
      const bytes = await zip.generateAsync({ type: "nodebuffer" });
      mocks.createFileReadStream.mockImplementation(() => Readable.from([bytes]));
      const db = fakeDb({ documents: [{ data: { id: baseFile.resource_id }, error: null }] });

      await expect(processUploadFile(db as never, baseSession, {
        ...baseFile, filename: "valid.docx", file_type: "docx", expected_size_bytes: bytes.length,
      })).resolves.toMatchObject({ id: baseFile.resource_id });
      expect(mocks.copyFile).toHaveBeenCalledOnce();
      expect(mocks.officeFileToPdf).not.toHaveBeenCalled();
      expect(db.rpc).toHaveBeenCalledWith("create_document_version", expect.objectContaining({ p_activate: true }));
      expect(await readdir(processingTempRoot)).toEqual([]);
    },
  );

  it.each([
    ["word/document.xml", "non-whitespace top-level text"],
    ["_rels/.rels", "non-whitespace top-level text"],
    ["[Content_Types].xml", "non-whitespace top-level text"],
    ["word/document.xml", "multiple roots"],
    ["_rels/.rels", "multiple roots"],
    ["[Content_Types].xml", "multiple roots"],
  ])("rejects %s with %s before a processing instruction", async (part, invalid) => {
    const zip = await JSZip.loadAsync(await minimalDocxBytes());
    const xml = await zip.file(part)!.async("string");
    const extra = invalid === "multiple roots" ? "<extra/>" : "not-whitespace";
    zip.file(part, xml.replace("?>", `?>\n${extra}\n<?mso-application progid="Word.Document"?>`));
    const bytes = await zip.generateAsync({ type: "nodebuffer" });
    mocks.createFileReadStream.mockImplementation(() => Readable.from([bytes]));
    const db = fakeDb();

    await expect(processUploadFile(db as never, baseSession, {
      ...baseFile, filename: "fake.docx", file_type: "docx", expected_size_bytes: bytes.length,
    })).rejects.toThrow("invalid_docx_package");
    expect(mocks.copyFile).not.toHaveBeenCalled();
    expect(mocks.officeFileToPdf).not.toHaveBeenCalled();
    expect(db.from).not.toHaveBeenCalled();
    expect(db.rpc).not.toHaveBeenCalled();
    expect(await readdir(processingTempRoot)).toEqual([]);
  });

  it.each([
    ["word/document.xml", "w:document"],
    ["word/document.xml", "w:body"],
    ["_rels/.rels", "Relationships"],
    ["_rels/.rels", "Relationship"],
    ["[Content_Types].xml", "Types"],
    ["[Content_Types].xml", "Override"],
  ])("rejects whitespace-padded namespace on %s %s", async (part, element) => {
    const zip = await JSZip.loadAsync(await minimalDocxBytes());
    const xml = await zip.file(part)!.async("string");
    const declaration = xml.match(/xmlns(?::w)?="([^"]+)"/)![0];
    const paddedDeclaration = declaration.replace('="', '=" ').replace(/"$/, ' "');
    const isRoot = ["w:document", "Relationships", "Types"].includes(element);
    zip.file(part, isRoot
      ? xml.replace(declaration, paddedDeclaration)
      : xml.replace(new RegExp(`<${element}(?=[\\s>])`), `<${element} ${paddedDeclaration}`));
    const bytes = await zip.generateAsync({ type: "nodebuffer" });
    mocks.createFileReadStream.mockImplementation(() => Readable.from([bytes]));
    const db = fakeDb({ documents: [{ data: { id: baseFile.resource_id }, error: null }] });

    await expect(processUploadFile(db as never, baseSession, {
      ...baseFile, filename: "fake.docx", file_type: "docx", expected_size_bytes: bytes.length,
    })).rejects.toThrow("invalid_docx_package");
    expect(mocks.copyFile).not.toHaveBeenCalled();
    expect(mocks.officeFileToPdf).not.toHaveBeenCalled();
    expect(db.from).not.toHaveBeenCalled();
    expect(await readdir(processingTempRoot)).toEqual([]);
  });

  it.each([
    ["plain text", "not XML"],
    ["empty main part", ""],
    ["malformed main XML", '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body></w:document>'],
    ["wrong main root", '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body/></w:styles>'],
    ["extra colon in document QName", '<w:document:extra xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body/></w:document:extra>'],
    ["extra colon in body QName", '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body:extra/></w:document>'],
    ["missing body", '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>'],
    ["wrong body namespace", '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body xmlns:w="urn:not-word"/></w:document>'],
    ["duplicate document roots", '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body/></w:document>'.repeat(2)],
    ["duplicate bodies", '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body/><w:body/></w:document>'],
    ["main XML DTD", '<!DOCTYPE document SYSTEM "https://example.invalid/word.dtd"><document xmlns="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><body/></document>'],
  ])("rejects DOCX main XML with %s", async (_name, xml) => {
    const zip = await JSZip.loadAsync(await minimalDocxBytes());
    zip.file("word/document.xml", xml);
    const bytes = await zip.generateAsync({ type: "nodebuffer" });
    mocks.createFileReadStream.mockImplementation(() => Readable.from([bytes]));
    const db = fakeDb({ documents: [{ data: { id: baseFile.resource_id }, error: null }] });

    await expect(processUploadFile(db as never, baseSession, {
      ...baseFile, filename: "fake.docx", file_type: "docx", expected_size_bytes: bytes.length,
    })).rejects.toThrow("invalid_docx_package");
    expect(mocks.copyFile).not.toHaveBeenCalled();
    expect(mocks.officeFileToPdf).not.toHaveBeenCalled();
    expect(db.from).not.toHaveBeenCalled();
  });

  it.each([
    ["default namespace and empty body", '<document xmlns="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><body/></document>'],
    ["alternate prefixes", '<word:document xmlns:word="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:b="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><b:body/></word:document>'],
    ["strict namespace", '<w:document xmlns:w="http://purl.oclc.org/ooxml/wordprocessingml/main"><w:body/></w:document>'],
  ])("accepts valid DOCX with %s", async (_name, xml) => {
    const zip = await JSZip.loadAsync(await minimalDocxBytes());
    zip.file("word/document.xml", xml);
    const relationships = await zip.file("_rels/.rels")!.async("string");
    zip.file("_rels/.rels", relationships
      .replace(/Relationships/g, 'r:Relationships')
      .replace(/<Relationship /g, '<r:Relationship ')
      .replace('xmlns=', 'xmlns:r=')
      .replace(
        'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument',
        _name === "strict namespace"
          ? 'http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument'
          : 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument',
      )
      .replace('Target="word/', 'TargetMode="Internal" Target="/word/'));
    const bytes = await zip.generateAsync({ type: "nodebuffer" });
    mocks.createFileReadStream.mockImplementation(() => Readable.from([bytes]));
    const db = fakeDb({ documents: [{ data: { id: baseFile.resource_id }, error: null }] });

    await expect(processUploadFile(db as never, baseSession, {
      ...baseFile, filename: "valid.docx", file_type: "docx", expected_size_bytes: bytes.length,
    })).resolves.toMatchObject({ id: baseFile.resource_id });
    expect(mocks.copyFile).toHaveBeenCalledOnce();
    expect(mocks.officeFileToPdf).not.toHaveBeenCalled();
  });

  it("rejects invalid UTF-8 in the main XML", async () => {
    const zip = await JSZip.loadAsync(await minimalDocxBytes());
    const xml = await zip.file("word/document.xml")!.async("string");
    zip.file("word/document.xml", Buffer.concat([
      Buffer.from(xml.slice(0, xml.indexOf("Hello"))),
      Buffer.from([0xff]),
      Buffer.from(xml.slice(xml.indexOf("Hello") + "Hello".length)),
    ]));
    const bytes = await zip.generateAsync({ type: "nodebuffer" });
    mocks.createFileReadStream.mockImplementation(() => Readable.from([bytes]));
    const db = fakeDb({ documents: [{ data: { id: baseFile.resource_id }, error: null }] });

    await expect(processUploadFile(db as never, baseSession, {
      ...baseFile, filename: "fake.docx", file_type: "docx", expected_size_bytes: bytes.length,
    })).rejects.toThrow("invalid_docx_package");
    expect(mocks.copyFile).not.toHaveBeenCalled();
  });

  it.each(["utf16le", "utf16be"])("accepts a UTF-16 main document (%s)", async (encoding) => {
    const zip = await JSZip.loadAsync(await minimalDocxBytes());
    const xml = (await zip.file("word/document.xml")!.async("string"))
      .replace('encoding="UTF-8"', 'encoding="UTF-16"');
    const encoded = Buffer.from('\uFEFF' + xml, "utf16le");
    zip.file("word/document.xml", encoding === "utf16be" ? encoded.swap16() : encoded);
    const bytes = await zip.generateAsync({ type: "nodebuffer" });
    mocks.createFileReadStream.mockImplementation(() => Readable.from([bytes]));
    const db = fakeDb({ documents: [{ data: { id: baseFile.resource_id }, error: null }] });

    await expect(processUploadFile(db as never, baseSession, {
      ...baseFile, filename: "valid.docx", file_type: "docx", expected_size_bytes: bytes.length,
    })).resolves.toMatchObject({ id: baseFile.resource_id });
  });

  it("accepts a DOCX generated by the existing document library", async () => {
    const bytes = await Packer.toBuffer(new Document({
      sections: [{ children: [new Paragraph("Hello")] }],
    }));
    mocks.createFileReadStream.mockImplementation(() => Readable.from([bytes]));
    const db = fakeDb({ documents: [{ data: { id: baseFile.resource_id }, error: null }] });

    await expect(processUploadFile(db as never, baseSession, {
      ...baseFile, filename: "generated.docx", file_type: "docx", expected_size_bytes: bytes.length,
    })).resolves.toMatchObject({ id: baseFile.resource_id });
    expect(mocks.copyFile).toHaveBeenCalledOnce();
    expect(mocks.officeFileToPdf).not.toHaveBeenCalled();
  });

  it.each(["_rels/.rels", "word/document.xml"])("rejects %s with forged decompressed size metadata", async (part) => {
    const bytes = withDeclaredZipEntrySize(await minimalDocxBytes(), part, 1);
    mocks.createFileReadStream.mockImplementation(() => Readable.from([bytes]));

    await expect(processUploadFile(fakeDb() as never, baseSession, {
      ...baseFile, filename: "fake.docx", file_type: "docx", expected_size_bytes: bytes.length,
    })).rejects.toThrow("invalid_docx_package");
    expect(mocks.copyFile).not.toHaveBeenCalled();
  });
  it.each([
    ["prefixed root and override", '<ct:Types xmlns:ct="http://schemas.openxmlformats.org/package/2006/content-types"><ct:Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></ct:Types>'],
    ["different override prefix", '<ct:Types xmlns:ct="http://schemas.openxmlformats.org/package/2006/content-types"><part:Override xmlns:part="http://schemas.openxmlformats.org/package/2006/content-types" PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></ct:Types>'],
    ["Unicode prefixes", '<型:Types xmlns:型="http://schemas.openxmlformats.org/package/2006/content-types"><型:Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></型:Types>'],
  ])("accepts DOCX content-types with %s", async (_name, xml) => {
    const bytes = await minimalDocxBytes(xml);
    mocks.createFileReadStream.mockImplementation(() => Readable.from([bytes]));
    const db = fakeDb({ documents: [{ data: { id: baseFile.resource_id }, error: null }] });

    await expect(processUploadFile(db as never, baseSession, {
      ...baseFile, filename: "valid.docx", file_type: "docx", expected_size_bytes: bytes.length,
    })).resolves.toMatchObject({ id: baseFile.resource_id });
    expect(mocks.copyFile).toHaveBeenCalledOnce();
    expect(mocks.officeFileToPdf).not.toHaveBeenCalled();
  });

  it("rejects malformed content-types XML", async () => {
    const zip = await JSZip.loadAsync(await minimalDocxBytes());
    const contentTypes = await zip.file("[Content_Types].xml")!.async("string");
    zip.file("[Content_Types].xml", contentTypes.replace('</Types>', ''));
    const bytes = await zip.generateAsync({ type: "nodebuffer" });
    mocks.createFileReadStream.mockImplementation(() => Readable.from([bytes]));
    const db = fakeDb({ documents: [{ data: { id: baseFile.resource_id }, error: null }] });

    await expect(processUploadFile(db as never, baseSession, {
      ...baseFile, filename: "fake.docx", file_type: "docx", expected_size_bytes: bytes.length,
    })).rejects.toThrow("invalid_docx_package");
  });

  it("rejects a .docx upload whose content type is not assigned to word/document.xml", async () => {
    const bytes = await minimalDocxBytes(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <!-- application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml -->
</Types>`,
    );
    mocks.createFileReadStream.mockImplementation(() =>
      Readable.from([bytes]),
    );

    await expect(
      processUploadFile(fakeDb() as never, baseSession, {
        ...baseFile,
        filename: "fake.docx",
        file_type: "docx",
        content_type:
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        expected_size_bytes: bytes.length,
      }),
    ).rejects.toThrow("invalid_docx_package");

    expect(mocks.copyFile).not.toHaveBeenCalled();
  });

  it.each([
    ["docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
    ["pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
  ])("stores a %s upload without a LibreOffice rendition", async (fileType, contentType) => {
    const officeBytes = await minimalDocxBytes();
    mocks.createFileReadStream.mockImplementation(() => Readable.from([officeBytes]));
    const db = fakeDb({ documents: [{ data: { id: baseFile.resource_id }, error: null }] });

    await expect(processUploadFile(db as never, baseSession, {
      ...baseFile,
      expected_size_bytes: officeBytes.length,
      filename: `contract.${fileType}`,
      file_type: fileType,
      content_type: contentType,
    })).resolves.toMatchObject({ id: baseFile.resource_id, pdf_storage_path: null });

    // EigenPal renders the file in the browser from its own bytes.
    expect(mocks.officeFileToPdf).not.toHaveBeenCalled();
    expect(mocks.uploadFileFromPath).not.toHaveBeenCalled();
    expect(db.rpc).toHaveBeenCalledWith("create_document_version", expect.objectContaining({
      p_version: expect.objectContaining({ file_type: fileType, pdf_storage_path: null }),
    }));
  });

  it("converts legacy Office files from temporary paths and streams the PDF upload", async () => {
    const officeBytes = Buffer.from("legacy word document");
    mocks.createFileReadStream.mockImplementation(() => Readable.from([officeBytes]));
    const officeFile = {
      ...baseFile,
      expected_size_bytes: officeBytes.length,
      filename: "contract.doc",
      file_type: "doc",
      content_type: "application/msword",
    };
    const document = {
      id: officeFile.resource_id,
      user_id: baseSession.user_id,
      folder_id: null,
      library_folder_id: null,
    };
    const db = fakeDb({ documents: [{ data: document, error: null }] });
    mocks.officeFileToPdf.mockImplementation(
      async (inputPath: string, outputDirectory: string) => {
        expect(inputPath).toBe(join(outputDirectory, "source.doc"));
        expect(await readFile(inputPath)).toEqual(officeBytes);
        return join(outputDirectory, "source.pdf");
      },
    );

    await processUploadFile(db as never, baseSession, officeFile);

    expect(mocks.officeFileToPdf).toHaveBeenCalledOnce();
    expect(mocks.uploadFileFromPath).toHaveBeenCalledWith(
      expect.stringMatching(/^converted-pdfs\//),
      expect.stringMatching(/source\.pdf$/),
      "application/pdf",
    );
  });

  it("keeps the upload and reports a missing LibreOffice once, as a warning grouped by file type", async () => {
    // MIKE-BACKEND-9: the worker on a host without soffice.
    const officeBytes = Buffer.from("legacy word document");
    mocks.createFileReadStream.mockImplementation(() => Readable.from([officeBytes]));
    const officeFile = {
      ...baseFile,
      expected_size_bytes: officeBytes.length,
      filename: "PRIVATE_NAME.doc",
      file_type: "doc",
      content_type: "application/msword",
    };
    const document = {
      id: officeFile.resource_id,
      user_id: baseSession.user_id,
      folder_id: null,
      library_folder_id: null,
    };
    const db = fakeDb({ documents: [{ data: document, error: null }] });
    mocks.officeFileToPdf.mockRejectedValue(
      Object.assign(new Error("LibreOffice (soffice) was not found"), {
        code: "conversion_unavailable",
      }),
    );
    vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await processUploadFile(db as never, baseSession, officeFile);

    expect(result).toMatchObject({ id: officeFile.resource_id });
    expect(mocks.uploadFileFromPath).not.toHaveBeenCalled();
    expect(mocks.reportError).toHaveBeenCalledOnce();
    const [error, context] = mocks.reportError.mock.calls[0]!;
    expect(diagnosticErrorTags(error)).toEqual({
      failure_code: "conversion_unavailable",
    });
    expect(context).toMatchObject({
      level: "warning",
      tags: { component: "upload-worker", stage: "conversion", file_type: "doc" },
      fingerprint: ["upload-conversion-failed", "doc"],
    });
    // Extension only: the filename never reaches the report.
    expect(JSON.stringify(context)).not.toContain("PRIVATE_NAME");
  });

  const skill = {
    id: "55555555-5555-4555-8555-555555555555",
    type: "assistant",
    user_id: "author",
    org_id: "org",
    visibility: "organization",
  };
  const uploadedAsset = { id: "doc", user_id: baseSession.user_id, skill_id: skill.id };
  const currentVersion = { id: "v", storage_path: "old/source.pdf", file_type: "pdf" };
  const ownDocument = { data: { id: "doc", user_id: baseSession.user_id } };

  it.each([
    { purpose: "document_create", destination: { scope: "skill", skill_id: skill.id } },
    { purpose: "document_version_create", destination: { document_id: "doc" } },
    { purpose: "document_version_replace", destination: { document_id: "doc", version_id: "v" } },
  ] as const)("stops $purpose if the uploader loses access during conversion", async ({ purpose, destination }) => {
    const role = { role: "admin" };
    const version = { ...currentVersion, file_type: "ppt" };
    const db = fakeDb({
      documents: [{ data: uploadedAsset }],
      document_versions: [{ data: version }, { data: version }, { data: version }],
      skills: Array.from({ length: 3 }, () => ({ data: skill })),
      org_members: [{ data: role }, { data: role }],
    });
    mocks.officeFileToPdf.mockImplementationOnce(async () => {
      role.role = "member";
      return "/tmp/converted.pdf";
    });
    await expect(processUploadFile(db as never, { ...baseSession, purpose, destination }, {
      ...baseFile, file_type: "ppt", filename: "slides.ppt",
    })).rejects.toThrow("upload_destination_changed");
    expect(mocks.officeFileToPdf).toHaveBeenCalledOnce();
    expect(db.rpc).not.toHaveBeenCalledWith("create_document_version", expect.anything());
    expect(db.calls.some(call => call.table === "document_versions" && call.operation === "update")).toBe(false);
  });

  it.each([
    { purpose: "document_create", destination: { scope: "skill", skill_id: skill.id } },
    { purpose: "skill_reference_create", destination: { skill_id: skill.id } },
    { purpose: "skill_reference_replace", destination: { skill_id: skill.id, reference_id: "doc" } },
    { purpose: "document_version_create", destination: { document_id: "doc" } },
    { purpose: "document_version_replace", destination: { document_id: "doc", version_id: "v" } },
  ] as const)("rechecks pending $purpose when a skill has since been published", async ({ purpose, destination }) => {
    const db = fakeDb({
      skills: [{ data: skill }, { data: skill }],
      org_members: [{ data: { role: "member" } }],
      documents: [{ data: uploadedAsset }],
      document_versions: [{ data: currentVersion }, { data: currentVersion }],
    });
    await expect(processUploadFile(db as never, { ...baseSession, purpose, destination }, baseFile))
      .rejects.toThrow("upload_destination_changed");
    expect(mocks.copyFile).not.toHaveBeenCalled();
    expect(db.calls).toEqual([]);
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it.each(["document_create", "skill_reference_create"] as const)("creates an idempotent skill asset for an authorized admin using %s", async (purpose) => {
    const asset = {
      id: baseFile.resource_id,
      skill_id: skill.id,
      filename: baseFile.filename,
    };
    const db = fakeDb({
      skills: Array.from({ length: 3 }, () => ({ data: skill })),
      org_members: Array.from({ length: 2 }, () => ({ data: { role: "admin" } })),
      documents: [{ data: asset, error: null }],
    });

    const result = await processUploadFile(
      db as never,
      {
        ...baseSession,
        purpose,
        destination: purpose === "document_create"
          ? { scope: "skill", skill_id: asset.skill_id }
          : { skill_id: asset.skill_id },
      },
      baseFile,
    );

    expect(db.calls).toContainEqual(expect.objectContaining({
      table: "documents", operation: "upsert",
      payload: expect.objectContaining({ org_id: skill.org_id, skill_id: skill.id }),
    }));
    expect(db.rpc).toHaveBeenCalledWith("create_document_version", expect.objectContaining({ p_activate: true }));
    expect(result).toMatchObject({
      id: asset.id,
      skill_id: asset.skill_id,
      filename: asset.filename,
    });
    expect(mocks.copyFile).toHaveBeenCalledOnce();
  });

  it.each(["document_version_create", "skill_reference_replace"] as const)("adds a skill asset version using %s for its current author", async (purpose) => {
    const own = { ...skill, user_id: baseSession.user_id };
    const db = fakeDb({
      skills: Array.from({ length: 3 }, () => ({ data: own })),
      org_members: Array.from({ length: 2 }, () => ({ data: { role: "member" } })),
      documents: [{ data: uploadedAsset }],
    });
    await processUploadFile(db as never, {
      ...baseSession, purpose,
      destination: purpose === "document_version_create"
        ? { document_id: "doc" }
        : { skill_id: skill.id, reference_id: "doc" },
    }, baseFile);
    expect(db.rpc).toHaveBeenCalledWith("create_document_version", expect.objectContaining({ p_document_id: "doc" }));
  });

  it("creates a new document version from the sealed object", async () => {
    const createdVersion = {
      id: baseFile.resource_id,
      version_number: 3,
      source: "user_upload",
      filename: baseFile.filename,
    };
    const db = fakeDb({
      documents: [ownDocument],
      document_versions: [
        { data: null, error: null },
        { data: { version_number: 2 }, error: null },
        { data: createdVersion, error: null },
      ],
    });

    const result = await processUploadFile(
      db as never,
      {
        ...baseSession,
        purpose: "document_version_create",
        destination: {
          document_id: "55555555-5555-4555-8555-555555555555",
        },
      },
      baseFile,
    );

    expect(result).toMatchObject(createdVersion);
    expect(mocks.copyFile).toHaveBeenCalledWith(
      baseFile.sealed_storage_path,
      expect.stringContaining("55555555-5555-4555-8555-555555555555"),
    );
    expect(db.rpc).toHaveBeenCalledWith("create_document_version", expect.objectContaining({ p_document_id: "55555555-5555-4555-8555-555555555555" }));
  });

  it("replaces a document version; its trigger owns obsolete-object cleanup", async () => {
    const versionId = "55555555-5555-4555-8555-555555555555";
    const updatedVersion = {
      id: versionId,
      version_number: 2,
      source: "user_upload",
      filename: baseFile.filename,
    };
    const db = fakeDb({
      documents: [{ data: uploadedAsset }],
      skills: [{ data: skill }, { data: skill }],
      org_members: Array.from({ length: 2 }, () => ({ data: { role: "admin" } })),
      document_versions: [
        {
          data: {
            id: versionId,
            storage_path: "old/source.docx",
            pdf_storage_path: "old/rendition.pdf",
            version_number: 2,
            source: "user_upload",
          },
          error: null,
        },
        { data: { id: versionId, file_type: "pdf" } },
        { data: updatedVersion, error: null },
      ],
    });

    const result = await processUploadFile(
      db as never,
      {
        ...baseSession,
        purpose: "document_version_replace",
        destination: {
          document_id: "66666666-6666-4666-8666-666666666666",
          version_id: versionId,
        },
      },
      { ...baseFile, filename: "replacement.pdf" },
    );

    expect(result).toEqual(updatedVersion);
    expect(mocks.deleteFile).not.toHaveBeenCalled();
  });

  it("rejects a sealed object whose size no longer matches the reservation", async () => {
    mocks.createFileReadStream.mockImplementation(() =>
      Readable.from([Buffer.from([1, 2])]),
    );

    await expect(
      processUploadFile(fakeDb() as never, baseSession, baseFile),
    ).rejects.toThrow("sealed_upload_size_mismatch");
    expect(mocks.uploadFileFromPath).not.toHaveBeenCalled();
  });

  it.each([false, undefined])("replaces DOCX bytes with generate_pdf=%s and invalidates the obsolete rendition", async (generatePdf) => {
    const officeBytes = await minimalDocxBytes();
    mocks.createFileReadStream.mockImplementation(() => Readable.from([officeBytes]));
    const db = scriptedDb([
      { data: { id: "v", storage_path: "old/source.docx", pdf_storage_path: "old/rendition.pdf", content_sha256: "a".repeat(64) } },
      ownDocument,
      { data: { id: "v", file_type: "docx" } },
      { data: { id: "v" } },
    ]);
    expect(await processUploadFile(db as never, {
      ...baseSession,
      purpose: "document_version_replace",
      destination: {
        document_id: "doc", version_id: "v", expected_content_sha256: "a".repeat(64),
        ...(generatePdf === undefined ? {} : { generate_pdf: generatePdf }),
      },
    }, {
      ...baseFile,
      filename: "edited.docx",
      file_type: "docx",
      content_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      expected_size_bytes: officeBytes.length,
    })).toEqual({ id: "v" });

    expect(mocks.copyFile).toHaveBeenCalledOnce();
    // A .docx never gets a new rendition, whatever the editor asked for.
    expect(mocks.officeFileToPdf).not.toHaveBeenCalled();
    expect(mocks.uploadFileFromPath).not.toHaveBeenCalled();
    expect(db.calls).toContainEqual(expect.objectContaining({
      table: "document_versions", operation: "update",
      payload: expect.objectContaining({
        storage_path: expect.stringMatching(/\/versions\/[^/]+\.docx$/),
        filename: "edited.docx",
        content_sha256: createHash("sha256").update(officeBytes).digest("hex"),
        pdf_storage_path: null,
        page_count: null,
      }),
    }));
  });

  it("keeps a PDF source as its own rendition when generation is disabled", async () => {
    const db = scriptedDb([
      { data: { id: "v", storage_path: "old/source.pdf" } },
      ownDocument,
      { data: currentVersion },
      { data: { id: "v" } },
    ]);
    await processUploadFile(db as never, {
      ...baseSession, purpose: "document_version_replace",
      destination: { document_id: "doc", version_id: "v", generate_pdf: false },
    }, baseFile);
    const patch = db.calls.find((call) => call.operation === "update")?.payload as Record<string, unknown>;
    expect(patch.pdf_storage_path).toBe(patch.storage_path);
    expect(mocks.officeFileToPdf).not.toHaveBeenCalled();
  });

  it("rejects a stale editor save before copying any replacement bytes", async () => {
    const db = fakeDb({ document_versions: [{ data: { id: "v", storage_path: "old/key", content_sha256: "b".repeat(64) } }] });
    await expect(processUploadFile(db as never, {
      ...baseSession, purpose: "document_version_replace",
      destination: { document_id: "doc", version_id: "v", expected_content_sha256: "a".repeat(64) },
    }, baseFile)).rejects.toThrow("document_changed");
    expect(mocks.copyFile).not.toHaveBeenCalled();
  });

  it("treats an already-committed editor save as a successful retry", async () => {
    const current = { id: "v", storage_path: "saved/key", content_sha256: createHash("sha256").update(pdfBytes).digest("hex") };
    const db = fakeDb({ document_versions: [{ data: current }] });
    expect(await processUploadFile(db as never, {
      ...baseSession, purpose: "document_version_replace",
      destination: { document_id: "doc", version_id: "v", expected_content_sha256: "a".repeat(64) },
    }, baseFile)).toMatchObject({ id: "v" });
    expect(mocks.copyFile).not.toHaveBeenCalled();
  });

  it("reports a concurrent update during conversion and records orphaned replacement objects", async () => {
    const db = fakeDb({ documents: [ownDocument], document_versions: [
      { data: { id: "v", storage_path: "old/key", content_sha256: "a".repeat(64) } },
      { data: currentVersion },
      { data: null, error: null },
    ] });
    const thrown = await processUploadFile(db as never, {
      ...baseSession, purpose: "document_version_replace",
      destination: { document_id: "doc", version_id: "v", expected_content_sha256: "a".repeat(64) },
    }, baseFile).catch((error: unknown) => error);
    expect(thrown).toMatchObject({ message: "document_changed", orphanedKeys: expect.arrayContaining([expect.stringContaining("doc")]) });
    // Named for Sentry: the kind, not the message, is what leaves the process.
    expect(diagnosticErrorTags(thrown)).toEqual({ error_kind: "upload.document_changed" });
  });

  it("hashes legacy stored bytes when the version has no recorded checksum", async () => {
    const db = fakeDb({ documents: [ownDocument], document_versions: [
      { data: { id: "v", storage_path: "old/key", content_sha256: null } },
      { data: currentVersion },
      { data: { id: "v" } },
    ] });
    const expected = createHash("sha256").update(pdfBytes).digest("hex");
    expect(await processUploadFile(db as never, {
      ...baseSession, purpose: "document_version_replace",
      destination: { document_id: "doc", version_id: "v", expected_content_sha256: expected },
    }, baseFile)).toEqual({ id: "v" });
    expect(mocks.createFileReadStream).toHaveBeenCalledWith("old/key");
  });

  // Desktop: a document is a file in the person's folder, and the version
  // that is that file is stored under a key that stands for it. An editor
  // save to that version has to go into the file.
  describe("an editor save to a document that is a file in a folder", () => {
    const KEY = "documents/user/doc/source.pdf";
    const onDisk = Buffer.from("what the file said when the editor opened it");
    const hashOf = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
    const local = { data: { local_storage_key: KEY, local_path: null, local_edit_base_sha256: null, current_version_id: "v" } };
    const fileVersion = (contentSha256 = hashOf(onDisk)) =>
      ({ data: { id: "v", storage_path: KEY, content_sha256: contentSha256, filename: "Lease.pdf" } });
    const save = (db: unknown, expected = hashOf(onDisk)) => processUploadFile(db as never, {
      ...baseSession, purpose: "document_version_replace",
      destination: { document_id: "doc", version_id: "v", expected_content_sha256: expected, generate_pdf: false },
    }, baseFile);
    /** The file holds `bytes`; everything else read is the sealed upload. */
    const fileSays = (bytes: Buffer) => mocks.createFileReadStream.mockImplementation(
      (key: string) => Readable.from([key === KEY ? bytes : pdfBytes]),
    );

    beforeEach(() => { vi.stubEnv("MIKE_LOCAL_FILES", "1"); });
    afterEach(() => { vi.unstubAllEnvs(); });

    it("replaces the file, under the key it already has", async () => {
      fileSays(onDisk);
      const db = fakeDb({
        documents: [local, local, local, ownDocument],
        document_versions: [fileVersion(), fileVersion(), { data: currentVersion }, { data: { id: "v" } }],
      });

      expect(await save(db)).toEqual({ id: "v" });

      // Through the key: the storage layer replaces the real file in one step.
      expect(mocks.copyFile.mock.calls).toEqual([[baseFile.sealed_storage_path, KEY]]);
      const patch = db.calls.find((call) => call.operation === "update")?.payload as Record<string, unknown>;
      // Pointing the version at a new object would leave the file saying the
      // old thing, with no version being the file any more.
      expect(patch).toMatchObject({ storage_path: KEY, content_sha256: hashOf(pdfBytes) });
      // The file keeps its own name.
      expect(patch).not.toHaveProperty("filename");
    });

    // The row still says what the editor loaded; the file was saved in
    // another program since the folder was last read.
    it("does not replace a file that was changed in another program, whatever the row says", async () => {
      fileSays(Buffer.from("saved in Word a moment ago"));
      const db = fakeDb({
        documents: [local, local],
        document_versions: [fileVersion(), fileVersion()],
      });

      const thrown = await save(db).catch((error: unknown) => error);

      expect(thrown).toMatchObject({ message: "document_changed", orphanedKeys: [] });
      expect(mocks.copyFile).not.toHaveBeenCalled();
      expect(db.calls.some((call) => call.operation === "update")).toBe(false);
    });

    it("only records the save when an earlier try already wrote the file", async () => {
      fileSays(pdfBytes);
      const db = fakeDb({
        documents: [local, local, ownDocument],
        document_versions: [fileVersion(), fileVersion(), { data: currentVersion }, { data: { id: "v" } }],
      });

      expect(await save(db)).toEqual({ id: "v" });

      expect(mocks.copyFile).not.toHaveBeenCalled();
      const patch = db.calls.find((call) => call.operation === "update")?.payload as Record<string, unknown>;
      expect(patch).toMatchObject({ content_sha256: hashOf(pdfBytes) });
      // A PDF is shown as it is: what shows it is the file itself.
      expect(patch).not.toHaveProperty("pdf_storage_path");
    });

    // What was made to show the old file (a .doc shown as a PDF) is not
    // what shows the new one: it is made again from the file when asked for.
    it("drops what showed the old file when only the record was missing", async () => {
      fileSays(pdfBytes);
      const db = fakeDb({
        documents: [local, local, ownDocument],
        document_versions: [fileVersion(), fileVersion(), { data: { ...currentVersion, file_type: "doc" } }, { data: { id: "v" } }],
      });

      expect(await processUploadFile(db as never, {
        ...baseSession, purpose: "document_version_replace",
        destination: { document_id: "doc", version_id: "v", expected_content_sha256: hashOf(onDisk), generate_pdf: false },
      }, { ...baseFile, file_type: "doc", filename: "contract.doc" })).toEqual({ id: "v" });

      expect(mocks.copyFile).not.toHaveBeenCalled();
      expect(db.calls.find((call) => call.operation === "update")?.payload)
        .toMatchObject({ content_sha256: hashOf(pdfBytes), pdf_storage_path: null });
    });

    it("answers a retry of a finished save without touching the file", async () => {
      fileSays(pdfBytes);
      const db = fakeDb({
        documents: [local, local],
        document_versions: [fileVersion(hashOf(pdfBytes)), fileVersion(hashOf(pdfBytes))],
      });

      expect(await save(db)).toMatchObject({ id: "v", storage_path: KEY });
      expect(mocks.copyFile).not.toHaveBeenCalled();
      expect(db.calls.some((call) => call.operation === "update")).toBe(false);
    });

    // The folder was read between the write and the record, and recorded the
    // new contents first. That is this save, not a conflict.
    it("is not a conflict when the folder's reading recorded the new contents first", async () => {
      fileSays(onDisk);
      const db = fakeDb({
        documents: [local, local, local, ownDocument],
        document_versions: [fileVersion(), fileVersion(), { data: currentVersion }, { data: null }, { data: { id: "v" } }],
      });

      expect(await save(db)).toEqual({ id: "v" });
    });

    // What a lost save lists is deleted. The key is the person's file.
    it("never lists the file for deletion when the save loses", async () => {
      fileSays(onDisk);
      const db = fakeDb({
        documents: [local, local, local, ownDocument],
        document_versions: [fileVersion(), fileVersion(), { data: currentVersion }, { data: null }, { data: null }],
      });

      const thrown = await save(db).catch((error: unknown) => error);

      expect(thrown).toMatchObject({ message: "document_changed", orphanedKeys: [] });
    });

    // The re-read is the last thing before the write: after every wait on
    // the database, which is when a save in another program can land.
    it("does not replace a file that was saved in another program while the save was being authorized", async () => {
      let reads = 0;
      mocks.createFileReadStream.mockImplementation((key: string) => {
        if (key !== KEY) return Readable.from([pdfBytes]);
        // First read: as the editor loaded it. Second, just before the write: saved elsewhere.
        return Readable.from([reads++ === 0 ? onDisk : Buffer.from("saved in Word meanwhile")]);
      });
      const db = fakeDb({
        documents: [local, local, local, ownDocument],
        document_versions: [fileVersion(), fileVersion(), { data: currentVersion }],
      });

      const thrown = await save(db).catch((error: unknown) => error);

      expect(thrown).toMatchObject({ message: "document_changed", orphanedKeys: [] });
      expect(reads).toBe(2);
      expect(mocks.copyFile).not.toHaveBeenCalled();
      expect(db.calls.some((call) => call.operation === "update")).toBe(false);
    });

    it("reads the file again only once the save has been authorized", async () => {
      const seen: Array<[string, number]> = [];
      const answers = {
        documents: [local, local, local, ownDocument],
        document_versions: [fileVersion(), fileVersion(), { data: currentVersion }, { data: { id: "v" } }],
      };
      // How many of the database's answers are still to be asked for.
      const unasked = () => answers.documents.length + answers.document_versions.length;
      const db = fakeDb(answers);
      mocks.createFileReadStream.mockImplementation((key: string) => {
        if (key === KEY) seen.push(["file read", unasked()]);
        return Readable.from([key === KEY ? onDisk : pdfBytes]);
      });
      mocks.copyFile.mockImplementation(async () => void seen.push(["file replaced", unasked()]));

      expect(await save(db)).toEqual({ id: "v" });

      expect(seen.map(([what]) => what)).toEqual(["file read", "file read", "file replaced"]);
      // The database was asked things after the first read, and nothing
      // between the second and the write. Only recording the save is left.
      expect(seen[1][1]).toBeLessThan(seen[0][1]);
      expect(seen[2][1]).toBe(seen[1][1]);
      expect(seen[2][1]).toBe(1);
    });

    // Storage wraps what the disk said: the code is on the cause, not the error.
    it("says the file is held when another program will not let it be replaced", async () => {
      fileSays(onDisk);
      mocks.copyFile.mockRejectedValue(new StorageOperationError("copy", {
        cause: Object.assign(new Error("resource busy or locked"), { code: "EBUSY" }),
      }));
      const db = fakeDb({
        documents: [local, local, local, ownDocument],
        document_versions: [fileVersion(), fileVersion(), { data: currentVersion }],
      });

      const thrown = await save(db).catch((error: unknown) => error);

      expect(diagnosticErrorTags(thrown)).toEqual({ error_kind: "upload.local_file_held" });
      expect(db.calls.some((call) => call.operation === "update")).toBe(false);
    });

    // A save to an assistant's proposal is not the file: it stays out of the
    // file until its changes are accepted.
    it("leaves the file alone when the version saved is a proposal", async () => {
      fileSays(onDisk);
      const proposal = { data: { id: "v", storage_path: "documents/user/doc/edits/p.pdf", content_sha256: hashOf(pdfBytes.subarray(0, 4)) } };
      const db = fakeDb({
        documents: [local, ownDocument],
        document_versions: [proposal, { data: currentVersion }, { data: { id: "v" } }],
      });

      await save(db, proposal.data.content_sha256);

      expect(mocks.copyFile.mock.calls[0][1]).not.toBe(KEY);
      expect((db.calls.find((call) => call.operation === "update")?.payload as { storage_path: string }).storage_path)
        .toMatch(/\/versions\//);
    });
  });

  // The upsert that makes a retry idempotent is also what brings a document
  // the user deleted mid-processing back from the dead. Only a row this
  // upload already wrote (marker set) can have been deleted.
  it("refuses to recreate a document deleted while the upload was processing", async () => {
    const db = scriptedDb([{ data: null, error: null }]);

    const thrown = await processUploadFile(
      db as never,
      baseSession,
      createdFile,
    ).catch((error: unknown) => error);
    expect(thrown).toMatchObject({ message: expect.stringMatching(/document_deleted/) });
    expect(diagnosticErrorTags(thrown)).toEqual({ error_kind: "upload.document_deleted" });

    expect(db.calls.some((call) => call.operation === "upsert")).toBe(false);
    expect(db.rpc).not.toHaveBeenCalled();
    // Nothing was written to the destination either.
    expect(mocks.copyFile).not.toHaveBeenCalled();
  });

  it("stops when the destination vanishes between the copy and the version insert", async () => {
    const db = fakeDb();
    db.rpc.mockResolvedValue({
      data: null,
      error: { code: "P0002", message: "document_not_found" },
    } as never);

    await expect(
      processUploadFile(db as never, baseSession, baseFile),
    ).rejects.toThrow(/document_deleted/);
  });

  // The other half of the same race, which the attempt counter got wrong: a
  // first attempt that failed BEFORE the row existed (storage read, org
  // lookup, the upsert itself) leaves nothing to delete. The retry must
  // create the document, not report it deleted and give up.
  it("creates the document on a retry whose first attempt never wrote the row", async () => {
    const document = {
      id: baseFile.resource_id,
      user_id: baseSession.user_id,
      folder_id: null,
      library_folder_id: null,
    };
    // No marker on the file row, and no documents row either: the lookup
    // must not even be consulted, so the only scripted `documents` result is
    // the post-upsert update.
    const db = fakeDb({ documents: [{ data: document, error: null }] });

    const result = await processUploadFile(db as never, baseSession, {
      ...baseFile,
      document_created_at: null,
    });

    expect(result).toMatchObject({ id: baseFile.resource_id });
    // The row was written, and the marker recorded so the NEXT retry checks
    // for deletion instead of recreating.
    expect(db.from).toHaveBeenCalledWith("documents");
    expect(db.from).toHaveBeenCalledWith("upload_session_files");
    expect(mocks.enqueueStorageCleanup).not.toHaveBeenCalled();
  });

  it("stamps the marker only after the documents upsert succeeded", async () => {
    const db = scriptedDb([
      // documents.upsert fails (transient database error).
      { error: { code: "57P01", message: "terminating connection" } },
    ]);

    await expect(
      processUploadFile(db as never, baseSession, baseFile),
    ).rejects.toMatchObject({ code: "57P01" });

    const stamped = db.calls.some(
      (call) =>
        call.table === "upload_session_files" &&
        call.operation === "update" &&
        "document_created_at" in ((call.payload as object) ?? {}),
    );
    expect(stamped).toBe(false);
  });

  it("names a sealed object the store cannot serve as upload.sealed_missing", async () => {
    const { StorageOperationError } = await import("../../../lib/storage.js");
    const storageError = new StorageOperationError("download", {
      cause: Object.assign(new Error("gone"), { name: "NoSuchKey" }),
    });
    mocks.createFileReadStream.mockImplementation(() =>
      Readable.from(
        (async function* () {
          throw storageError;
        })(),
      ),
    );
    const db = fakeDb();

    const thrown = await processUploadFile(db as never, baseSession, baseFile)
      .catch((error: unknown) => error);

    expect(thrown).toMatchObject({ message: "sealed_upload_not_found", kind: "upload.sealed_missing", cause: storageError });
    // The deepest kind on the chain is the one reported: the store's own
    // answer, with its code; the wrapper's kind stays on the thrown object.
    expect(diagnosticErrorTags(thrown)).toEqual({
      error_kind: "storage.download_failed",
      storage_operation: "download",
      failure_code: "NoSuchKey",
    });
  });

  it("marks a failed created document and safely queues the job for retry", async () => {
    mocks.createFileReadStream.mockImplementation(() =>
      Readable.from(
        (async function* () {
          throw new Error("sealed object unavailable");
        })(),
      ),
    );
    const db = scriptedDb([
      {
        data: {
          id: "job-1",
          session_id: baseSession.id,
          file_id: baseFile.id,
          attempts: 1,
          locked_by: "worker-1",
        },
        error: null,
      },
      { data: baseSession, error: null },
      { data: baseFile, error: null },
      { data: { id: "job-1" }, error: null },
      { error: null },
      { data: { id: "job-1" }, error: null },
      { error: null },
      { error: null },
      { data: { id: "job-1" }, error: null },
      { data: { id: "job-1" }, error: null },
      { error: null },
    ]);

    const startedAt = Date.now();
    await processUploadJob(db as never, "job-1", "worker-1");

    // The worker is told when the retry comes due (5 s after a first
    // attempt), so an idle loop claims it then instead of at its next poll.
    expect(mocks.notifyUploadJobDueAt).toHaveBeenCalledOnce();
    const retryDueAt = mocks.notifyUploadJobDueAt.mock.calls[0][0] as number;
    expect(retryDueAt).toBeGreaterThanOrEqual(startedAt + 5_000);
    expect(retryDueAt).toBeLessThanOrEqual(Date.now() + 5_000);

    // The job names its flow once and marks the stages it passes, so the
    // failure above arrives in Sentry under documents.upload.complete with
    // the path it took (claimed, then failed inside process-file).
    expect(mocks.setOperation).toHaveBeenCalledWith("documents.upload.complete");
    expect(mocks.markStage.mock.calls.map(([stage]) => stage)).toEqual([
      "claim",
      "process-file",
    ]);

    expect(db.calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          table: "documents",
          operation: "update",
          payload: expect.objectContaining({ status: "error" }),
        }),
        expect.objectContaining({
          table: "upload_processing_jobs",
          operation: "update",
          payload: expect.objectContaining({ status: "queued" }),
        }),
        expect.objectContaining({
          table: "upload_session_files",
          operation: "update",
          payload: expect.objectContaining({ status: "uploaded" }),
        }),
      ]),
    );
    expect(db.remaining).toHaveLength(0);
  });

  // The measured resurrection: the job failed on P0002, retried, and the
  // retry's upsert put the document back with status ready and its object
  // live. A vanished destination has to end the job, not restart it.
  it("does not retry a job whose destination document was deleted", async () => {
    const db = scriptedDb([
      {
        data: {
          id: "job-1",
          session_id: baseSession.id,
          file_id: baseFile.id,
          // A retry: the first attempt is what the user deleted under.
          attempts: 2,
          locked_by: "worker-1",
        },
        error: null,
      },
      { data: baseSession, error: null },
      // The first attempt wrote the row before the user deleted it.
      { data: createdFile, error: null },
      { data: { id: "job-1" }, error: null },
      { error: null },
      // The destination document lookup: gone.
      { data: null, error: null },
      { data: { id: "job-1" }, error: null },
      { error: null },
      { error: null },
      { data: { id: "job-1" }, error: null },
      { error: null },
      { data: null, error: null },
      { data: { id: "job-1" }, error: null },
    ]);

    await processUploadJob(db as never, "job-1", "worker-1");

    expect(db.calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          table: "upload_session_files",
          operation: "update",
          payload: expect.objectContaining({ error_code: "document_deleted" }),
        }),
      ]),
    );
    // No requeue: the job finishes as a partial failure instead.
    expect(
      db.calls.some(
        (call) =>
          call.table === "upload_processing_jobs" &&
          (call.payload as { status?: string } | undefined)?.status === "queued",
      ),
    ).toBe(false);
    // The bytes this upload wrote have no row pointing at them now.
    expect(mocks.enqueueStorageCleanup).toHaveBeenCalledWith(
      db,
      expect.arrayContaining([expect.stringContaining(baseFile.resource_id)]),
    );
  });

  it("names a job, session or file row that is no longer there (MIKE-BACKEND-M)", async () => {
    const job = {
      id: "job-1",
      session_id: baseSession.id,
      file_id: baseFile.id,
      attempts: 1,
      locked_by: "worker-1",
    };
    const cases: Array<{ results: QueryResult[]; kind: string; message: string }> = [
      { results: [{ data: null, error: null }], kind: "upload.job_missing", message: "upload_job_not_found" },
      {
        results: [{ data: job, error: null }, { data: null, error: null }],
        kind: "upload.session_missing",
        message: "upload_session_not_found",
      },
      {
        results: [{ data: job, error: null }, { data: baseSession, error: null }, { data: null, error: null }],
        kind: "upload.file_missing",
        message: "upload_session_file_not_found",
      },
    ];
    for (const { results, kind, message } of cases) {
      const db = scriptedDb(results);
      const thrown = await processUploadJob(db as never, "job-1", "worker-1").then(
        () => null,
        (error: unknown) => error,
      );
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toBe(message);
      expect(diagnosticErrorTags(thrown).error_kind).toBe(kind);
    }
    expect(mocks.createFileReadStream).not.toHaveBeenCalled();
  });

  it("keeps a database failure on the lookup as the failure, with its code", async () => {
    const db = scriptedDb([{ data: null, error: { code: "57014", message: "canceling statement" } }]);
    const thrown = await processUploadJob(db as never, "job-1", "worker-1").then(
      () => null,
      (error: unknown) => error,
    );
    expect(diagnosticErrorTags(thrown).failure_code).toBe("57014");
    expect(diagnosticErrorTags(thrown).error_kind).toBeUndefined();
  });

  it("stops before processing when the database lease has been lost", async () => {
    const db = scriptedDb([
      {
        data: {
          id: "job-1",
          session_id: baseSession.id,
          file_id: baseFile.id,
          attempts: 1,
          locked_by: "worker-1",
        },
        error: null,
      },
      { data: baseSession, error: null },
      { data: baseFile, error: null },
      { data: null, error: null },
    ]);

    await expect(
      processUploadJob(db as never, "job-1", "worker-1"),
    ).rejects.toThrow("upload_job_lease_lost");
    expect(mocks.createFileReadStream).not.toHaveBeenCalled();
  });

  it("reports an editor conflict as terminal instead of retrying an overwrite", async () => {
    const db = scriptedDb([
      { data: { id: "job-1", session_id: baseSession.id, file_id: baseFile.id, attempts: 1, locked_by: "worker-1" } },
      { data: { ...baseSession, purpose: "document_version_replace", destination: { document_id: "doc", version_id: "v", expected_content_sha256: "a".repeat(64) } } },
      { data: baseFile },
      { data: { id: "job-1" } },
      { error: null },
      { data: { id: "v", storage_path: "old/key", content_sha256: "b".repeat(64) } },
      { data: { id: "job-1" } },
      { error: null },
      { data: { id: "job-1" } },
      { data: [] },
      { data: { id: "job-1" } },
    ]);
    await processUploadJob(db as never, "job-1", "worker-1");
    expect(db.calls).toContainEqual(expect.objectContaining({ table: "upload_session_files", operation: "update", payload: expect.objectContaining({ error_code: "document_changed" }) }));
    expect(db.calls.some((call) => call.table === "upload_processing_jobs" && (call.payload as { status?: string })?.status === "queued")).toBe(false);
    expect(db.remaining).toHaveLength(0);
  });

  // Desktop: Word on Windows holds a document it has open. Nothing is wrong
  // with the save; trying the same job again would find the file still held.
  it("ends a save to a file another program holds without retrying it or reporting a fault", async () => {
    vi.stubEnv("MIKE_LOCAL_FILES", "1");
    const KEY = "documents/user/doc/source.pdf";
    const onDisk = Buffer.from("what the file said");
    const expected = createHash("sha256").update(onDisk).digest("hex");
    mocks.createFileReadStream.mockImplementation((key: string) => Readable.from([key === KEY ? onDisk : pdfBytes]));
    mocks.copyFile.mockRejectedValue(new StorageOperationError("copy", {
      cause: Object.assign(new Error("resource busy or locked"), { code: "EBUSY" }),
    }));
    const local = { data: { local_storage_key: KEY, local_path: null, local_edit_base_sha256: null, current_version_id: "v" } };
    const version = { data: { id: "v", storage_path: KEY, content_sha256: expected } };
    const db = scriptedDb([
      { data: { id: "job-1", session_id: baseSession.id, file_id: baseFile.id, attempts: 1, locked_by: "worker-1" } },
      { data: { ...baseSession, purpose: "document_version_replace", destination: { document_id: "doc", version_id: "v", expected_content_sha256: expected } } },
      { data: baseFile },
      { data: { id: "job-1" } },
      { error: null },
      version, local, version, local, local,
      { data: { id: "doc", user_id: baseSession.user_id } },
      { data: { id: "v", storage_path: KEY, file_type: "pdf" } },
      { data: { id: "job-1" } },
      { error: null },
      { data: { id: "job-1" } },
      { data: [] },
      { data: { id: "job-1" } },
    ]);
    try {
      await processUploadJob(db as never, "job-1", "worker-1");
    } finally {
      vi.unstubAllEnvs();
    }
    expect(db.calls).toContainEqual(expect.objectContaining({ table: "upload_session_files", operation: "update", payload: expect.objectContaining({ status: "error", error_code: "processing_failed" }) }));
    expect(db.calls.some((call) => call.table === "upload_processing_jobs" && (call.payload as { status?: string })?.status === "queued")).toBe(false);
    expect(mocks.reportError).not.toHaveBeenCalled();
    // The file is never among what a failed save cleans up.
    expect(mocks.enqueueStorageCleanup).not.toHaveBeenCalled();
    expect(mocks.deleteFile).not.toHaveBeenCalledWith(KEY);
    expect(db.remaining).toHaveLength(0);
  });

  describe("queued version authorization", () => {
    const job = { id: "job-1", session_id: baseSession.id, file_id: baseFile.id, attempts: 1, locked_by: "worker-1" };
    const session = { ...baseSession, purpose: "document_version_create", destination: { document_id: uploadedAsset.id } };
    const claimed = [{ data: job }, { data: session }, { data: baseFile }, { data: job }, { error: null }];

    it.for([
      { queue: "unavailable", alreadyCommitted: true },
      { queue: "unavailable", alreadyCommitted: false },
      { queue: "disabled", alreadyCommitted: false },
    ])("only deletes unreferenced files with cleanup queue $queue (committed: $alreadyCommitted)", async ({ queue, alreadyCommitted }, { onTestFinished }) => {
      vi.stubEnv("DB_JOBS_ENABLED", String(queue !== "disabled"));
      onTestFinished(() => { vi.unstubAllEnvs(); });
      if (queue === "unavailable") mocks.enqueueDbJob.mockRejectedValueOnce(new Error("queue offline"));
      const privateSkill = { id: skill.id, user_id: "other" };
      const db = scriptedDb([
        ...claimed,
        { data: uploadedAsset },
        { data: privateSkill }, { data: { role: "editor" } },
        { data: privateSkill }, { data: null },
        { data: job }, { error: null }, { data: job },
        { data: [baseFile] }, { data: job },
      ]);
      db.rpc.mockImplementationOnce(async () => ({
        data: alreadyCommitted ? [{ key: mocks.copyFile.mock.calls[0][1] }] : [],
        error: null,
      }));
      await processUploadJob(db as never, job.id, job.locked_by);
      const key = mocks.copyFile.mock.calls[0][1];
      expect(mocks.enqueueDbJob).toHaveBeenCalledTimes(queue === "disabled" ? 0 : 1);
      expect(db.rpc).toHaveBeenCalledWith("document_cleanup_referenced_keys", { p_keys: [key] });
      expect(mocks.deleteFile.mock.calls.some(([path]) => path === key)).toBe(!alreadyCommitted);
      expect(mocks.deleteFile).toHaveBeenCalledWith(baseFile.sealed_storage_path);
      expect(db.remaining).toHaveLength(0);
    });

    it("ends a revoked share's job and removes the sealed object without writing a version", async () => {
      const db = scriptedDb([
        ...claimed,
        { data: uploadedAsset },
        { data: { id: skill.id, user_id: "other" } },
        { data: null }, // the direct grant was removed
        { data: job }, { error: null }, { data: job },
        { data: [baseFile] }, { data: job },
      ]);
      await processUploadJob(db as never, job.id, job.locked_by);
      expect(db.calls).toContainEqual(expect.objectContaining({
        table: "upload_session_files",
        payload: expect.objectContaining({ status: "error", error_code: "upload_destination_changed" }),
      }));
      expect(db.calls).toContainEqual(expect.objectContaining({
        table: "upload_processing_jobs",
        payload: expect.objectContaining({ status: "completed", error_code: "partial_failure" }),
      }));
      expect(mocks.deleteFile).toHaveBeenCalledWith(baseFile.sealed_storage_path);
      expect(mocks.copyFile).not.toHaveBeenCalled();
      expect(mocks.reportError).not.toHaveBeenCalled();
      expect(db.remaining).toHaveLength(0);
    });

    it("retains the sealed object when a transient destination lookup failure needs a retry", async () => {
      const db = scriptedDb([
        ...claimed,
        { error: new Error("database unavailable") },
        { data: job }, { error: null }, { data: job },
        { data: job }, { error: null },
      ]);
      await processUploadJob(db as never, job.id, job.locked_by);
      expect(db.calls).toContainEqual(expect.objectContaining({
        table: "upload_processing_jobs", payload: expect.objectContaining({ status: "queued" }),
      }));
      expect(mocks.deleteFile).not.toHaveBeenCalled();
      expect(mocks.copyFile).not.toHaveBeenCalled();
      expect(db.remaining).toHaveLength(0);
    });

    it("does not reopen a completed file even if access has since changed", async () => {
      const db = scriptedDb([
        { data: job }, { data: session }, { data: { ...baseFile, status: "completed" } }, { data: job },
      ]);
      await processUploadJob(db as never, job.id, job.locked_by);
      expect(db.from).not.toHaveBeenCalledWith("documents");
      expect(mocks.createFileReadStream).not.toHaveBeenCalled();
      expect(db.remaining).toHaveLength(0);
    });
  });

  it("removes stale temporary upload directories left by an interrupted worker", async () => {
    const staleDirectory = join(processingTempRoot, "mike-upload-stale");
    await mkdir(staleDirectory);
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await utimes(staleDirectory, twoHoursAgo, twoHoursAgo);

    await cleanupUploadProcessingTempFiles();

    expect(await readdir(processingTempRoot)).toEqual([]);
  });

  it("claims for the whole pool from one loop, with the per-user cap", async () => {
    vi.useFakeTimers();
    const db = fakeDb();
    db.rpc.mockResolvedValue({ data: null, error: null });
    mocks.createServerSupabase.mockReturnValue(db);
    const claimCalls = () =>
      db.rpc.mock.calls.filter(
        ([name]) => name === "claim_upload_processing_job",
      );

    const stop = startUploadProcessingWorkers({
      concurrency: 16,
      maxRunningPerUser: 4,
    });
    try {
      await withInstantTempSweep(async () => {
        await vi.advanceTimersByTimeAsync(0);
        expect(claimCalls()).toHaveLength(1);
        expect(claimCalls()[0]).toEqual([
          "claim_upload_processing_job",
          expect.objectContaining({ target_max_running_per_user: 4 }),
        ]);
        // Sixteen slots do not mean sixteen polls: the second claim is the
        // idle loop's, a second later.
        await vi.advanceTimersByTimeAsync(999);
        expect(claimCalls()).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(claimCalls()).toHaveLength(2);
      });
    } finally {
      stop();
      vi.useRealTimers();
    }
  });

  it("claims as soon as the API signals a queued job, not at the next idle poll", async () => {
    vi.useFakeTimers();
    const db = fakeDb();
    db.rpc.mockResolvedValue({ data: null, error: null });
    mocks.createServerSupabase.mockReturnValue(db);
    const claims = () =>
      db.rpc.mock.calls.filter(
        ([name]) => name === "claim_upload_processing_job",
      ).length;

    const stop = startUploadProcessingWorkers({
      concurrency: 8,
      maxRunningPerUser: 2,
    });
    try {
      await withInstantTempSweep(async () => {
        // Long idle: the loop is at its 15 s ceiling, and has just polled.
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        const before = claims();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(claims()).toBe(before);

        notifyUploadJobQueued();
        await vi.waitFor(async () => {
          await vi.advanceTimersByTimeAsync(0);
          expect(claims()).toBe(before + 1);
        });
      });
    } finally {
      stop();
      vi.useRealTimers();
    }
  });

  it("polls an empty queue at a bounded rate however many jobs may run at once", async () => {
    vi.useFakeTimers();
    const db = fakeDb();
    db.rpc.mockResolvedValue({ data: null, error: null });
    mocks.createServerSupabase.mockReturnValue(db);

    // The production default: 8 jobs at once, and nothing queued.
    const stop = startUploadProcessingWorkers({
      concurrency: 8,
      maxRunningPerUser: 2,
    });
    try {
      await withInstantTempSweep(async () => {
        await vi.advanceTimersByTimeAsync(60 * 60_000);
        const claims = db.rpc.mock.calls.filter(
          ([name]) => name === "claim_upload_processing_job",
        ).length;
        // One claim per second per slot was 28,800 an hour (about 690,000
        // requests a day against an idle database). One loop at the 15 s idle
        // ceiling is 240, plus the few while it backs off.
        expect(claims).toBeLessThanOrEqual(300);
      });
    } finally {
      stop();
      vi.useRealTimers();
    }
  });

  it("slows a standalone worker's idle polling only while Redis signals reach it", async () => {
    vi.useFakeTimers();
    const db = fakeDb();
    db.rpc.mockResolvedValue({ data: null, error: null });
    mocks.createServerSupabase.mockReturnValue(db);
    const claims = () =>
      db.rpc.mock.calls.filter(([name]) => name === "claim_upload_processing_job").length;
    const remote = { listening: true, stop: vi.fn() };
    let onChange = () => {};
    mocks.listenForRemoteUploadJobs.mockImplementation((listener: () => void) => {
      onChange = listener;
      return remote;
    });

    const stop = startUploadProcessingWorkers({
      concurrency: 8,
      maxRunningPerUser: 2,
      hearsQueueSignal: false,
    });
    try {
      await withInstantTempSweep(async () => {
        await vi.advanceTimersByTimeAsync(60 * 60_000);
        expect(claims()).toBeLessThanOrEqual(300);

        // A signal claims at once, not at the next poll.
        let before = claims();
        onChange();
        await vi.advanceTimersByTimeAsync(0);
        expect(claims()).toBe(before + 1);

        // The connection drops: every second again, from this moment.
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        remote.listening = false;
        before = claims();
        onChange();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(claims() - before).toBeGreaterThanOrEqual(60);
      });
    } finally {
      stop();
      vi.useRealTimers();
    }
    expect(remote.stop).toHaveBeenCalledOnce();
  });

  it("keeps polling every second in a standalone worker that no signal reaches", async () => {
    vi.useFakeTimers();
    mocks.listenForRemoteUploadJobs.mockReturnValue({ listening: false, stop: vi.fn() });
    const db = fakeDb();
    db.rpc.mockResolvedValue({ data: null, error: null });
    mocks.createServerSupabase.mockReturnValue(db);

    const stop = startUploadProcessingWorkers({
      concurrency: 8,
      maxRunningPerUser: 2,
      hearsQueueSignal: false,
    });
    try {
      await withInstantTempSweep(async () => {
        await vi.advanceTimersByTimeAsync(60 * 60_000);
        const claims = db.rpc.mock.calls.filter(
          ([name]) => name === "claim_upload_processing_job",
        ).length;
        // One loop at one claim a second, not one per slot.
        expect(claims).toBeGreaterThanOrEqual(3_590);
        expect(claims).toBeLessThanOrEqual(3_610);
      });
    } finally {
      stop();
      vi.useRealTimers();
    }
  });

  it("reports a claim loop that fails every tick once, with its code, and backs off (MIKE-BACKEND-K)", async () => {
    vi.useFakeTimers();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => {});
    const missingRpc = {
      code: "PGRST202",
      message: "Could not find the function public.claim_upload_processing_job",
      details: null,
      hint: null,
    };
    let claimError: typeof missingRpc | null = missingRpc;
    const db = fakeDb();
    db.rpc.mockImplementation(async (name: string) =>
      name === "claim_upload_processing_job" && claimError
        ? { data: null, error: claimError }
        : { data: null, error: null },
    );
    mocks.createServerSupabase.mockReturnValue(db);
    const claims = () =>
      db.rpc.mock.calls.filter(([name]) => name === "claim_upload_processing_job")
        .length;
    const reports = () =>
      mocks.reportError.mock.calls.filter(
        ([, context]) =>
          (context as { tags?: { component?: string } } | undefined)?.tags
            ?.component === "upload-worker",
      );

    const stop = startUploadProcessingWorkers({
      concurrency: 2,
      maxRunningPerUser: 1,
    });
    try {
      await withInstantTempSweep(async () => {
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        // One report for the process, not one per failed claim.
        expect(reports()).toHaveLength(1);
        const [reported] = reports()[0];
        expect(reported).toBeInstanceOf(Error);
        expect(diagnosticErrorTags(reported).failure_code).toBe("PGRST202");
        // The console copy carries the same object, so the bridge dedupes it.
        const logged = consoleError.mock.calls.filter(
          ([label]) => label === "[upload-worker] iteration failed",
        );
        expect(logged).toHaveLength(1);
        expect((logged[0][1] as { error: unknown }).error).toBe(reported);
        // Backed off to the 30 s ceiling instead of polling every second.
        expect(claims()).toBeLessThan(40);
        expect(consoleWarn).toHaveBeenCalledWith(
          expect.stringMatching(/^\[upload-worker\] iteration still failing \(Error:PGRST202\)/),
        );

        claimError = null;
        await vi.advanceTimersByTimeAsync(31_000);
        expect(consoleLog).toHaveBeenCalledWith(
          expect.stringMatching(/^\[upload-worker\] iteration recovered after \d+ consecutive failure/),
        );

        // (16 s: a recovered loop may be up to its 15 s idle ceiling away
        // from the next claim.)
        // The same failure returning minutes after it was reported is a flap,
        // not news: one event per class per window, however often it recurs.
        claimError = missingRpc;
        await vi.advanceTimersByTimeAsync(16_000);
        expect(reports()).toHaveLength(1);
        expect(consoleWarn).toHaveBeenCalledWith(
          expect.stringMatching(/^\[upload-worker\] iteration failing again \(Error:PGRST202\)/),
        );

        // A different failure class is reported at once.
        claimError = null;
        await vi.advanceTimersByTimeAsync(31_000);
        claimError = { ...missingRpc, code: "40P01", message: "deadlock detected" };
        await vi.advanceTimersByTimeAsync(16_000);
        expect(reports()).toHaveLength(2);
        expect(diagnosticErrorTags(reports()[1][0]).failure_code).toBe("40P01");
      });
    } finally {
      stop();
      vi.useRealTimers();
      consoleError.mockRestore();
      consoleWarn.mockRestore();
      consoleLog.mockRestore();
    }
  });

  it("expires stale sessions, removes temporary objects, and deletes retained rows", async () => {
    const db = scriptedDb([
      { error: null },
      { error: null },
      {
        data: [
          {
            id: "job-exhausted",
            session_id: "session-exhausted",
            file_id: "file-exhausted",
          },
        ],
        error: null,
      },
      { error: null },
      { error: null },
      { data: [], error: null },
      { data: [{ id: "session-clean" }], error: null },
      {
        data: [
          {
            staging_storage_path: "staging-object",
            sealed_storage_path: "sealed-object",
          },
        ],
        error: null,
      },
      { error: null },
      { data: [{ id: "old-session" }], error: null },
      { error: null },
    ]);

    await cleanupUploadSessions(db as never);

    expect(mocks.deleteFile).toHaveBeenCalledWith("staging-object");
    expect(mocks.deleteFile).toHaveBeenCalledWith("sealed-object");
    expect(db.calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          table: "upload_processing_jobs",
          operation: "update",
          payload: expect.objectContaining({ status: "error" }),
        }),
        expect.objectContaining({
          table: "upload_sessions",
          operation: "delete",
        }),
      ]),
    );
    expect(db.remaining).toHaveLength(0);
  });

  it("reports a job that stopped renewing its lease, once per job", async () => {
    const now = Date.now();
    const abandoned = {
      id: "job-abandoned",
      attempts: 1,
      locked_at: new Date(now - 4 * 60_000).toISOString(),
    };
    const sweep = () =>
      scriptedDb([
        { error: null },
        { error: null },
        { data: [], error: null },
        { data: [abandoned], error: null },
        { data: [], error: null },
        { data: [], error: null },
      ]);

    const db = sweep();
    await cleanupUploadSessions(db as never);
    await cleanupUploadSessions(sweep() as never);

    expect(db.calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ table: "upload_processing_jobs", operation: "select" }),
      ]),
    );
    expect(mocks.reportError).toHaveBeenCalledTimes(1);
    const [error, context] = mocks.reportError.mock.calls[0] as [Error & { kind: string }, Record<string, any>];
    expect(error.kind).toBe("upload.job_abandoned");
    expect(context).toMatchObject({
      level: "warning",
      fingerprint: ["upload-job-abandoned"],
      extra: { job_id: "job-abandoned", attempts: 1 },
    });
    expect(context.extra.silent_seconds).toBeGreaterThanOrEqual(240);
  });

  // A document uploaded on its own is filed under the workspace its session
  // named; inside a project or a skill, that decides.
  describe("the organization a new document is filed under", () => {
    const ORG = "66666666-6666-4666-8666-666666666666";
    /** The row written to `documents` while one file is processed. */
    async function documentRowFor(destination: Record<string, unknown>) {
      const document = {
        id: baseFile.resource_id,
        user_id: baseSession.user_id,
        folder_id: null,
        library_folder_id: null,
      };
      const db = fakeDb({ documents: [{ data: document, error: null }] });
      const rows: Record<string, unknown>[] = [];
      const from = db.from;
      db.from = vi.fn((table: string) => {
        const query = from(table);
        if (table === "documents") {
          const upsert = query.upsert.bind(query);
          query.upsert = (...args: unknown[]) => {
            rows.push(args[0] as Record<string, unknown>);
            return (upsert as (...a: unknown[]) => typeof query)(...args);
          };
        }
        return query;
      }) as typeof db.from;
      await processUploadFile(
        db as never,
        { ...baseSession, destination } as never,
        baseFile,
      );
      expect(rows).toHaveLength(1);
      return rows[0];
    }

    it.each([
      ["a standalone upload", { scope: "standalone", org_id: ORG }],
      ["a library upload", { scope: "library", library_kind: "file", org_id: ORG }],
    ])("is the workspace named by %s", async (_label, destination) => {
      expect(await documentRowFor(destination)).toMatchObject({
        org_id: ORG,
        project_id: null,
      });
    });

    it("is none — Personal — when the upload names no organization", async () => {
      expect(await documentRowFor({ scope: "standalone" })).toMatchObject({
        org_id: null,
      });
    });
  });
});
