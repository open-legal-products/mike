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
 * The sentences that name no file, each whole from its first word to its
 * full stop, with this app's wording of it. A sentence is reworded only when
 * all of it is one of these, so a file called "Each uploaded file.pdf" in a
 * sentence about that file ("… is not a valid PDF file.") keeps its name.
 */
const SENTENCES_WITHOUT_FILES: readonly (readonly [RegExp, string])[] = [
    [/^An upload batch must be (\d+ GB or smaller\.)$/, "Files added together must be $1"],
    [/^Each uploaded file must be (\d+ MB or smaller\.)$/, "Each file must be $1"],
    [/^You can upload (at most \d+ files at a time\.)$/, "You can add $1"],
    [
        /^An upload is (already in progress\. Wait for it to finish, then add the files again\.)$/,
        "Adding files is $1",
    ],
    [/^Version upload failed\.$/, "The version could not be added."],
];

/**
 * A sentence written once for both apps with "upload" in it (the shared
 * upload client's failure messages are), in this app's word. The web app
 * gets it back unchanged.
 */
export function addWording(text: string): string {
    if (!DESKTOP) return text;
    // A sentence that names files ends the same way every time, and only
    // that ending is put in this app's word. Whatever comes before it is
    // the files' own names, which are never touched: "Upload.pdf" keeps its
    // name, and so does "Each uploaded file.pdf".
    const named = /\bcould not be uploaded(\. Please try again)?\.$/.exec(text);
    if (named) {
        return text.slice(0, named.index) + named[0].replace("uploaded", "added");
    }
    const known = SENTENCES_WITHOUT_FILES.find(([whole]) => whole.test(text));
    return known ? text.replace(known[0], known[1]) : text;
}

/**
 * Desktop: Delete moves a file to the Trash, and asks first by name.
 * "Move Lease.pdf to the Trash?" / "Move 3 documents to the Trash?".
 */
export function moveDocumentsToTrashQuestion(filenames: readonly string[]): string {
    const what = filenames.length === 1 ? filenames[0] : `${filenames.length} documents`;
    return `Move ${what} to the ${trashName()}?`;
}

/**
 * Desktop: what the Trash does not keep. The file that was in the folder
 * can be put back from the Trash; the other versions Mike kept of the
 * document cannot. "Other", not "earlier": the file is not always the
 * newest version. Said only where there are, or may be, versions to lose.
 */
export const OTHER_VERSIONS_DELETED = {
    document: "Its other versions are deleted.",
    documents: "Their other versions are deleted.",
    folder: "Other versions of its documents are deleted.",
    folders: "The documents in the folders go with them, and their other versions are deleted.",
} as const;

/**
 * Whether deleting a document may lose earlier versions, going by what a
 * list says of it. The version in use is not always the newest one Mike
 * holds (an edit that was not finished leaves a later one behind it), so
 * the higher of the two numbers counts. A document no list has to hand is
 * taken to have some.
 */
export function mayHaveEarlierVersions(
    document:
        | { active_version_number?: number | null; latest_version_number?: number | null }
        | null
        | undefined,
): boolean {
    if (!document) return true;
    return Math.max(document.active_version_number ?? 1, document.latest_version_number ?? 1) > 1;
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
