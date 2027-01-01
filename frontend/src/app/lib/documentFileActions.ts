/**
 * What the desktop app does with a document's file where the web app
 * downloads it or says nothing. In the desktop app a document is already a
 * file in the person's folder, so "Download" is "Show in Finder", and adding
 * documents ends with a short notice that offers the same.
 *
 * Templates, skill assets and earlier versions have no file in a folder, so
 * every "show" here falls back to the download it replaced: the action never
 * does nothing.
 */

import { showToast } from "@mike/client";
import { showDocumentFile, showInFileManagerLabel } from "./desktopFiles";
import { ADDED_WORD } from "./documentWording";
import { listDocumentVersions } from "./mikeApi";
import { DESKTOP } from "./target";

/** "Download" in the web app; "Show in Finder" in the desktop app. */
export function documentFileActionLabel(): string {
    return DESKTOP ? showInFileManagerLabel() : "Download";
}

/**
 * Desktop: whether the document's file was shown in Finder. With a
 * `versionId`, only when that is the version in the folder: an earlier
 * version is not a file there. Always false in the web app.
 */
export async function showDocumentFileIfCurrent(
    documentId: string,
    versionId?: string | null,
): Promise<boolean> {
    if (!DESKTOP) return false;
    try {
        if (versionId) {
            const { current_version_id } = await listDocumentVersions(documentId);
            if (current_version_id && current_version_id !== versionId) return false;
        }
        return await showDocumentFile(documentId);
    } catch {
        // Not shown: the caller downloads instead, and reports that if it fails.
        return false;
    }
}

/**
 * Desktop: show the document's file in Finder, or run `download` when there
 * is no file to show. The web app runs `download`.
 */
export async function showDocumentFileOr(
    target: { documentId: string; versionId?: string | null },
    download: () => void | Promise<void>,
): Promise<void> {
    if (await showDocumentFileIfCurrent(target.documentId, target.versionId)) return;
    await download();
}

/** The backend places an added file in the folder a moment after the upload. */
const SHOW_ATTEMPTS = 6;
const SHOW_RETRY_MS = 600;

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function showAddedFile(documentId: string): Promise<void> {
    for (let attempt = 0; attempt < SHOW_ATTEMPTS; attempt += 1) {
        if (attempt > 0) await wait(SHOW_RETRY_MS);
        // Nothing to report when it cannot be shown: the document was added
        // and is in the list; only this shortcut to its file did nothing.
        if (await showDocumentFile(documentId).catch(() => false)) return;
    }
}

/**
 * Desktop: the short notice after documents were added, with "Show in
 * Finder" for the first of them. The web app shows nothing, as before.
 */
export function notifyDocumentsAdded(
    documents: ReadonlyArray<{ id: string; filename: string }>,
): void {
    if (!DESKTOP || documents.length === 0) return;
    const [first] = documents;
    showToast({
        tone: "success",
        // "Added" over "Lease.pdf", or over "3 documents".
        title: ADDED_WORD,
        message: documents.length === 1 ? first.filename : `${documents.length} documents`,
        // Long enough to reach the button.
        durationMs: 6_000,
        actions: [
            {
                label: showInFileManagerLabel(),
                onClick: () => showAddedFile(first.id),
            },
        ],
    });
}
