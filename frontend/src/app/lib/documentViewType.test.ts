import { describe, expect, it } from "vitest";

import {
  resolveDocumentViewType,
  resolvePanelDocumentType,
} from "./documentViewType";

describe("resolveDocumentViewType", () => {
  it.each([
    ["contract.docx", null, "docx"],
    ["contract.doc", null, "pdf"],
    ["model.xlsx", null, "spreadsheet"],
    ["model.xlsm", null, "spreadsheet"],
    ["model.xls", null, "spreadsheet"],
    ["filing.pdf", null, "pdf"],
    ["deck.pptx", null, "presentation"],
    ["deck.ppt", null, "pdf"],
    ["unknown.bin", null, "pdf"],
    [null, "spreadsheet", "spreadsheet"],
    [null, "application/vnd.ms-excel", "spreadsheet"],
    [null, "application/msword", "pdf"],
    [
      null,
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "docx",
    ],
    [
      null,
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      "presentation",
    ],
    [null, "application/vnd.ms-powerpoint", "pdf"],
    [null, "pptx", "presentation"],
    [null, "ppt", "pdf"],
    // The wire calls a presentation "pdf"; its title says what it is.
    ["deck.pptx", "pdf", "presentation"],
    ["deck.ppt", "pdf", "pdf"],
    ["deck.pptx", "ppt", "pdf"],
    [null, "application/pdf", "pdf"],
  ] as const)(
    "resolves filename %s and file type %s to %s",
    (filename, fileType, expected) => {
      expect(resolveDocumentViewType({ filename, fileType })).toBe(expected);
    },
  );

  it("allows a caller to override the legacy Word viewer", () => {
    expect(
      resolveDocumentViewType({
        filename: "contract.doc",
        legacyDocViewType: "docx",
      }),
    ).toBe("docx");
  });

  it("always opens Word documents in the DOCX editor", () => {
    // A stored PDF rendition (from before EigenPal) no longer decides.
    expect(
      resolveDocumentViewType({ filename: "contract.docx", fileType: "docx" }),
    ).toBe("docx");
  });
});

describe("resolvePanelDocumentType", () => {
  it.each([
    ["deck.pptx", "pptx", "pdf"],
    ["contract.docx", "docx", "docx"],
    ["model.xlsx", "xlsx", "spreadsheet"],
    ["filing.pdf", "pdf", "pdf"],
  ] as const)(
    "gives %s (%s) the wire type %s",
    (filename, fileType, expected) => {
      expect(resolvePanelDocumentType({ filename, fileType })).toBe(expected);
    },
  );

  it("round-trips a presentation through its title", () => {
    const type = resolvePanelDocumentType({
      filename: "deck.pptx",
      fileType: "pptx",
    });
    expect(resolveDocumentViewType({ filename: "deck.pptx", fileType: type }))
      .toBe("presentation");
  });
});
