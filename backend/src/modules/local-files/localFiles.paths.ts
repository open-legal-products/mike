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
  return staysInside(path.relative(parent, child), path);
}

/**
 * Whether a path relative to a folder stays in that folder. It leaves only
 * by a ".." of its own: a name that begins with two dots ("..notes") is a
 * name like any other.
 */
function staysInside(relative: string, pathFor: { sep: string; isAbsolute(value: string): boolean }): boolean {
  if (relative === "..") return false;
  return !relative.startsWith(`..${pathFor.sep}`) && !pathFor.isAbsolute(relative);
}

export type FolderRefusal =
  | { reason: "home" }
  | { reason: "disk" }
  | { reason: "system" }
  | { reason: "mike_folder" }
  | { reason: "inside_project"; projectId: string; projectName: string }
  | { reason: "contains_project"; projectId: string; projectName: string };

const SYSTEM_FOLDERS_MAC = ["/Applications", "/System", "/Library", "/usr", "/bin", "/sbin", "/private", "/Volumes"];
const SYSTEM_FOLDERS_WINDOWS = ["Windows", "Program Files", "Program Files (x86)", "ProgramData"];

/**
 * Why a folder cannot become a project, or null when it can. A folder that
 * is too much (the home folder, a whole disk), not the person's (a system
 * folder), Mike's own, or already part of another project.
 */
export function folderRefusal(
  folder: string,
  context: {
    home: string;
    mikeFolder: string | null;
    projects: { id: string; name: string; folder: string }[];
    platform?: NodeJS.Platform;
  },
): FolderRefusal | null {
  const platform = context.platform ?? process.platform;
  const { pathFor, same, inside } = comparing(platform);
  const target = pathFor.resolve(folder);

  if (pathFor.parse(target).root === target) return { reason: "disk" };
  if (platform !== "win32" && /^\/Volumes\/[^/]+$/.test(target)) return { reason: "disk" };
  if (same(target, pathFor.resolve(context.home))) return { reason: "home" };
  // A folder that holds the home folder holds everyone's.
  if (inside(pathFor.resolve(context.home), target)) return { reason: "home" };

  if (platform === "win32") {
    const root = pathFor.parse(target).root;
    if (SYSTEM_FOLDERS_WINDOWS.some((name) => inside(target, pathFor.join(root, name)))) {
      return { reason: "system" };
    }
  } else {
    // On a Mac "/var", "/tmp" and "/etc" are links into "/private", and the
    // disk names a folder under them by the longer path. It is one folder
    // under either name, and is judged as one: by the usual name.
    const usual = target.replace(/^\/private\/(var|tmp|etc)(?=\/|$)/, "/$1");
    if (
      SYSTEM_FOLDERS_MAC.some((system) =>
        system === "/Volumes" ? same(usual, system) : inside(usual, system),
      )
    ) {
      return { reason: "system" };
    }
  }

  return folderOverlap(folder, context);
}

/** How two paths are compared on a system: its separators, and its capitals. */
function comparing(platform: NodeJS.Platform) {
  const pathFor = platform === "win32" ? path.win32 : path.posix;
  const folded = (value: string) => (platform === "linux" ? value : value.toLowerCase());
  return {
    pathFor,
    same: (a: string, b: string) => folded(a) === folded(b),
    inside: (child: string, parent: string) =>
      staysInside(pathFor.relative(folded(parent), folded(child)), pathFor),
  };
}

/**
 * The part of `folderRefusal` that is about other folders: the home folder,
 * the Mike folder and other projects'. (`folderRefusal` as a whole is asked
 * twice, the second time with every path as the disk itself names it, links
 * followed: see `summarizeFolder`.)
 */
function folderOverlap(
  folder: string,
  context: {
    home?: string;
    mikeFolder: string | null;
    projects: { id: string; name: string; folder: string }[];
    platform?: NodeJS.Platform;
  },
): FolderRefusal | null {
  const { pathFor, same, inside } = comparing(context.platform ?? process.platform);
  const target = pathFor.resolve(folder);

  if (context.home) {
    const home = pathFor.resolve(context.home);
    if (same(target, home) || inside(home, target)) return { reason: "home" };
  }

  if (context.mikeFolder) {
    const mike = pathFor.resolve(context.mikeFolder);
    if (inside(target, mike) || inside(mike, target)) return { reason: "mike_folder" };
  }

  for (const project of context.projects) {
    const other = pathFor.resolve(project.folder);
    if (inside(target, other)) {
      return { reason: "inside_project", projectId: project.id, projectName: project.name };
    }
    if (inside(other, target)) {
      return { reason: "contains_project", projectId: project.id, projectName: project.name };
    }
  }
  return null;
}
