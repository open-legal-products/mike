/**
 * The desktop app copies a document into the person's own folder, so it says
 * "Add"; the web app sends it to a server, so it says "Upload". Every screen
 * takes the word from here, so the two never mix in one app.
 */

import { trashName } from "./desktopFiles";
import { DESKTOP } from "./target";

/** "Add" / "Upload": a button or menu item. */
export const ADD_WORD = DESKTOP ? "Add" : "Upload";
/** "add" / "upload": inside a sentence. */
export const ADD_WORD_LOWER = DESKTOP ? "add" : "upload";
/** "Adding" / "Uploading": while it is under way. */
export const ADDING_WORD = DESKTOP ? "Adding" : "Uploading";
/** "Added" / "Uploaded": once it is done. */
export const ADDED_WORD = DESKTOP ? "Added" : "Uploaded";
/** "added" / "uploaded": inside a sentence. */
export const ADDED_WORD_LOWER = DESKTOP ? "added" : "uploaded";

/** The audit history's name for adding a document, when it did not complete. */
export const DOCUMENT_ADD_OPERATION = DESKTOP ? "Document addition" : "Document upload";
/** A quick action's switch that has the assistant ask for documents. */
export const REQUEST_DOCUMENTS_LABEL = DESKTOP ? "Request documents" : "Request document upload";

/**
 * A sentence written once for both apps with "upload" in it (the shared
 * upload client's failure messages are), in this app's word. The web app
 * gets it back unchanged.
 */
export function addWording(text: string): string {
    if (!DESKTOP) return text;
    // Whole phrases, never the bare word: a sentence can name a file, and
    // "Upload.pdf" keeps its name.
    return text
        .replace(/\bAn upload batch must be\b/g, "Files added together must be")
        .replace(/\bEach uploaded file\b/g, "Each file")
        .replace(/\bAn upload is\b/g, "Adding files is")
        .replace(/\bVersion upload failed\b/g, "The version could not be added")
        .replace(/\bYou can upload\b/g, "You can add")
        .replace(/\bcould not be uploaded\b/g, "could not be added");
}

const plural = (count: number, one: string) => `${count} ${count === 1 ? one : `${one}s`}`;

/**
 * Desktop: Delete moves a file to the Trash, and asks first by name.
 * "Move Lease.pdf to the Trash?" / "Move 3 documents to the Trash?".
 */
export function moveDocumentsToTrashQuestion(filenames: readonly string[]): string {
    const what = filenames.length === 1 ? filenames[0] : plural(filenames.length, "document");
    return `Move ${what} to the ${trashName()}?`;
}

/** "Move 2 folders and 3 files to the Trash?": a selection of both. */
export function moveItemsToTrashQuestion(summary: string): string {
    return `Move ${summary} to the ${trashName()}?`;
}

/** "Move Diligence and the documents in it to the Trash?" */
export function moveFolderToTrashQuestion(folderName: string): string {
    return `Move ${folderName} and the documents in it to the ${trashName()}?`;
}

/**
 * The confirm button of those questions, with what it reads while the move
 * is under way and once it is done.
 */
export function moveToTrashLabels() {
    const trash = trashName();
    return {
        confirm: `Move to ${trash}`,
        loading: `Moving to ${trash}...`,
        complete: `Moved to ${trash}`,
    };
}

/**
 * Desktop: the files that were refused, by name, and what Mike opens.
 * "Notes.txt was not added. Mike opens PDF, Word, Excel and PowerPoint files."
 */
export function filesNotAddedMessage(filenames: readonly string[]): string {
    const shown = filenames.slice(0, 3);
    const more = filenames.length - shown.length;
    const names =
        more > 0
            ? `${shown.join(", ")} and ${more} more`
            : shown.length > 1
              ? `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}`
              : shown[0];
    return `${names} ${filenames.length === 1 ? "was" : "were"} not added. Mike opens PDF, Word, Excel and PowerPoint files.`;
}
