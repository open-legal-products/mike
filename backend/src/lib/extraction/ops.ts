// The parsers the isolated extraction process may run, by name. Everything here
// does CPU-bound work on the whole file, so it runs outside the calling process (see
// isolated.ts). Keep imports parser-only: this module is all the parser process loads.

import { validateDocxPackage } from "../docxpackagevalidation";
import { extractDocxBodyText } from "../docxTrackedChanges";
import { extractPresentationText } from "../officeText";
import { extractLegacyOfficeText, extractPdfText, extractPdfTextForModel } from "../pdfText";
import { spreadsheetToLLMText } from "../spreadsheet";
import { extractDocumentMarkdown } from "./documentMarkdown";
import { extractDocumentText } from "./documentText";
import { assertZipExpansionWithin } from "./zipExpansion";

async function mammothRawText(bytes: ArrayBuffer): Promise<string> {
  const mammoth = await import("mammoth");
  return (await mammoth.extractRawText({ buffer: Buffer.from(bytes) })).value;
}

export const EXTRACTION_OPS = {
  validateDocxPackage: async (bytes: ArrayBuffer) => ({ text: "", valid: await validateDocxPackage(bytes) }),
  /** Search index text (document.extract_text). */
  documentText: (bytes: ArrayBuffer, fileType: string) =>
    extractDocumentText(bytes, fileType),
  /** Tabular review source markdown. */
  documentMarkdown: (bytes: ArrayBuffer, fileType: string) =>
    extractDocumentMarkdown(bytes, fileType),
  /** read_document views, one per file type. */
  pdfForModel: (bytes: ArrayBuffer) => extractPdfTextForModel(bytes),
  // The same accepted view the edit_document matcher anchors against, with
  // mammoth as the fallback when it comes back empty.
  docxText: async (bytes: ArrayBuffer) =>
    (await extractDocxBodyText(Buffer.from(bytes))) || mammothRawText(bytes),
  spreadsheet: async (bytes: ArrayBuffer) =>
    spreadsheetToLLMText(Buffer.from(bytes)),
  presentation: (bytes: ArrayBuffer) =>
    extractPresentationText(Buffer.from(bytes)),
  legacyOfficeText: (bytes: ArrayBuffer) => extractLegacyOfficeText(bytes),
  // legacyOfficeText's second half, for a PDF the backend converted itself
  // (isolated.ts: LibreOffice in its jail is started by the backend).
  pdfText: (bytes: ArrayBuffer) => extractPdfText(bytes),
  rawText: (bytes: ArrayBuffer) => mammothRawText(bytes),
  /** google_drive_read_file views (lib/integrations/googleDriveExtract.ts). */
  drivePdfText: (bytes: ArrayBuffer) => extractPdfText(bytes),
  driveDocxText: async (bytes: ArrayBuffer, _fileType: string, maxExpandedBytes?: number) => {
    await assertZipExpansionWithin(Buffer.from(bytes), maxExpandedBytes ?? NaN);
    return mammothRawText(bytes);
  },
};

export type ExtractionOps = typeof EXTRACTION_OPS;
export type ExtractionOp = keyof ExtractionOps;
