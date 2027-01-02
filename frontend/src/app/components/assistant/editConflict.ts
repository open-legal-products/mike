/**
 * Desktop: accepting an assistant's edit writes it into the person's own
 * file, and two things can stand in the way. The file was changed in another
 * program after the edit was proposed, and Mike never overwrites it; or the
 * file is open in another program that holds it (Word on Windows), so it
 * cannot be written just now.
 *
 * Neither is a failure to retry blindly, so in place of the usual "couldn't
 * save" the person is told which it is and offered a way on: keep the
 * proposal as a copy beside the original, look at the document, or close the
 * other program and accept again. The edit stays pending until they choose.
 *
 * The web app's server never answers with these codes.
 */

import { showToast } from "@mike/client";
import { getDocument, saveDocumentEditsAsCopy } from "@/app/lib/mikeApi";
import {
    errorCode,
    notifyError,
    notifySuccess,
} from "@/app/lib/userFacingError";
import type { EditAnnotation } from "../shared/types";

export type EditConflictCode = "file_changed_on_disk" | "file_in_use";

/** Which of the two an accept was refused for, or null for any other failure. */
export function editConflictCode(error: unknown): EditConflictCode | null {
    const code = errorCode(error);
    return code === "file_changed_on_disk" || code === "file_in_use"
        ? code
        : null;
}

/** What a screen is told when an edit is decided. */
export type EditResolvedHandler = (args: {
    editId: string;
    documentId: string;
    status: "accepted" | "rejected";
    versionId: string | null;
    downloadUrl: string | null;
}) => void;

/** What only the screen that asked for the accept knows about it. */
export interface EditConflictContext {
    /** The document's name, for the sentence about it. */
    filename?: string | null;
    /** Opens the document beside the chat, for "Review the changes". */
    onReview?: () => void;
}

export interface EditConflict extends EditConflictContext {
    code: EditConflictCode;
    documentId: string;
    /**
     * The document's undecided changes this screen holds. A copy takes in
     * the changes of the proposal, so each of these that is in it is then
     * accepted.
     */
    pending: EditAnnotation[];
    onResolved?: EditResolvedHandler;
}

type CopyListener = (saved: {
    documentId: string;
    /** The edits that are in the copy, and so are decided. */
    accepted: ReadonlySet<string>;
    /** Those of them whose screen has already been told. */
    told: ReadonlySet<string>;
    /**
     * What the document shows now, and where to download it: the proposal a
     * card named is gone once every change is decided. Null when not known.
     */
    versionId: string | null;
    downloadUrl: string | null;
}) => void;
const copyListeners = new Set<CopyListener>();

/**
 * Runs `listener` when a document's proposal was kept as a copy: the
 * changes in it are decided, including ones on screens that did not ask.
 * Returns its unsubscribe function.
 */
export function onEditsSavedAsCopy(listener: CopyListener): () => void {
    copyListeners.add(listener);
    return () => {
        copyListeners.delete(listener);
    };
}

async function filenameOf(conflict: EditConflict): Promise<string | null> {
    const given = conflict.filename?.trim();
    if (given) return given;
    try {
        return (await getDocument(conflict.documentId)).filename?.trim() || null;
    } catch {
        // Only the name for the sentence: it is said without one.
        return null;
    }
}

async function saveAsCopy(conflict: EditConflict): Promise<void> {
    try {
        const {
            filename,
            accepted_edit_ids,
            version_id: versionId,
            download_url: downloadUrl,
        } = await saveDocumentEditsAsCopy(conflict.documentId);
        // The changes that are in the copy are decided. One that was
        // proposed while the copy was being written is not in it, and its
        // card stays as it was.
        const accepted = new Set(accepted_edit_ids);
        const told = new Set<string>();
        for (const annotation of conflict.pending) {
            if (!accepted.has(annotation.edit_id)) continue;
            told.add(annotation.edit_id);
            conflict.onResolved?.({
                editId: annotation.edit_id,
                documentId: conflict.documentId,
                status: "accepted",
                // What the document shows now. The card for its download
                // named the proposal, which is gone when this was the last
                // change to decide.
                versionId,
                downloadUrl,
            });
        }
        for (const listener of [...copyListeners]) {
            listener({
                documentId: conflict.documentId,
                accepted,
                told,
                versionId,
                downloadUrl,
            });
        }
        notifySuccess("Saved as a copy", filename);
    } catch (error) {
        notifyError(error, {
            action: "save a copy",
            dedupeKey: `edit-conflict-copy:${conflict.documentId}`,
            onRetry: () => void saveAsCopy(conflict),
        });
    }
}

/**
 * Tell the person their accept was not applied, and offer the ways on. One
 * notice per document: a second refusal for the same document replaces the
 * first.
 */
export async function raiseEditConflict(conflict: EditConflict): Promise<void> {
    const filename = await filenameOf(conflict);
    const changed = conflict.code === "file_changed_on_disk";
    showToast({
        tone: "error",
        title: changed
            ? "This document changed outside Mike"
            : "This document is open in another app",
        message: changed
            ? `${filename ?? "It"} was edited in another app after this change was proposed, so Mike has not changed it.`
            : `Close ${filename ?? "the document"} in the other app, then accept again.`,
        // A choice to make, so it stays until one is made.
        durationMs: null,
        dedupeKey: `edit-conflict:${conflict.documentId}`,
        // The last action is the notice's primary one.
        actions: [
            { label: "Save as a copy", onClick: () => saveAsCopy(conflict) },
            changed
                ? {
                      label: "Review the changes",
                      onClick: () => conflict.onReview?.(),
                  }
                : { label: "OK", onClick: () => {} },
        ],
    });
}
