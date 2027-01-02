/**
 * Desktop: what the app says about a project's folder. A project's documents
 * are the files in one folder: either one Mike makes in its Projects folder,
 * or a folder the person already has, read where it is.
 *
 * Everything a screen says about that is worded here, so the form, the
 * Projects page and the project page say the same thing.
 */

import {
    getProjectFolderStatus,
    folderRefusalOf,
    summarizeLocalFolder,
    type FolderRefusal,
    type ProjectFolderStatus,
} from "./mikeApi";
import { trashName } from "./desktopFiles";
import { errorCode } from "./userFacingError";

// The same rules as the backend's `safeName` (backend/src/lib/
// localFileNames.ts), which names the folder for real. Kept in step by hand:
// this is only the preview under the name field.
const FORBIDDEN = /[<>:"/\\|?*\u0000-\u001f]/g;
const SEPARATOR = /\s*[/\\:|]+\s*(?=[^\s.])/g;
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const MAX_NAME_BYTES = 240;
const EXTENSION = /^\.[^\s.]{1,16}$/u;

const byteLength = (text: string) => new TextEncoder().encode(text).length;

// A character outside the basic plane (an emoji, say) is two units of a
// string. Cutting between them leaves half a character, which no file system
// writes as it stands, so the last character is taken off whole.
const ENDS_IN_PAIR = /[\uD800-\uDBFF][\uDC00-\uDFFF]$/;
const withoutLastCharacter = (text: string) =>
    text.slice(0, ENDS_IN_PAIR.test(text) ? -2 : -1);

/**
 * The folder name Mike gives a project called `name`: the characters no file
 * system accepts are taken out, and the ones that stand between two parts of
 * a name ("Smith / Jones: lease") become " - ".
 */
export function projectFolderName(name: string): string {
    let cleaned = name
        .normalize("NFC")
        .trim()
        .replace(/^[/\\:|\s]+/, "")
        .replace(SEPARATOR, " - ")
        .replace(FORBIDDEN, " ")
        .replace(/\s+/g, " ")
        .trim();
    // Windows drops trailing dots and spaces without saying so.
    cleaned = cleaned.replace(/[. ]+$/, "");
    // A character taken out just before an extension leaves a space there.
    cleaned = cleaned.replace(/ +(\.[A-Za-z0-9]{1,5})$/, "$1");
    if (!cleaned || cleaned === "." || cleaned === "..") {
        cleaned = "Untitled project";
    }
    const stem = cleaned.includes(".")
        ? cleaned.slice(0, cleaned.indexOf("."))
        : cleaned;
    if (RESERVED.test(stem)) cleaned = `_${cleaned}`;
    if (byteLength(cleaned) <= MAX_NAME_BYTES) return cleaned;
    // Only a short run with no space in it is an extension and kept whole.
    // Of "Smith v. Jones" nothing is: it is shortened from its end.
    const dot = cleaned.lastIndexOf(".");
    const ending = dot > 0 ? cleaned.slice(dot) : "";
    const extension = EXTENSION.test(ending) ? ending : "";
    let base = cleaned.slice(0, cleaned.length - extension.length);
    while (byteLength(base + extension) > MAX_NAME_BYTES) {
        base = withoutLastCharacter(base);
    }
    if (extension) return base + extension;
    // Nothing but dots and spaces was left: no folder can be called that.
    return base.replace(/[. ]+$/, "") || "Untitled project";
}

/**
 * Where a new project's folder will be: Mike's Projects folder, then the
 * project's name once there is one. `projectsFolder` is an absolute path of
 * this computer, so it says which separator to join with.
 */
export function newProjectFolderPath(
    projectsFolder: string,
    name: string,
): string {
    if (!name.trim()) return projectsFolder;
    const separator =
        projectsFolder.includes("\\") && !projectsFolder.includes("/")
            ? "\\"
            : "/";
    const parent = projectsFolder.endsWith(separator)
        ? projectsFolder.slice(0, -1)
        : projectsFolder;
    return `${parent}${separator}${projectFolderName(name)}`;
}

const count = (n: number, one: string, many: string) =>
    `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/**
 * What a project made from a folder would take in, as one line: "214
 * documents in 18 folders. 37 other files will be left out."
 */
export function folderSummarySentence(summary: {
    documents: number;
    folders: number;
    otherFiles: number;
    /** Folders that were not looked in, which the counts leave out. */
    unread?: number;
}): string {
    const { documents, folders, otherFiles } = summary;
    const first =
        documents === 0
            ? "No documents."
            : // `folders` counts the folders that hold a document, the
              // chosen one included: one folder means no subfolders to name.
              folders > 1
              ? `${count(documents, "document", "documents")} in ${count(folders, "folder", "folders")}.`
              : `${count(documents, "document", "documents")}.`;
    const parts = [first];
    if (otherFiles > 0)
        parts.push(`${count(otherFiles, "other file", "other files")} will be left out.`);
    if (summary.unread)
        parts.push(
            summary.unread === 1
                ? "1 folder could not be read and is left out."
                : `${summary.unread.toLocaleString("en-US")} folders could not be read and are left out.`,
        );
    return parts.join(" ");
}

/**
 * Why a folder cannot be a project, as the app shows it. `unusable` is a
 * refusal whose reason did not reach this page.
 */
export type ShownFolderRefusal = FolderRefusal | { reason: "unusable" };

/**
 * The sentence for a refusal, in the parts a screen needs to link the
 * project it names: `before`, the project's name as a link, `after`.
 */
export function folderRefusalSentence(refusal: ShownFolderRefusal): {
    before: string;
    project?: { id: string; name: string };
    after: string;
} {
    switch (refusal.reason) {
        case "home":
            return {
                before: "Your home folder can't be a project. Choose a folder inside it.",
                after: "",
            };
        case "disk":
            return {
                before: "A whole disk can't be a project. Choose a folder on it.",
                after: "",
            };
        case "system":
            return {
                before: "This folder belongs to the system or to an app.",
                after: "",
            };
        case "mike_folder":
            return {
                before: "This is the Mike folder, where Mike keeps its own projects.",
                after: "",
            };
        case "not_found":
            return { before: "This folder can't be found.", after: "" };
        case "not_this_project":
            return {
                before: "This folder doesn't hold this project's documents.",
                after: "",
            };
        case "inside_project":
            return {
                before: "This folder is inside the project ",
                project: { id: refusal.projectId, name: refusal.projectName },
                after: ".",
            };
        case "contains_project":
            return {
                before: "This folder contains the project ",
                project: { id: refusal.projectId, name: refusal.projectName },
                after: ".",
            };
        default:
            return { before: "This folder can't be used for a project.", after: "" };
    }
}

/**
 * The refusal behind a request the server answered `folder_refused`, or null
 * when `error` is some other failure.
 *
 * The answer names its reason. Should one arrive without it, the folder is
 * asked about once more. `ownProjectId` is the project being pointed at a
 * folder (Locate folder): that request leaves the project itself out of the
 * comparison, which asking again cannot do.
 */
export async function folderRefusalAfter(
    error: unknown,
    folder: string,
    ownProjectId?: string,
): Promise<ShownFolderRefusal | null> {
    if (errorCode(error) !== "folder_refused") return null;
    // The answer's own reason, when it gave one.
    const given = folderRefusalOf(error);
    if (given) return given;
    try {
        const summary = await summarizeLocalFolder(folder);
        if (summary.ok) return { reason: "unusable" };
        const { refusal } = summary;
        if (
            ownProjectId &&
            "projectId" in refusal &&
            refusal.projectId === ownProjectId
        ) {
            return { reason: "unusable" };
        }
        return refusal;
    } catch {
        // The refusal itself is known; only its reason could not be read.
        return { reason: "unusable" };
    }
}

/**
 * Whose a project's folder is: `new` Mike made, `existing` the person
 * already had, `none` there is no folder, `unknown` it could not be asked.
 */
export type ProjectFolderKind = "new" | "existing" | "none" | "unknown";

/** Asked when the person wants to delete a project, to say what happens to its folder. */
export async function projectFolderKind(
    projectId: string,
): Promise<ProjectFolderKind> {
    try {
        const status = await getProjectFolderStatus(projectId);
        return status.folder ? (status.kind ?? "unknown") : "none";
    } catch {
        // The confirmation still opens, and says what happens either way.
        return "unknown";
    }
}

/** What deleting one project does to its folder, for the confirmation. */
export function projectDeleteMessage(kind: ProjectFolderKind): string {
    const rest = "Its chats and tabular reviews are deleted.";
    switch (kind) {
        case "new":
            return `Its folder and the documents in it move to the ${trashName()}. ${rest}`;
        case "existing":
            return `The project is removed from Mike. Your folder and its files stay where they are. ${rest}`;
        case "none":
            return `The project is removed from Mike. ${rest}`;
        default:
            return `A folder Mike made moves to the ${trashName()}. A folder of your own stays where it is. ${rest}`;
    }
}

/** The same for several projects at once, whose folders can be of both kinds. */
export function projectsDeleteMessage(): string {
    return `Folders Mike made move to the ${trashName()}. Folders of your own stay where they are. Their chats and tabular reviews are deleted.`;
}

/** Whether Mike is still reading the text of the project's documents. */
export function isReadingDocuments(
    status: Pick<ProjectFolderStatus, "documents" | "read"> | null,
): boolean {
    return !!status && status.read < status.documents;
}

/** "Reading documents, 128 of 214", or null once every document is read. */
export function readingProgressText(
    status: Pick<ProjectFolderStatus, "documents" | "read"> | null,
): string | null {
    if (!status || !isReadingDocuments(status)) return null;
    return `Reading documents, ${status.read.toLocaleString("en-US")} of ${status.documents.toLocaleString("en-US")}`;
}
