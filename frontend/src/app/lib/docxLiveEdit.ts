import type { DocEditReplay } from "@mike/contracts";

/**
 * An assistant edit the server has already saved as `versionId`, offered to
 * any editor that has the document open so it can make the same change in its
 * own session instead of reloading the file (which would reset undo).
 */
export interface DocEditOffer {
    documentId: string;
    /** The version that now holds the edit. */
    versionId: string;
    /** Its Vn, for the tab that moves to it. */
    versionNumber: number | null;
    replay: DocEditReplay;
    /** Every revision id the edit's cards name; all must exist afterwards. */
    revisionIds: string[];
}

/** Answers whether this editor took the edit. It must never throw. */
type LiveEditor = (offer: DocEditOffer) => Promise<boolean>;

const editors = new Map<string, Set<LiveEditor>>();
/** Offers for one document run in arrival order: each builds on the last. */
const queues = new Map<string, Promise<boolean>>();

/** Register an open, editable DOCX view. Returns its unregister function. */
export function registerLiveDocx(documentId: string, editor: LiveEditor): () => void {
    let open = editors.get(documentId);
    if (!open) editors.set(documentId, (open = new Set()));
    open.add(editor);
    return () => {
        open.delete(editor);
        if (!open.size && editors.get(documentId) === open) editors.delete(documentId);
    };
}

/**
 * Offer an edit to every open editor of its document. Resolves true when at
 * least one took it. An editor that declines is unchanged, and shows the edit
 * the usual way, when its view is next pointed at the new version.
 */
export function offerDocEdit(offer: DocEditOffer): Promise<boolean> {
    const run = async () => {
        const open = [...(editors.get(offer.documentId) ?? [])];
        if (!open.length || !offer.replay.steps.length) return false;
        const taken = await Promise.all(open.map((editor) => editor(offer).catch(() => false)));
        return taken.some(Boolean);
    };
    const queued = (queues.get(offer.documentId) ?? Promise.resolve(false)).then(run, run);
    queues.set(offer.documentId, queued);
    void queued.finally(() => {
        if (queues.get(offer.documentId) === queued) queues.delete(offer.documentId);
    });
    return queued;
}

/**
 * An open editor took an edit: it now holds `versionId`, having been showing
 * `fromVersionId` (null when its view followed the document's current
 * version). Whatever owns that view's tab moves it to the new version, so a
 * later refresh reads the file the editor matches, not the one it started on.
 */
export interface DocEditAdoption {
    documentId: string;
    fromVersionId: string | null;
    versionId: string;
    versionNumber: number | null;
}

const adoptionListeners = new Set<(adoption: DocEditAdoption) => void>();

export function onDocEditAdopted(listener: (adoption: DocEditAdoption) => void): () => void {
    adoptionListeners.add(listener);
    return () => {
        adoptionListeners.delete(listener);
    };
}

export function announceDocEditAdopted(adoption: DocEditAdoption): void {
    for (const listener of [...adoptionListeners]) listener(adoption);
}

/**
 * The reader accepted or rejected tracked changes in an open editor (its
 * right-click menu), and that decision is saved. `ids` are the revision ids
 * it removed from the file. A chat showing a card for any of them records the
 * same decision, so the card does not go on offering a change that is gone.
 */
export interface DocRevisionsResolved {
    documentId: string;
    ids: readonly string[];
    verb: "accept" | "reject";
}

const resolutionListeners = new Set<(resolution: DocRevisionsResolved) => void>();

export function onDocRevisionsResolved(listener: (resolution: DocRevisionsResolved) => void): () => void {
    resolutionListeners.add(listener);
    return () => {
        resolutionListeners.delete(listener);
    };
}

export function announceDocRevisionsResolved(resolution: DocRevisionsResolved): void {
    if (!resolution.ids.length) return;
    for (const listener of [...resolutionListeners]) listener(resolution);
}
