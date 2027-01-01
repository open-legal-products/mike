/**
 * Reading a folder: which documents it holds, in which subfolders, and how
 * much else is in it. Nothing here writes.
 */

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { documentTypeOf, isLeftOut, isPackage } from "./localFiles.paths";

export type ScannedFile = {
  /** Absolute path. */
  path: string;
  /** Absolute path of the folder it is in. */
  dir: string;
  name: string;
  type: string;
  size: number;
  mtimeMs: number;
};

export type FolderScan = {
  /** Every subfolder that is looked in, parents before children. Absolute paths. */
  dirs: string[];
  files: ScannedFile[];
  /** Files that are not documents Mike reads, hidden files left aside. */
  otherFiles: number;
  /**
   * Folders and files that could not be read (no permission, a disk that
   * answered with an error). What is in or at them is not known: it was not
   * seen, which is not the same as not being there.
   */
  unread: string[];
};

/** Folders nested deeper than this are not looked in (and are said as unread). */
const MAX_DEPTH = 32;

/**
 * Walk `root`. Hidden files, application packages and links are skipped; a
 * folder that cannot be read is noted and skipped rather than failing the
 * whole walk (one locked subfolder must not hide the rest).
 */
export async function scanFolder(root: string): Promise<FolderScan> {
  const scan: FolderScan = { dirs: [], files: [], otherFiles: 0, unread: [] };

  async function walk(dir: string, depth: number): Promise<void> {
    let entries;
    try {
      // A folder that was listed a moment ago and is a link by now is not
      // read: it would lead out of the folder. (This narrows that moment and
      // does not end it; nothing here can open a folder without following.)
      if (depth > 0 && (await fs.lstat(dir)).isSymbolicLink()) return;
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      scan.unread.push(dir);
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const subdirs: string[] = [];
    for (const entry of entries) {
      if (isLeftOut(entry.name)) continue;
      const full = path.join(dir, entry.name);
      // A link is never followed. One that leads out of the folder would
      // bring in documents the person did not choose; one that leads to
      // somewhere in it names a file or folder that is listed in its own
      // place already, and would list it twice.
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (isPackage(entry.name)) continue;
        subdirs.push(full);
        continue;
      }
      if (!entry.isFile()) continue;
      const type = documentTypeOf(entry.name);
      if (!type) {
        scan.otherFiles += 1;
        continue;
      }
      let info;
      try {
        info = await fs.stat(full);
      } catch (error) {
        if (!isAbsence(error)) scan.unread.push(full);
        continue;
      }
      scan.files.push({
        path: full,
        dir,
        name: entry.name,
        type,
        size: info.size,
        mtimeMs: Math.floor(info.mtimeMs),
      });
    }
    if (depth >= MAX_DEPTH) {
      // Not looked in, which is not the same as holding nothing: said as
      // unread, so that nothing is concluded about what is below here.
      scan.unread.push(...subdirs);
      return;
    }
    for (const subdir of subdirs) {
      scan.dirs.push(subdir);
      await walk(subdir, depth + 1);
    }
  }

  await walk(root, 0);
  return scan;
}

/** The SHA-256 of a file, read as a stream so a large one is never held whole. */
export async function hashFile(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** Size and modification time, or null when the file is not there. */
export async function fileStamp(file: string): Promise<{ size: number; mtimeMs: number } | null> {
  try {
    const info = await fs.stat(file);
    return info.isFile() ? { size: info.size, mtimeMs: Math.floor(info.mtimeMs) } : null;
  } catch {
    return null;
  }
}

function isAbsence(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * What is at a path. "gone" only when the disk says nothing is there;
 * "unknown" when it could not be asked (no permission, an error from the
 * disk), which must never be taken for a file having been deleted.
 */
export async function presence(target: string): Promise<"file" | "folder" | "other" | "gone" | "unknown"> {
  try {
    const info = await fs.stat(target);
    return info.isFile() ? "file" : info.isDirectory() ? "folder" : "other";
  } catch (error) {
    return isAbsence(error) ? "gone" : "unknown";
  }
}

/**
 * Whether the disk under `dir` takes "A.pdf" and "a.pdf" for one file, as a
 * Mac's and Windows' usually do and Linux's usually does not. Asked of the
 * disk itself, since either system can be set up the other way, and asked
 * inside the folder wherever it holds a name to ask with: a folder can be on
 * a volume that is set up unlike the one its parent is on.
 */
export async function foldsCase(dir: string): Promise<boolean> {
  const names = await fs.readdir(dir).catch(() => [] as string[]);
  const listed = new Set(names);
  for (const name of names) {
    // Both spellings listed are two entries, whatever else they share (two
    // names of one file, by a hard link): a folder that folds case lists one.
    if (otherCase(name) !== name && listed.has(otherCase(name))) return false;
    const inside = await oneUnderEitherCase(dir, name, fs.lstat);
    if (inside !== null) return inside;
  }
  const usual = process.platform === "darwin" || process.platform === "win32";
  return (await oneUnderEitherCase(path.dirname(dir), path.basename(dir), fs.stat)) ?? usual;
}

/** A name with its capitals made small letters and its small letters capitals. */
function otherCase(name: string): string {
  return [...name]
    .map((letter) => (letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase()))
    .join("");
}

/**
 * Whether `name` in `parent` is found again under its capitals swapped for
 * small letters and back. Null when that tells nothing: a name without
 * letters, or a disk that would not say.
 */
async function oneUnderEitherCase(
  parent: string,
  name: string,
  look: (target: string) => Promise<{ dev: number; ino: number }>,
): Promise<boolean | null> {
  const flipped = otherCase(name);
  if (flipped === name) return null;
  try {
    const [own, other] = await Promise.all([look(path.join(parent, name)), look(path.join(parent, flipped))]);
    return own.dev === other.dev && own.ino === other.ino;
  } catch (error) {
    return isAbsence(error) ? false : null;
  }
}

export async function isDirectory(dir: string): Promise<boolean> {
  try {
    return (await fs.stat(dir)).isDirectory();
  } catch {
    return false;
  }
}
