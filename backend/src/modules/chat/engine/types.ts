import type { SourceDocument } from "@mike/contracts";

// Re-exported so the chat modules that already import it from here keep
// working; the definition lives in lib/log.ts.
export { devLog } from "../../../lib/log";

// ---------------------------------------------------------------------------
// Core types
// ---------------------------------------------------------------------------

export type DocStore = Map<
  string,
  {
    storage_path: string;
    file_type: string;
    filename: string;
    /** Identifies source material that must be copied before it is edited. */
    source_kind?: "document" | "library_template" | "skill_asset";
    /**
     * Request-scoped plain text that is already available in memory. Inline
     * documents still flow through read_document so their body only reaches
     * the model when it chooses to read them.
     */
    inline_text?: string;
    /** Search handles pin the source revision and reauthorize every subsequent read. */
    search_source?: { revision: string; userId: string; userEmail?: string | null };
    /**
     * A provider-backed source read during this request (see
     * tools/externalSources.ts): the panel document without its body, which
     * `inline_text` holds. Quotes cited from it must occur in that text
     * verbatim; it has no stored version, permissions or file.
     */
    external_source?: SourceDocument;
  }
>;

export type SkillStore = Map<
  string,
  {
    title: string;
    skill_md: string;
    /** Only private skills belonging to this user can use their opt-out. */
    privateToUser?: boolean;
    listed?: boolean;
    assets?: {
      asset_id: string;
      filename: string;
      file_type: string;
      storage_path: string;
    }[];
  }
> & {
  /** Recheck selected skills even when another tool is called first. */
  selectedSkillId?: string;
  /** Shared across every batch and delegated call in one answer. */
  sharedSkillUsed?: boolean;
};

export type DocIndex = Record<
  string,
  {
    document_id: string;
    filename: string;
    version_id?: string | null;
    version_number?: number | null;
  }
>;

export type TabularCellStore = {
  columns: { index: number; name: string }[];
  documents: { id: string; filename: string }[];
  loadCells?: (rowIds: string[], columns: number[]) => Promise<void>;
  /** key: `${colIndex}:${docId}` */
  cells: Map<
    string,
    { summary: string; flag?: string; reasoning?: string } | null
  >;
};

export type ToolCall = {
  id: string;
  function: { name: string; arguments: string };
};

export type ChatMessage = {
  role: string;
  content: string | null;
  files?: {
    filename: string;
    document_id?: string;
    version_id?: string;
    version_number?: number;
  }[];
  skill?: { id: string; title: string };
  /** The playbook the user picked to run, shown as a pill. */
  playbook?: { id: string; title: string };
  /**
   * Stored reasoning for an assistant turn, attached server-side by
   * attachPriorReasoning. Never accepted from the request body.
   */
  reasoning?: string;
};

/**
 * Per-quote verification result. `start_char`/`end_char` index into the
 * EXTRACTED source text (not the raw file bytes) and are only present for
 * single-segment quotes that matched.
 */
export type { QuoteVerification } from "@mike/contracts";

// ---------------------------------------------------------------------------
// Doc resolution helpers (used by citations + documentOps)
// ---------------------------------------------------------------------------

export function resolveDoc(rawId: string, docIndex: DocIndex) {
  return docIndex[rawId];
}

/**
 * Resolve whatever identifier the model passed (`doc-N` slug, filename, or
 * document UUID) back to a chat-local doc label.
 */
export function resolveDocLabel(
  rawId: string,
  docStore: DocStore,
  docIndex?: DocIndex,
): string | null {
  return createDocLabelResolver(docStore, docIndex)(rawId);
}

/**
 * resolveDocLabel for a batch of ids. The filename and document-id indexes
 * are built once, on the first id that is not already a label, so resolving
 * k ids against N documents is O(N + k) instead of O(N·k). Use it only while
 * the store is not being mutated (one tool call's id list, end-of-turn
 * citation checks): it snapshots the store when it first needs an index.
 * First match in insertion order wins, as in a linear scan.
 */
export function createDocLabelResolver(
  docStore: DocStore,
  docIndex?: DocIndex,
): (rawId: string) => string | null {
  let byFilename: Map<string, string> | null = null;
  let byDocumentId: Map<string, string> | null = null;
  return (rawId) => {
    if (docStore.has(rawId)) return rawId;
    if (!byFilename) {
      byFilename = new Map();
      for (const [label, info] of docStore) {
        if (!byFilename.has(info.filename)) byFilename.set(info.filename, label);
      }
      byDocumentId = new Map();
      for (const [label, info] of Object.entries(docIndex ?? {})) {
        if (!byDocumentId.has(info.document_id)) byDocumentId.set(info.document_id, label);
      }
    }
    return byFilename.get(rawId) ?? byDocumentId!.get(rawId) ?? null;
  };
}

// ---------------------------------------------------------------------------
// Event / annotation types (shared between toolDispatcher and streaming)
// ---------------------------------------------------------------------------

export type { AskInputOption } from "@mike/contracts";

export const MAX_ASK_INPUT_TEXT_LENGTH = 5_000;
export const MAX_ASK_INPUT_CHOICE_LENGTH = 1_000;
/** What the user sees for a failed tool call; the raw error stays server-side. */
export const TOOL_ERROR_MESSAGE = "This tool could not complete its request.";

export type { AskInputItem } from "@mike/contracts";

export type { AskInputsEvent } from "@mike/contracts";

export type { AskInputResponseItem } from "@mike/contracts";

export type { AskInputsResponseRequest } from "@mike/contracts";

export type { EditAnnotation } from "@mike/contracts";
