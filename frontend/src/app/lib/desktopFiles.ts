/**
 * The desktop app keeps every document as a file in the person's own folders.
 * A page asks the app's window to show one, move one to the Trash, open a
 * folder or pick one. It names the document or project and is never given,
 * and never sends, a path of its own choosing. In a browser none of this
 * exists and every function here answers as if nothing was done.
 */

import { desktopBridge } from "./desktopTab";
import { DESKTOP } from "./target";

const windows = () => desktopBridge()?.platform === "win32";

/** "Finder" on a Mac, "File Explorer" on Windows. */
export function fileManagerName(): string {
    return windows() ? "File Explorer" : "Finder";
}

/** "Show in Finder" / "Show in File Explorer". */
export function showInFileManagerLabel(): string {
    return `Show in ${fileManagerName()}`;
}

/** "Trash" on a Mac, "Recycle Bin" on Windows. */
export function trashName(): string {
    return windows() ? "Recycle Bin" : "Trash";
}

/** Whether this page can reach the person's folders at all. */
export function hasDesktopFiles(): boolean {
    return DESKTOP && Boolean(desktopBridge()?.files);
}

/** Show a document's file in Finder or File Explorer. False if there is none to show. */
export async function showDocumentFile(documentId: string): Promise<boolean> {
    return (await desktopBridge()?.files?.show(documentId)) ?? false;
}

/**
 * Move a document's file to the Trash before the document is deleted. True
 * when there is no longer a file in the folder (or there never was one);
 * false when the file is there and could not be moved, in which case the
 * document must not be deleted either.
 */
export async function trashDocumentFile(documentId: string): Promise<boolean> {
    const files = desktopBridge()?.files;
    if (!DESKTOP || !files) return true;
    return files.trash(documentId);
}

/**
 * Move a folder of the Library, or a folder inside a project, to the Trash
 * with the files in it, before the folder is deleted in Mike. True when the
 * folder is no longer on disk; false when it is there and could not be moved.
 */
export async function trashFolder(scope: "library" | "project", folderId: string): Promise<boolean> {
    const files = desktopBridge()?.files;
    if (!DESKTOP || !files) return true;
    return files.trashFolder(scope, folderId);
}

/**
 * Move the folder Mike made for a project to the Trash. A folder the person
 * already had is left alone, and that counts as done.
 */
export async function trashProjectFolder(projectId: string): Promise<boolean> {
    const files = desktopBridge()?.files;
    if (!DESKTOP || !files) return true;
    return files.trashProjectFolder(projectId);
}

export type DesktopFolderTarget = "mike" | "library" | "exports" | { project: string };

/** Open one of Mike's folders, or a project's, in Finder or File Explorer. */
export async function openDesktopFolder(target: DesktopFolderTarget): Promise<boolean> {
    return (await desktopBridge()?.files?.open(target)) ?? false;
}

/** Ask the person to pick a folder. Null if they picked none. */
export async function chooseDesktopFolder(): Promise<string | null> {
    return (await desktopBridge()?.files?.chooseFolder()) ?? null;
}

/**
 * The folder among what was dropped on the page, if exactly one thing was
 * dropped and it is a folder. A page uses this to offer a project made from
 * that folder.
 */
export function droppedFolderPath(transfer: DataTransfer | null): string | null {
    const files = desktopBridge()?.files;
    if (!files || !transfer || transfer.items.length !== 1) return null;
    const item = transfer.items[0];
    if (item.kind !== "file") return null;
    const entry = item.webkitGetAsEntry?.();
    if (!entry?.isDirectory) return null;
    const file = item.getAsFile();
    if (!file) return null;
    return files.pathFor(file) || null;
}
