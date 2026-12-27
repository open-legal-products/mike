import type { PanelDocumentType } from "@/app/components/shared/types";

/**
 * The viewer a document-like file opens in. DOCX and PPTX are rendered in the
 * browser by EigenPal from their own bytes; spreadsheets as a grid; PDFs, the
 * legacy binary Office formats (.doc/.ppt, which reach the browser as a PDF
 * rendition) and anything unrecognised by PdfView.
 */
export type DocumentViewType = "pdf" | "docx" | "spreadsheet" | "presentation";

type LegacyDocViewType = Extract<DocumentViewType, "pdf" | "docx">;

export interface ResolveDocumentViewTypeOptions {
  filename?: string | null;
  fileType?: string | null;
  /** Legacy .doc files require a PDF rendition because DocxView cannot parse them. */
  legacyDocViewType?: LegacyDocViewType;
}

type DocumentTypeToken =
  "pdf" | "doc" | "docx" | "spreadsheet" | "ppt" | "pptx" | "other";

function documentTypeToken(
  value: string | null | undefined,
): DocumentTypeToken {
  const normalized = (value ?? "").trim().toLowerCase();
  if (!normalized) return "other";

  if (normalized.includes("spreadsheet") || normalized.includes("ms-excel")) {
    return "spreadsheet";
  }
  if (normalized.includes("wordprocessing") || normalized.includes("msword")) {
    return normalized.includes("openxml") ? "docx" : "doc";
  }
  if (normalized.includes("presentationml")) return "pptx";
  if (normalized.includes("ms-powerpoint")) return "ppt";
  if (normalized === "application/pdf") return "pdf";

  const withoutQuery = normalized.split(/[?#]/, 1)[0];
  const token = withoutQuery.includes(".")
    ? (withoutQuery.split(".").pop() ?? "")
    : withoutQuery;

  if (token === "xlsx" || token === "xlsm" || token === "xls") {
    return "spreadsheet";
  }
  if (token === "docx" || token === "word") return "docx";
  if (token === "doc") return "doc";
  if (token === "pptx") return "pptx";
  if (token === "ppt") return "ppt";
  if (token === "pdf") return "pdf";
  return "other";
}

/** The file type's token when it names one of `kinds`, else the filename's. */
function firstOf<K extends DocumentTypeToken>(
  kinds: readonly K[],
  fileTypeToken: DocumentTypeToken,
  filenameToken: DocumentTypeToken,
): K | null {
  if ((kinds as readonly DocumentTypeToken[]).includes(fileTypeToken)) {
    return fileTypeToken as K;
  }
  if ((kinds as readonly DocumentTypeToken[]).includes(filenameToken)) {
    return filenameToken as K;
  }
  return null;
}

/**
 * Resolve the shared viewer used for a document-like asset. A presentation
 * is recognised by its filename as well as its type, because the wire's
 * document type (`SourceDocumentType`) has no presentation kind and calls a
 * .pptx "pdf". Unsupported formats and legacy .ppt fall back to PdfView: the
 * backend supplies a PDF rendition for the legacy formats.
 */
export function resolveDocumentViewType({
  filename,
  fileType,
  legacyDocViewType = "pdf",
}: ResolveDocumentViewTypeOptions): DocumentViewType {
  const fileTypeToken = documentTypeToken(fileType);
  const filenameToken = documentTypeToken(filename);

  if (fileTypeToken === "spreadsheet" || filenameToken === "spreadsheet") {
    return "spreadsheet";
  }

  const wordToken = firstOf(["doc", "docx"], fileTypeToken, filenameToken);
  if (wordToken) return wordToken === "doc" ? legacyDocViewType : "docx";

  const presentationToken = firstOf(
    ["ppt", "pptx"],
    fileTypeToken,
    filenameToken,
  );
  if (presentationToken === "pptx") return "presentation";

  return "pdf";
}

/**
 * The wire document type for a file, for a `PanelDocument` built on the
 * client. Presentations travel as "pdf", as the backend sends them, and are
 * told apart again by their title when the panel resolves its viewer.
 */
export function resolvePanelDocumentType(
  options: ResolveDocumentViewTypeOptions,
): Extract<PanelDocumentType, "docx" | "pdf" | "spreadsheet"> {
  const viewType = resolveDocumentViewType(options);
  return viewType === "presentation" ? "pdf" : viewType;
}
