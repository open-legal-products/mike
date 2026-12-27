export type DocxMode = "view" | "edit" | "suggesting";

export interface DocxSaveState {
    ready: boolean;
    dirty: boolean;
    status: "idle" | "pending" | "saving" | "saved" | "error";
    error: string | null;
}

import type { DocEditReplay } from "@mike/contracts";

/** The `w:id`s of one Mike edit's insertion and deletion halves. */
export interface DocxRevisionIds {
    ins?: string | null;
    del?: string | null;
    /** Every id the edit carries, where known: a paragraph's mark, a formatting change. */
    all?: readonly string[] | null;
}

export interface DocxSurface {
    content: HTMLElement;
    scroll: HTMLElement;
    /** Activate and reveal a tracked change using the native review highlight. */
    activateRevision?: (ids: DocxRevisionIds) => boolean;
    /** Dismiss only the revision activated by this viewer. */
    clearRevisionHighlight?: () => void;
    /** Highlight and reveal a citation without moving the reader's selection. */
    selectText?: (text: string) => boolean;
    /** Clear the citation highlight without removing document content. */
    clearTextSelection?: () => void;
    exportDocx?: () => Promise<ArrayBuffer>;
    /**
     * Make an assistant edit in the live editor, as one undo step. Resolves
     * false, with the document as it was, when the editor will not take it.
     */
    replayEdit?: (replay: DocEditReplay, revisionIds: readonly string[]) => Promise<boolean>;
}

export interface DocxRendererProps {
    bytes: ArrayBuffer;
    mode: DocxMode;
    /** False hides formatting controls and enforces native read-only mode without reloading. */
    toolbarVisible?: boolean;
    /**
     * The reader may not change this document at all. Without it a hidden
     * toolbar is only their own guard against typing by accident, which a
     * deliberate act (deciding a tracked change, taking an assistant edit)
     * lifts for as long as it takes.
     */
    readOnly?: boolean;
    filename?: string;
    author?: string;
    onChange?: () => void;
    /** The reader accepted or rejected tracked changes; `ids` are the revisions decided. */
    onRevisionsResolved?: (ids: string[], verb: "accept" | "reject") => void;
    onSave?: (bytes?: ArrayBuffer) => void;
    onReady: (surface: DocxSurface) => void;
    onError: () => void;
    /** The editor refused to open the file, so it holds no edits. May follow `onReady`. */
    onRefused: () => void;
}

export interface DocxCloseGuard {
    hasUnsavedChanges: () => boolean;
    prepareClose: () => Promise<boolean>;
    discard: () => void;
}
