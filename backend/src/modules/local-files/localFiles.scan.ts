/**
 * Reading a folder: which documents it holds, in which subfolders, and how
 * much else is in it. Nothing here writes.
 */

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { documentTypeOf, isInside, isLeftOut, isPackage } from "./localFiles.paths";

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
};

/** A file larger than this is listed but never hashed whole in one read. */
const MAX_DEPTH = 32;

/**
 * Walk `root`. Hidden files, application packages and links that lead out
 * of the folder are skipped; a folder that cannot be read is skipped rather
 * than failing the whole walk (one locked subfolder must not hide the rest).
 */
export async function scanFolder(root: string): Promise<FolderScan> {
  const scan: FolderScan = { dirs: [], files: [], otherFiles: 0 };
  const realRoot = await fs.realpath(root);
  const seen = new Set<string>([realRoot]);

  async function walk(dir: string, depth: number): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const subdirs: string[] = [];
    for (const entry of entries) {
      if (isLeftOut(entry.name)) continue;
      const full = path.join(dir, entry.name);
      let isDirectory = entry.isDirectory();
      let isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        // Followed only when it stays inside the folder: a link to somewhere
        // else would bring in documents the person did not choose.
        let real: string;
        try {
          real = await fs.realpath(full);
        } catch {
          continue;
        }
        if (!isInside(real, realRoot)) continue;
        const info = await fs.stat(full).catch(() => null);
        if (!info) continue;
        isDirectory = info.isDirectory();
        isFile = info.isFile();
        if (isDirectory) {
          // And never twice: a link back up the tree would not end.
          if (seen.has(real)) continue;
          seen.add(real);
        }
      }
      if (isDirectory) {
        if (isPackage(entry.name)) continue;
        subdirs.push(full);
        continue;
      }
      if (!isFile) continue;
      const type = documentTypeOf(entry.name);
      if (!type) {
        scan.otherFiles += 1;
        continue;
      }
      const info = await fs.stat(full).catch(() => null);
      if (!info) continue;
      scan.files.push({
        path: full,
        dir,
        name: entry.name,
        type,
        size: info.size,
        mtimeMs: Math.floor(info.mtimeMs),
      });
    }
    if (depth >= MAX_DEPTH) return;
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

export async function isDirectory(dir: string): Promise<boolean> {
  try {
    return (await fs.stat(dir)).isDirectory();
  } catch {
    return false;
  }
}
