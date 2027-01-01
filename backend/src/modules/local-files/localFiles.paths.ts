/**
 * Names and places in the folders the desktop app keeps documents in.
 *
 *   ~/Mike/Library            the library, with the same subfolders as the app
 *   ~/Mike/Projects/<name>    a project Mike made a folder for
 *   ~/Mike/Exports            what the person exports
 *   <anywhere>                a folder the person made a project from
 *
 * Everything here is a pure function of its arguments, so the rules for what
 * is a document, what is left out and which folders are refused can be tested
 * without a disk.
 */

import path from "node:path";
import { ALLOWED_DOCUMENT_TYPES, documentSuffix } from "../../lib/documentTypes";

export const LIBRARY_FOLDER = "Library";
export const PROJECTS_FOLDER = "Projects";
export const EXPORTS_FOLDER = "Exports";

/** The Mike folder this backend was started with, or null outside the desktop app. */
let folderOverride: string | null = null;

export function mikeFolder(): string | null {
  if (folderOverride) return folderOverride;
  const configured = process.env.MIKE_FOLDER?.trim();
  return configured && path.isAbsolute(configured) ? path.resolve(configured) : null;
}

/** After the folder has been moved while the backend runs. */
export function setMikeFolder(next: string): void {
  folderOverride = path.resolve(next);
}

export function localFilesEnabled(): boolean {
  return process.env.MIKE_LOCAL_FILES === "1" && mikeFolder() !== null;
}

export function libraryRoot(): string {
  return path.join(mikeFolder()!, LIBRARY_FOLDER);
}

export function projectsRoot(): string {
  return path.join(mikeFolder()!, PROJECTS_FOLDER);
}

export function exportsRoot(): string {
  return path.join(mikeFolder()!, EXPORTS_FOLDER);
}

export { safeName, freeName, freeNameAmong, nameKey } from "../../lib/localFileNames";

/** Files Mike never shows: hidden ones, and what other programs leave while they save. */
export function isLeftOut(name: string): boolean {
  return (
    name.startsWith(".") ||
    // Word, Excel and PowerPoint keep "~$Lease.docx" beside an open document.
    name.startsWith("~$") ||
    name.startsWith("~") && name.toLowerCase().endsWith(".tmp") ||
    name.toLowerCase() === "thumbs.db" ||
    name.toLowerCase() === "desktop.ini"
  );
}

/** A folder that is one thing to the person, not a place to look for documents. */
export function isPackage(name: string): boolean {
  return /\.(app|bundle|framework|plugin|kext|photoslibrary|musiclibrary|tvlibrary|imovielibrary|fcpbundle|logicx|band|pages|numbers|key|rtfd|xcodeproj|xcworkspace|lproj|download|noindex)$/i.test(
    name,
  );
}

/** The document type of a file name, or null when Mike does not read it. */
export function documentTypeOf(name: string): string | null {
  const suffix = documentSuffix(name);
  return ALLOWED_DOCUMENT_TYPES.has(suffix) ? suffix : null;
}

/** True when `child` is `parent` or inside it. */
export function isInside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}
