import { filesNotAddedMessage } from "./documentWording";
import { DESKTOP } from "./target";

export const SUPPORTED_DOCUMENT_ACCEPT =
    ".pdf,.docx,.doc,.xlsx,.xlsm,.xls,.pptx,.ppt";
export const UNSUPPORTED_DOCUMENT_WARNING_MESSAGE =
    "Unsupported file type. Only PDF, Word, Excel, and PowerPoint files can be uploaded.";

const SUPPORTED_DOCUMENT_EXTENSIONS = new Set([
    "pdf",
    "docx",
    "doc",
    "xlsx",
    "xlsm",
    "xls",
    "pptx",
    "ppt",
]);

export function isSupportedDocumentFile(file: File): boolean {
    const extension = file.name.split(".").pop()?.toLowerCase();
    return !!extension && SUPPORTED_DOCUMENT_EXTENSIONS.has(extension);
}

/**
 * Files a folder carries that nobody chose: Finder's and Explorer's own
 * (.DS_Store, Thumbs.db, desktop.ini), other dotfiles, and the lock file
 * Office keeps beside an open document (~$Lease.docx).
 */
function isIncidentalFile(file: File): boolean {
    const name = file.name;
    return (
        name.startsWith(".") ||
        name.startsWith("~$") ||
        /^(thumbs\.db|desktop\.ini)$/i.test(name)
    );
}

export function partitionSupportedDocumentFiles(files: File[]) {
    const supported: File[] = [];
    const unsupported: File[] = [];

    for (const file of files) {
        // Desktop: an incidental file is not a document whatever its name
        // ends in. "~$Lease.docx" is Word's lock on Lease.docx, and the
        // Mike folder does not list such a file either, so it is neither
        // counted nor added.
        if (isSupportedDocumentFile(file) && !(DESKTOP && isIncidentalFile(file))) {
            supported.push(file);
        } else unsupported.push(file);
    }

    return { supported, unsupported };
}

export function formatUnsupportedDocumentWarning(files: File[]): string | null {
    if (files.length === 0) return null;
    if (!DESKTOP) return UNSUPPORTED_DOCUMENT_WARNING_MESSAGE;
    // Desktop: the refusal names each file. A dropped folder's incidental
    // files are left out without a word; nobody asked to add those.
    const named = files.filter((file) => !isIncidentalFile(file));
    return named.length > 0
        ? filesNotAddedMessage(named.map((file) => file.name))
        : null;
}

/**
 * One selection can fail in two independent ways at once: some files are the
 * wrong type to even attempt, and some of the rest are refused by the upload
 * session. Both facts have to reach the user, so a surface that can produce
 * both joins them into a single strip instead of letting the second message
 * overwrite the first. Empty warnings collapse away, so callers can pass their
 * warnings unconditionally, and an identical message is not repeated.
 */
export function combineUploadWarnings(
    ...warnings: (string | null | undefined)[]
): string | null {
    const present = warnings.filter(
        (warning): warning is string => !!warning && warning.trim().length > 0,
    );
    if (present.length === 0) return null;
    return [...new Set(present)].join(" ");
}
