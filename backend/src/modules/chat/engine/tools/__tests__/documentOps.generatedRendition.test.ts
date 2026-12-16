import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ConversionJobData } from "../../../../../lib/queue/conversionQueue";

// persistGeneratedFile stores what the assistant generates: DOCX, PPTX and
// XLSX. The browser renders all three from their own bytes (EigenPal for
// DOCX and PPTX, a grid for XLSX), so none pays for LibreOffice or a queued
// conversion, whatever ASYNC_DOCUMENT_CONVERSION says.

// Each stub carries the signature of the function it replaces, so the
// assertions below can read `mock.calls[n][m]` as the real argument type
// instead of an untyped tuple.
const uploadFile =
  vi.fn<(key: string, content: ArrayBuffer, contentType: string) => Promise<void>>(
    async () => {},
  );
vi.mock("../../../../../lib/storage", () => ({
  uploadFile: (key: string, content: ArrayBuffer, contentType: string) =>
    uploadFile(key, content, contentType),
  downloadFile: vi.fn(async () => null),
  generatedDocKey: (userId: string, docId: string, filename: string) =>
    `generated/${userId}/${docId}/${filename}`,
  createDownloadUrl: async (key: string) => `https://dl.test/${key}`,
}));

const docxToPdf = vi.fn<(buffer: Buffer) => Promise<Buffer>>(async () =>
  Buffer.from("pdf-bytes"),
);
vi.mock("../../../../../lib/convert", () => ({
  docxToPdf: (buffer: Buffer) => docxToPdf(buffer),
  convertedPdfKey: (userId: string, docId: string) =>
    `converted-pdfs/${userId}/${docId}.pdf`,
}));

const enqueueConversion = vi.fn<(data: ConversionJobData) => Promise<unknown>>(
  async () => ({}),
);
vi.mock("../../../../../lib/queue/conversionQueue", () => ({
  enqueueConversion: (data: ConversionJobData) => enqueueConversion(data),
}));


vi.mock("../../../../../lib/supabase", () => ({
  createServerSupabase: vi.fn(),
}));

import { generatePpt } from "../documentOps";

type Insert = { table: string; payload: Record<string, unknown> };

// Chainable Supabase double: records inserts, returns fixed ids.
function makeDb() {
  const inserts: Insert[] = [];
  function from(table: string) {
    const b: Record<string, unknown> = {
      insert(payload: Record<string, unknown>) {
        inserts.push({ table, payload });
        return b;
      },
      update() {
        return b;
      },
      select() {
        return b;
      },
      eq() {
        return b;
      },
      single() {
        return Promise.resolve({
          data: { id: table === "documents" ? "doc-db-1" : "ver-db-1" },
          error: null,
        });
      },
      then(onF: (v: unknown) => unknown) {
        return Promise.resolve({ data: null, error: null }).then(onF);
      },
    };
    return b;
  }
  return { inserts, from, rpc: vi.fn(async (name: string, args: { p_document_id: string; p_version: Record<string, unknown>; p_activate: boolean }) => {
    expect(name).toBe("create_document_version");
    expect(args.p_activate).toBe(true);
    inserts.push({ table: "document_versions", payload: { ...args.p_version, document_id: args.p_document_id } });
    return { data: { ...args.p_version, id: "ver-db-1" }, error: null };
  }) };
}

const SLIDES = [{ title: "One", bullets: ["a"] }];

beforeEach(() => {
  uploadFile.mockClear();
  docxToPdf.mockClear();
  enqueueConversion.mockClear();
});

afterEach(() => {
  delete process.env.ASYNC_DOCUMENT_CONVERSION;
});

describe("generated document renditions", () => {
  it.each(["false", "true"])(
    "ASYNC_DOCUMENT_CONVERSION=%s: a generated PPTX is stored without a rendition",
    async (flag) => {
      process.env.ASYNC_DOCUMENT_CONVERSION = flag;
      const db = makeDb();

      const out = await generatePpt("Deck", SLIDES, "user-1", db as never);

      expect(out).not.toHaveProperty("error");
      // The document is inserted with the id its storage key names, so the
      // guarded create_document_version accepts the key for a signed-in user.
      const document = db.inserts.find((i) => i.table === "documents");
      const documentId = document?.payload.id as string;
      expect(documentId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      expect(out).toHaveProperty("document_id", documentId);
      expect(docxToPdf).not.toHaveBeenCalled();
      expect(enqueueConversion).not.toHaveBeenCalled();
      const version = db.inserts.find((i) => i.table === "document_versions");
      expect(version?.payload).toMatchObject({
        document_id: documentId,
        storage_path: `generated/user-1/${documentId.replace(/-/g, "")}/Deck.pptx`,
        file_type: "pptx",
        pdf_storage_path: null,
      });
      // Only the deck itself is written.
      expect(uploadFile).toHaveBeenCalledTimes(1);
      expect(uploadFile.mock.calls[0][2]).toBe(
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      );
    },
  );

  it("a generated DOCX is stored without a rendition", async () => {
    process.env.ASYNC_DOCUMENT_CONVERSION = "false";
    const db = makeDb();
    const { generateDocx } = await import("../documentOps.js");

    const out = await generateDocx(
      "Memo",
      [{ heading: "One", content: "Body" }],
      "user-1",
      db as never,
    );

    expect(out).not.toHaveProperty("error");
    expect(docxToPdf).not.toHaveBeenCalled();
    expect(enqueueConversion).not.toHaveBeenCalled();
    const version = db.inserts.find((i) => i.table === "document_versions");
    expect(version?.payload).toMatchObject({
      file_type: "docx",
      pdf_storage_path: null,
    });
  });

  it("never converts or enqueues for spreadsheets (xlsx is served raw)", async () => {
    process.env.ASYNC_DOCUMENT_CONVERSION = "true";
    const db = makeDb();
    const { generateExcel } = await import("../documentOps.js");

    const out = await generateExcel("Book", [], "user-1", db as never);

    expect(out).not.toHaveProperty("error");
    expect(docxToPdf).not.toHaveBeenCalled();
    expect(enqueueConversion).not.toHaveBeenCalled();
  });
});
