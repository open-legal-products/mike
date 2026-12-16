import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  downloadFile: vi.fn(),
  docxToPdf: vi.fn(),
}));

vi.mock("../storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../storage")>();
  // The rendition is an optional read; both entry points share one fake so
  // the call order the tests assert covers both.
  return { ...actual, downloadFile: mocks.downloadFile, downloadFileIfAvailable: mocks.downloadFile };
});

vi.mock("../convert", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../convert")>();
  return { ...actual, docxToPdf: mocks.docxToPdf };
});

import { loadDocumentDisplay } from "../documentDisplay";

describe("loadDocumentDisplay", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.downloadFile.mockResolvedValue(Buffer.from("source"));
    mocks.docxToPdf.mockResolvedValue(Buffer.from("converted"));
  });

  it.each(["doc", "ppt"])(
    "converts an unrendered legacy %s file to PDF",
    async (fileType) => {
      const result = await loadDocumentDisplay({
        filename: `Asset.${fileType}`,
        fileType,
        storagePath: `asset.${fileType}`,
      });

      expect(mocks.downloadFile).toHaveBeenCalledWith(`asset.${fileType}`);
      expect(mocks.docxToPdf).toHaveBeenCalledOnce();
      expect(result).toEqual({
        bytes: Buffer.from("converted"),
        contentType: "application/pdf",
        filename: "Asset.pdf",
      });
    },
  );

  it.each([
    ["docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
    ["pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
  ])(
    "serves a %s file's own bytes for the browser editor, never converting it",
    async (fileType, contentType) => {
      const result = await loadDocumentDisplay({
        filename: `Asset.${fileType}`,
        fileType,
        storagePath: `asset.${fileType}`,
        // An upload from before EigenPal rendered this format may still
        // carry a rendition; it is not what the viewer reads.
        pdfStoragePath: "asset.pdf",
      });

      expect(mocks.downloadFile).toHaveBeenCalledExactlyOnceWith(`asset.${fileType}`);
      expect(mocks.docxToPdf).not.toHaveBeenCalled();
      expect(result).toEqual({
        bytes: Buffer.from("source"),
        contentType,
        filename: `Asset.${fileType}`,
      });
    },
  );

  it("uses a persisted PDF rendition without converting again", async () => {
    const result = await loadDocumentDisplay({
      filename: "Asset.ppt",
      fileType: "ppt",
      storagePath: "asset.ppt",
      pdfStoragePath: "asset.pdf",
    });

    expect(mocks.downloadFile).toHaveBeenCalledWith("asset.pdf");
    expect(mocks.docxToPdf).not.toHaveBeenCalled();
    expect(result?.contentType).toBe("application/pdf");
  });

  it("falls back to converting the source when a persisted rendition is missing", async () => {
    mocks.downloadFile
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(Buffer.from("source"));

    const result = await loadDocumentDisplay({
      filename: "Asset.doc",
      fileType: "doc",
      storagePath: "asset.doc",
      pdfStoragePath: "missing.pdf",
    });

    expect(mocks.downloadFile).toHaveBeenNthCalledWith(1, "missing.pdf");
    expect(mocks.downloadFile).toHaveBeenNthCalledWith(2, "asset.doc");
    expect(mocks.docxToPdf).toHaveBeenCalledOnce();
    expect(result?.bytes).toEqual(Buffer.from("converted"));
  });

  it("serves spreadsheets unchanged", async () => {
    const result = await loadDocumentDisplay({
      filename: "Asset.xlsx",
      fileType: "xlsx",
      storagePath: "asset.xlsx",
    });

    expect(mocks.docxToPdf).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      bytes: Buffer.from("source"),
      contentType:
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      filename: "Asset.xlsx",
    });
  });
});
