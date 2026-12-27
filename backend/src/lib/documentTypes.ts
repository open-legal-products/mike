export const ALLOWED_DOCUMENT_TYPES = new Set([
  "pdf",
  "docx",
  "doc",
  "xlsx",
  "xlsm",
  "xls",
  "pptx",
  "ppt",
]);

export const ALLOWED_DOCUMENT_TYPES_LABEL =
  "pdf, docx, doc, xlsx, xlsm, xls, pptx, ppt";

// The lowercased extension of a filename, or "" when it has none. Three call
// sites spelled this out with the same semantics; the other extension readers
// in the tree differ deliberately (they keep the dot, or fall back to the whole
// name when there is none) and are left alone.
export function documentSuffix(filename: string): string {
  return filename.includes(".") ? filename.split(".").pop()!.toLowerCase() : "";
}

const WORD_TYPES = new Set(["docx", "doc"]);
const SPREADSHEET_TYPES = new Set(["xlsx", "xlsm", "xls"]);
const PRESENTATION_TYPES = new Set(["pptx", "ppt"]);

export function isWordDocumentType(fileType: string | null | undefined) {
  return WORD_TYPES.has((fileType ?? "").toLowerCase());
}

export function isSpreadsheetDocumentType(fileType: string | null | undefined) {
  return SPREADSHEET_TYPES.has((fileType ?? "").toLowerCase());
}

export function isPresentationDocumentType(fileType: string | null | undefined) {
  return PRESENTATION_TYPES.has((fileType ?? "").toLowerCase());
}

/**
 * The legacy binary Office formats (.doc, .ppt). Nothing in-process reads
 * them: the browser editors (EigenPal) parse OOXML only, and every text
 * extractor here does too. They are the only types still passed through
 * LibreOffice, for a PDF rendition and for their text.
 */
export function isLegacyOfficeDocumentType(fileType: string | null | undefined) {
  const normalized = (fileType ?? "").toLowerCase();
  return normalized === "doc" || normalized === "ppt";
}

/**
 * Whether a stored version gets a LibreOffice PDF rendition (at upload, copy
 * and generation) and whether the display endpoint serves PDF for it. Only
 * the legacy formats do: .docx and .pptx are rendered in the browser by
 * EigenPal from their own bytes, and spreadsheets as a grid (Fortune-sheet),
 * so neither pays for a conversion.
 */
export function shouldConvertToPdf(fileType: string | null | undefined) {
  return isLegacyOfficeDocumentType(fileType);
}

/**
 * The types whose text can only be read by round-tripping the file through
 * LibreOffice. Every other allowed type has an in-process reader — docx via
 * the tracked-changes extractor (mammoth as fallback), pptx via officeText,
 * spreadsheets via SheetJS, pdf via pdfjs — so .doc and .ppt are the only
 * ones read_document pays a subprocess conversion for, and therefore the only
 * ones worth precomputing and caching.
 */
export function requiresLibreOfficeTextExtraction(
  fileType: string | null | undefined,
) {
  return isLegacyOfficeDocumentType(fileType);
}

export function contentTypeForDocumentType(fileType: string | null | undefined) {
  switch ((fileType ?? "").toLowerCase()) {
    case "pdf":
      return "application/pdf";
    case "docx":
      return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    case "doc":
      return "application/msword";
    case "xlsx":
      return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    case "xlsm":
      return "application/vnd.ms-excel.sheet.macroEnabled.12";
    case "xls":
      return "application/vnd.ms-excel";
    case "pptx":
      return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
    case "ppt":
      return "application/vnd.ms-powerpoint";
    default:
      return "application/octet-stream";
  }
}
