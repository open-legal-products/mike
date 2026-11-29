import { type DocIndex, type DocStore, resolveDoc, resolveDocLabel } from "./types";
import {
  isExternalSourceDocumentId,
  sourceProviderFor,
  stampSourceDocument,
} from "../../source-documents/sourceDocuments.service";
import { quoteOccursVerbatim } from "./tools/externalSources";
import {
  normalizeCaseDocument,
  sourceDocumentType,
  type SourceDocument,
  type SourceDocumentQuote,
} from "../../../lib/sourceDocuments";

// ---------------------------------------------------------------------------
// Internal citation parse types
// ---------------------------------------------------------------------------

// A citation backs one marker with one quote.
type ParsedDocumentCitation = {
  kind: "document";
  ref: number;
  doc_id: string;
  page: number | string;
  quote: string;
  // Spreadsheet sources are located by cell instead of page: `sheet` is the
  // worksheet name and `cell` is an A1 address or range (e.g. "B7" or "B7:C9").
  sheet?: string;
  cell?: string;
};

type ParsedCaseCitation = {
  kind: "case";
  ref: number;
  cluster_id: number;
  opinion_id: number | null;
  quote: string;
};

export type ParsedCitation = ParsedDocumentCitation | ParsedCaseCitation;

/** One citation entry as the model wrote it, or null when it is unusable. */
export function normalizeCitation(raw: unknown): ParsedCitation | null {
  if (!raw || typeof raw !== "object") return null;
  const c = raw as Record<string, unknown>;
  const markerRef =
    typeof c.marker === "string"
      ? Number(c.marker.match(/^\[(\d+)\]$/)?.[1])
      : NaN;
  const ref =
    typeof c.ref === "number"
      ? c.ref
      : Number.isFinite(markerRef)
        ? markerRef
        : null;
  if (typeof ref !== "number" || !Number.isSafeInteger(ref) || ref < 1) return null;
  // An entry listing quotes would lose all but one of them.
  if (c.quotes !== undefined) return null;
  const quote = typeof c.quote === "string" ? c.quote : c.text;
  if (typeof quote !== "string" || !quote.trim()) return null;

  const rawClusterId =
    typeof c.cluster_id === "number"
      ? c.cluster_id
      : typeof c.clusterId === "number"
        ? c.clusterId
        : typeof c.cluster_id === "string"
          ? Number.parseInt(c.cluster_id, 10)
          : typeof c.clusterId === "string"
            ? Number.parseInt(c.clusterId, 10)
            : NaN;
  if (Number.isFinite(rawClusterId) && rawClusterId > 0) {
    return {
      kind: "case",
      ref,
      cluster_id: Math.floor(rawClusterId),
      opinion_id:
        typeof c.opinion_id === "number" && Number.isFinite(c.opinion_id)
          ? Math.floor(c.opinion_id)
          : null,
      quote,
    };
  }

  if (typeof c.doc_id !== "string") return null;
  return {
    kind: "document",
    ref,
    doc_id: c.doc_id,
    page: normalizeCitationPage(c.page),
    quote,
    ...normalizeCellLocator(c),
  };
}

/** Pull an optional spreadsheet `{sheet, cell}` locator off a raw object. */
function normalizeCellLocator(
  c: Record<string, unknown>,
): { sheet?: string; cell?: string } {
  const out: { sheet?: string; cell?: string } = {};
  if (typeof c.sheet === "string" && c.sheet.trim()) out.sheet = c.sheet.trim();
  if (typeof c.cell === "string" && c.cell.trim()) out.cell = c.cell.trim();
  return out;
}

function normalizeCitationPage(value: unknown): number | string {
  if (typeof value === "number") {
    return value;
  } else if (typeof value === "string" && /^\d+\s*-\s*\d+$/.test(value)) {
    return value;
  } else {
    const n = parseInt(String(value ?? ""), 10);
    if (!Number.isFinite(n)) return 1;
    return n;
  }
}

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

export const MAX_CITATIONS = 50;
export const MAX_CITATION_PAYLOAD_BYTES = 5_000_000;

export function limitCitationPayload(citations: unknown[]): unknown[] {
  const limited: unknown[] = [];
  let totalBytes = 2; // JSON array brackets.
  for (const citation of citations) {
    if (citation == null) continue;
    let serialized: string | undefined;
    try {
      serialized = JSON.stringify(citation);
    } catch {
      continue;
    }
    if (serialized === undefined) continue;
    const bytes = Buffer.byteLength(serialized, "utf8") + (limited.length ? 1 : 0);
    if (totalBytes + bytes > MAX_CITATION_PAYLOAD_BYTES) continue;
    limited.push(citation);
    totalBytes += bytes;
  }
  return limited;
}


type CasesByClusterId = Map<number, {
  caseName: string | null;
  citations: string[];
  url: string | null;
  pdfUrl: string | null;
  dateFiled: string | null;
}>;

/**
 * A citation of a source read from a provider during this request. The
 * source is not an upload: there is no page or version. A provider that
 * verifies quotes exactly accepts a quote only when it occurs verbatim in
 * the canonical text, so a changed legal quotation can never be surfaced as
 * verified; such a citation is returned null when its quote fails. A
 * provider that verifies tolerantly leaves the quote to the end-of-turn
 * verification, like an upload's; until that runs it is marked unverified,
 * so a turn that ends before verification (a stopped stream) never stores
 * it as verified. A source no provider owns cannot occur in production
 * (every registered source comes from a provider) and is treated as exact,
 * the safe default.
 */
function createExternalSourceCitation(
  citation: ParsedDocumentCitation,
  label: string,
  document: SourceDocument,
  text: string,
) {
  const exact = sourceProviderFor(document.document_id)?.quoteVerification !== "fuzzy";
  if (exact && !quoteOccursVerbatim(text, citation.quote)) {
    return null;
  }
  const subdocumentId = document.subdocuments?.[0]?.document_id;
  const quote: SourceDocumentQuote = {
    quote: citation.quote,
    verification: { verified: exact },
    target: subdocumentId ? { subdocument_id: subdocumentId } : {},
  };
  return {
    type: "citation_data",
    kind: "document",
    ref: citation.ref,
    document: { ...document, quote },
    doc_id: label,
    document_id: document.document_id,
    version_id: null,
    version_number: null,
    filename: document.title,
    verified: exact,
    page: citation.page,
    quote: citation.quote,
  };
}

/**
 * Builds the citation annotation for one parsed citation, or null when the
 * citation names a request-scoped external source of an exact provider whose
 * quote does not occur verbatim in it, or a provider id that was never read in
 * this request (callers drop those).
 */
export function createCitation(
  citation: ParsedCitation,
  docIndex: DocIndex,
  casesByClusterId?: CasesByClusterId,
  docStore?: DocStore,
) {
  if (citation.kind === "case") {
    const caseRecord = casesByClusterId?.get(citation.cluster_id);
    // Stamped like every registry document, so the client learns the
    // origin from the wire rather than from the document type.
    const document = stampSourceDocument(
      normalizeCaseDocument({
        clusterId: citation.cluster_id,
        caseName: caseRecord?.caseName,
        citations: caseRecord?.citations,
        url: caseRecord?.url,
        pdfUrl: caseRecord?.pdfUrl,
        dateFiled: caseRecord?.dateFiled,
        quote: citation.quote,
        opinionId: citation.opinion_id,
      }),
    );
    return {
      type: "citation_data",
      kind: "case",
      ref: citation.ref,
      document,
      cluster_id: citation.cluster_id,
      case_name: caseRecord?.caseName ?? null,
      citation: caseRecord?.citations[0] ?? null,
      url: caseRecord?.url ?? null,
      pdfUrl: caseRecord?.pdfUrl ?? null,
      dateFiled: caseRecord?.dateFiled ?? null,
      opinion_id: citation.opinion_id,
      quote: citation.quote,
    };
  }

  // An external source may be cited by its handle, its title or the
  // provider's document id, and must resolve through the request-scoped
  // store rather than fall through to the tolerant uploaded-document path.
  const sourceLabel = docStore
    ? resolveDocLabel(citation.doc_id, docStore, docIndex)
    : null;
  const sourceEntry = sourceLabel ? docStore?.get(sourceLabel) : undefined;
  // A title shared by two sources cannot identify which one owns the quote.
  if (docStore && !docStore.has(citation.doc_id) && citation.doc_id === sourceEntry?.filename) {
    let matches = 0;
    for (const entry of docStore.values()) {
      if (entry.filename === citation.doc_id && ++matches > 1) return null;
    }
  }
  if (sourceLabel && sourceEntry?.external_source) {
    return createExternalSourceCitation(
      citation,
      sourceLabel,
      sourceEntry.external_source,
      sourceEntry.inline_text ?? "",
    );
  }

  const label = sourceLabel ?? citation.doc_id;
  const docInfo = resolveDoc(label, docIndex);
  // A provider's document id cited without that source having been read in
  // this request has no text to verify against: it never becomes a citation.
  if (
    isExternalSourceDocumentId(citation.doc_id) ||
    (docInfo && isExternalSourceDocumentId(docInfo.document_id))
  ) {
    return null;
  }
  const requestScopedDocument = docStore?.get(label);
  const documentId = docInfo?.document_id ?? label;
  const filename =
    docInfo?.filename ?? requestScopedDocument?.filename ?? citation.doc_id;
  const quote: SourceDocumentQuote = {
    quote: citation.quote,
    target: {
      page: citation.page,
      ...(citation.sheet ? { sheet: citation.sheet } : {}),
      ...(citation.cell ? { cell: citation.cell } : {}),
    },
  };
  return {
    type: "citation_data",
    kind: "document",
    ref: citation.ref,
    document: {
      document_id: documentId,
      title: filename,
      type: sourceDocumentType(filename),
      metadata: [],
      quote,
      version_id: docInfo?.version_id ?? null,
      version_number: docInfo?.version_number ?? null,
    },
    doc_id: label,
    document_id: docInfo?.document_id,
    version_id: docInfo?.version_id ?? null,
    version_number: docInfo?.version_number ?? null,
    filename,
    page: citation.page,
    quote: citation.quote,
    sheet: citation.sheet,
    cell: citation.cell,
  };
}
