/**
 * Keeping one folder and the app in step.
 *
 * The files are the source of truth for what a document says and whether it
 * exists; the app is the source of truth for what it has just been asked to
 * do (add, rename, move, make a folder). One pass settles both directions:
 *
 *   in the app, not yet on disk     a document added in Mike is put in the
 *                                   folder under its own name; a folder made
 *                                   in Mike is made on disk; a rename or move
 *                                   in Mike is done to the file.
 *   on disk, not yet in the app     a new file is listed; an edited file is
 *                                   the same document with new contents (no
 *                                   version, no copy); a renamed or moved
 *                                   file keeps its document, so chats and
 *                                   saved versions stay with it; a file that
 *                                   is gone takes its document with it.
 *
 * How the two are told apart: every document and folder records where it was
 * on disk when Mike last looked (`localPath`). A file still at that place but
 * named or placed differently in the app was changed in the app. A file no
 * longer at that place was changed on disk.
 *
 * The pass reads and writes the app's side through a `Store`, so the rules
 * can be tested against a real folder without a database.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { documentTypeOf, freeName, freeNameAmong, isInside, nameKey, safeName } from "./localFiles.paths";
import { fileStamp, foldsCase, hashFile, isDirectory, presence, scanFolder, type ScannedFile } from "./localFiles.scan";

export type FolderRow = {
  id: string;
  name: string;
  parentId: string | null;
  localPath: string | null;
};

export type DocumentRow = {
  id: string;
  folderId: string | null;
  /** The name the app shows. */
  filename: string;
  /** Where its file was when Mike last looked; null for one not yet on disk. */
  localPath: string | null;
  size: number | null;
  mtimeMs: number | null;
  /** The hash of the contents the app holds for the file. */
  sha256: string | null;
};

export type FilePlace = { localPath: string; size: number; mtimeMs: number };

export interface Store {
  folders(): Promise<FolderRow[]>;
  documents(): Promise<DocumentRow[]>;
  createFolder(folder: { name: string; parentId: string | null; localPath: string }): Promise<FolderRow>;
  setFolderPath(id: string, localPath: string): Promise<void>;
  deleteFolder(id: string): Promise<void>;
  /** A file found on disk becomes a document. */
  createDocument(
    file: FilePlace & { folderId: string | null; filename: string; type: string; sha256: string },
  ): Promise<void>;
  /** Put a document that is only in the app into `target`, which is free. */
  placeDocument(document: DocumentRow, target: string, filename: string): Promise<FilePlace | null>;
  /** The document's file is now at this place, under this name, in this folder. */
  moveDocument(
    document: DocumentRow,
    place: FilePlace & { folderId: string | null; filename: string },
  ): Promise<void>;
  /**
   * The document's file is where `document` says after all: it was moved,
   * the move could not be recorded whole, and it was put back.
   */
  fileStayed(document: DocumentRow): Promise<void>;
  /** The same document, with new contents. */
  contentsChanged(document: DocumentRow, place: FilePlace & { sha256: string }): Promise<void>;
  /** Same contents; only what the disk reports about the file has changed. */
  stampChanged(document: DocumentRow, place: FilePlace): Promise<void>;
  deleteDocument(document: DocumentRow): Promise<void>;
}

export type ReconcileOptions = {
  /**
   * Documents whose files were not found, by id, with when that was first
   * noticed. Kept by the caller between passes: a file is only treated as
   * gone when it is still missing after `graceMs`, because programs that
   * save by writing a new file and swapping it in leave a moment with none.
   */
  missing: Map<string, number>;
  graceMs: number;
  now: number;
  /**
   * Files in this folder that are the files of documents kept somewhere
   * else: a Library document that was added to a project is the project's
   * from then on, and its file is still in the Library until the project's
   * pass fetches it. Such a file is not a new document here. Asked only when
   * a file turns up that no document of this folder has.
   */
  heldElsewhere?: () => Promise<string[]>;
  /**
   * Whether a file outside this folder is in another folder Mike keeps (the
   * Library, another project's). A document of this folder whose file is
   * there was moved here in the app, and its file is brought after it. A
   * file anywhere else is left where it is.
   */
  keptByMike?: (file: string) => boolean;
  /**
   * Originals of files that were fetched from another disk and could not be
   * removed then (open in another program), by their path. Kept by the
   * caller between passes and shared by every folder: the folder such a
   * file is in does not take it for a new document, and removes it when it
   * can.
   */
  leftOriginals?: Map<string, LeftOriginal>;
};

type Stamp = { size: number; mtimeMs: number };
const sameStamp = (a: Stamp | null, b: Stamp | null) =>
  Boolean(a && b) && a!.size === b!.size && a!.mtimeMs === b!.mtimeMs;

/**
 * The original of a copied file: the copy, what each was when last looked
 * at, and what was copied (null when that could not be read back).
 */
export type LeftOriginal = { target: string; source: Stamp; copy: Stamp; sha256: string | null };

/**
 * Remove the original of a file that was copied to another disk, once the
 * document is recorded at the copy. It is looked at again first: saved since
 * it was copied, what it says now is taken across before it goes, and one
 * that is still changing, or cannot be removed, is left for the next look.
 *
 *   gone  removed, or no longer there
 *   left  still there; to be tried again
 *   kept  still there, and to stay: it was saved since, and the copy is no
 *         longer the file that was made of it, so nothing is written there
 */
export async function removeOriginal(from: string, left: LeftOriginal): Promise<"gone" | "left" | "kept"> {
  const seen = await fileStamp(from);
  if (!seen) return (await presence(from)) === "gone" ? "gone" : "left";
  // By what it says, not by its size and time: a save can leave both as
  // they were (the same length, on a disk that keeps time to two seconds).
  const says = await hashFile(from).catch(() => null);
  if (!says) return "left";
  // The copy is what the person has once the original is gone: it is read
  // too. Gone, the original is all there is and stays. Saved since it was
  // made, it is no longer a copy, and nothing is written over it.
  const copied = await hashFile(left.target).catch(() => null);
  if (!copied) return (await presence(left.target)) === "gone" ? "kept" : "left";
  if (copied !== says) {
    const asCopied = left.sha256 ? copied === left.sha256 : sameStamp(await fileStamp(left.target), left.copy);
    if (!asCopied) return "kept";
    try {
      await fs.copyFile(from, left.target);
    } catch {
      return "left";
    }
    left.source = seen;
    left.copy = (await fileStamp(left.target)) ?? left.copy;
    left.sha256 = await hashFile(left.target).catch(() => null);
    // Saved again while it was being copied: looked at again next time.
    if (left.sha256 !== says) return "left";
  }
  // Looked at once more, as late as can be: still what was copied?
  if (!sameStamp(await fileStamp(from), seen)) return "left";
  try {
    await fs.unlink(from);
    return "gone";
  } catch {
    return "left";
  }
}

export type ReconcileResult = {
  /** The folder itself is not there (moved, renamed, or its disk is not connected). */
  rootMissing: boolean;
  added: number;
  changed: number;
  moved: number;
  removed: number;
  placed: number;
  /** Folders found on disk, or gone from it. */
  folders: number;
  /** Something is still waiting out its grace period: look again soon. */
  again: boolean;
};

export async function reconcileFolder(
  root: string,
  store: Store,
  options: ReconcileOptions,
): Promise<ReconcileResult> {
  const result: ReconcileResult = {
    rootMissing: false,
    added: 0,
    changed: 0,
    moved: 0,
    removed: 0,
    placed: 0,
    folders: 0,
    again: false,
  };
  if (!(await isDirectory(root))) {
    result.rootMissing = true;
    return result;
  }

  // Two paths are one file when the disk says so: "A.pdf" and "a.pdf" are
  // one file on most Mac and Windows disks, and two on a disk that tells
  // capitals apart. (Choosing a free name stays careful either way: a name
  // is never made that differs from another only in its capitals.)
  const folds = await foldsCase(root);
  const key = (file: string) =>
    folds ? nameKey(path.resolve(file)) : path.resolve(file).normalize("NFC");

  // Originals left in this folder when their files were fetched to another
  // disk: removed now if they can be, before the folder is read.
  for (const [from, left] of options.leftOriginals ?? []) {
    if (isUnder(from, root) && (await removeOriginal(from, left)) !== "left") options.leftOriginals!.delete(from);
  }

  const folders = await store.folders();
  const documents = await store.documents();
  const folderById = new Map(folders.map((folder) => [folder.id, folder]));

  // ---- Folders made, renamed or moved in the app --------------------------

  const depthOf = (folder: FolderRow): number => {
    let depth = 0;
    for (let at: FolderRow | undefined = folder; at?.parentId; at = folderById.get(at.parentId)) {
      depth += 1;
      if (depth > 64) break;
    }
    return depth;
  };
  const dirOf = (folderId: string | null): string | null => {
    if (!folderId) return root;
    return folderById.get(folderId)?.localPath ?? null;
  };
  const takenIn = async (dir: string) => {
    const names = await fs.readdir(dir).catch(() => [] as string[]);
    return new Set(names.map(nameKey));
  };

  for (const folder of [...folders].sort((a, b) => depthOf(a) - depthOf(b))) {
    const parent = dirOf(folder.parentId);
    if (!parent) continue; // Its parent could not be placed; next pass.
    const expected = path.join(parent, safeName(folder.name, "Untitled folder"));
    // Compared as Mike would write them, so a folder whose name on disk has a
    // character Mike would not use is left exactly as the person named it.
    if (
      folder.localPath &&
      key(path.dirname(folder.localPath)) === key(parent) &&
      sameName(path.basename(folder.localPath), folder.name, folds)
    ) {
      continue;
    }

    if (!folder.localPath) {
      // Made in the app. A folder already there under that name is the same one.
      await fs.mkdir(expected, { recursive: true });
      folder.localPath = expected;
      await store.setFolderPath(folder.id, expected);
      continue;
    }
    if (!(await isDirectory(folder.localPath))) continue; // Changed on disk; settled below.

    // Renamed or moved in the app: do the same to the folder on disk.
    const from = folder.localPath;
    // Its own name is not in its way. Without this a folder that was given
    // "Final (2)" because "Final" is taken would be renamed again on every
    // pass, to "Final (3)" and back.
    const beside = key(path.dirname(from)) === key(parent);
    const name = freeNameAmong(
      path.basename(expected),
      await fs.readdir(parent).catch(() => [] as string[]),
      beside ? path.basename(from) : null,
    );
    const target = path.join(parent, name);
    if (key(target) === key(from)) continue;
    try {
      await fs.rename(from, target);
    } catch {
      continue;
    }
    // Everything inside came with it.
    const moved = (previous: string) => path.join(target, path.relative(from, previous));
    for (const other of folders) {
      if (other.localPath && isUnder(other.localPath, from)) {
        other.localPath = moved(other.localPath);
        await store.setFolderPath(other.id, other.localPath);
      }
    }
    for (const document of documents) {
      if (document.localPath && isUnder(document.localPath, from)) {
        const next = moved(document.localPath);
        await store.moveDocument(document, {
          localPath: next,
          size: document.size ?? 0,
          mtimeMs: document.mtimeMs ?? 0,
          folderId: document.folderId,
          filename: document.filename,
        });
        document.localPath = next;
      }
    }
  }

  // ---- What is on disk ------------------------------------------------------

  const scan = await scanFolder(root);

  // Subfolders found on disk that the app does not list yet.
  const folderByPath = new Map<string, FolderRow>();
  for (const folder of folders) if (folder.localPath) folderByPath.set(key(folder.localPath), folder);
  const folderIdFor = (dir: string): string | null | undefined => {
    if (key(dir) === key(root)) return null;
    return folderByPath.get(key(dir))?.id;
  };
  for (const dir of scan.dirs) {
    if (folderByPath.has(key(dir))) continue;
    const parentId = folderIdFor(path.dirname(dir));
    if (parentId === undefined) continue;
    const created = await store.createFolder({ name: path.basename(dir), parentId, localPath: dir });
    result.folders += 1;
    folders.push(created);
    folderById.set(created.id, created);
    folderByPath.set(key(dir), created);
  }

  const onDisk = new Map<string, ScannedFile>();
  for (const file of scan.files) onDisk.set(key(file.path), file);
  const claimed = new Set<string>();
  const lost: DocumentRow[] = [];
  // Not seen is not the same as gone: a folder that could not be read says
  // nothing of what is in it, and its documents stay as they are.
  const unread = (file: string) => scan.unread.some((place) => isUnder(file, place));

  // ---- Documents the app already has on disk --------------------------------

  for (const document of documents) {
    if (!document.localPath) continue;
    let file = onDisk.get(key(document.localPath));
    if (!file) {
      if (!unread(document.localPath)) lost.push(document);
      continue;
    }
    claimed.add(key(file.path));

    // Renamed or moved in the app: do the same to the file.
    // Compared as Mike would write the name, so a file whose name has a
    // character Mike would not use is never renamed for that alone.
    const dir = dirOf(document.folderId);
    const renamed = !sameName(file.name, document.filename, folds);
    const wanted =
      dir && (renamed || key(dir) !== key(file.dir))
        ? path.join(dir, renamed ? safeName(document.filename, "Untitled document") : file.name)
        : null;
    if (wanted && key(wanted) !== key(file.path) && sameType(wanted, file.path)) {
      // Its own name is not in its way: renamed only in its capitals, on a
      // disk that tells them apart, it takes the new spelling and no number.
      const name = freeNameAmong(
        path.basename(wanted),
        await fs.readdir(path.dirname(wanted)).catch(() => [] as string[]),
        key(path.dirname(wanted)) === key(file.dir) ? file.name : null,
      );
      const target = path.join(path.dirname(wanted), name);
      try {
        await fs.mkdir(path.dirname(target), { recursive: true });
        await moveFile(file.path, target);
        file = { ...file, path: target, dir: path.dirname(target), name };
        claimed.add(key(target));
        // Recorded under the size and time the app already held. If the file
        // was edited on disk as well, before this pass, the check below still
        // sees that it differs and reads what it now says.
        await store.moveDocument(document, {
          localPath: target,
          size: document.size ?? file.size,
          mtimeMs: document.mtimeMs ?? file.mtimeMs,
          folderId: document.folderId,
          filename: name,
        });
        document.localPath = target;
        document.filename = name;
        result.moved += 1;
      } catch {
        // Left where it is; tried again on the next pass.
      }
    }

    // Edited on disk: the same document, with what the file now says.
    if (file.size !== document.size || file.mtimeMs !== document.mtimeMs) {
      const place = { localPath: file.path, size: file.size, mtimeMs: file.mtimeMs };
      const sha256 = await hashFile(file.path).catch(() => null);
      if (!sha256) continue; // Being written, or locked: the next pass reads it.
      if (sha256 === document.sha256) {
        // Saved without a change, or saved by Mike itself.
        await store.stampChanged(document, place);
      } else {
        await store.contentsChanged(document, { ...place, sha256 });
        result.changed += 1;
      }
    }
  }

  // ---- Files the app does not have: moved here, or new ----------------------

  const lostBySize = new Map<number, DocumentRow[]>();
  for (const document of lost) {
    if (document.size === null) continue;
    lostBySize.set(document.size, [...(lostBySize.get(document.size) ?? []), document]);
  }
  const found = new Set<string>();
  // Asked once, and after this folder's own documents were read: a document
  // that left this folder in between is then in one list or the other.
  let elsewhere: Set<string> | null = null;

  for (const file of scan.files) {
    if (claimed.has(key(file.path))) continue;
    const folderId = folderIdFor(file.dir);
    if (folderId === undefined) continue;
    elsewhere ??= new Set(((await options.heldElsewhere?.()) ?? []).map(key));
    // Another folder's document, on its way there: not a new one here.
    if (elsewhere.has(key(file.path))) continue;
    // The original of a file that is another folder's by now, not yet removed.
    if ([...(options.leftOriginals?.keys() ?? [])].some((left) => key(left) === key(file.path))) continue;

    // A file with the contents of a document whose own file has gone is that
    // document, renamed or moved. Only files of the same size are read.
    const candidates = (lostBySize.get(file.size) ?? []).filter(
      (document) => !found.has(document.id) && sameType(document.localPath!, file.path),
    );
    let sha256: string | null = null;
    if (candidates.length > 0) {
      sha256 = await hashFile(file.path).catch(() => null);
      const match = sha256 ? candidates.find((document) => document.sha256 === sha256) : undefined;
      if (match) {
        found.add(match.id);
        options.missing.delete(match.id);
        await store.moveDocument(match, {
          localPath: file.path,
          size: file.size,
          mtimeMs: file.mtimeMs,
          folderId,
          filename: file.name,
        });
        result.moved += 1;
        continue;
      }
    }

    sha256 ??= await hashFile(file.path).catch(() => null);
    if (!sha256) continue;
    await store.createDocument({
      localPath: file.path,
      size: file.size,
      mtimeMs: file.mtimeMs,
      folderId,
      filename: file.name,
      type: file.type,
      sha256,
    });
    result.added += 1;
  }

  /**
   * Fetch a document's file from another of Mike's folders into this one.
   * False when it could not be done now; the next pass tries again.
   */
  const bringIn = async (document: DocumentRow): Promise<boolean> => {
    const from = document.localPath!;
    const dir = dirOf(document.folderId);
    if (!dir) return false;
    try {
      await fs.mkdir(dir, { recursive: true });
      const names = await takenIn(dir);
      const name = freeName(path.basename(from), (candidate) => names.has(nameKey(candidate)));
      const target = path.join(dir, name);
      const source = await fileStamp(from);
      if (!source) return false;
      // On another disk the file cannot be moved, only copied; the original
      // is removed once the document is recorded at the copy.
      const copied = await moveFile(from, target).then(
        () => false,
        async (error: NodeJS.ErrnoException) => {
          if (error?.code !== "EXDEV") throw error;
          await fs.copyFile(from, target, fs.constants.COPYFILE_EXCL);
          return true;
        },
      );
      const stamp = await fileStamp(target);
      try {
        // Under the size and time the app already held, so that an edit made
        // on disk before this is still seen and read by the next pass.
        await store.moveDocument(document, {
          localPath: target,
          size: document.size ?? stamp?.size ?? 0,
          mtimeMs: document.mtimeMs ?? stamp?.mtimeMs ?? 0,
          folderId: document.folderId,
          filename: name === path.basename(from) ? document.filename : name,
        });
      } catch {
        // The document could not be told, or not all of it was written (its
        // place, and then its name). The file goes back where it was and the
        // record is made to say so, and the next pass brings it again. Left
        // at a place its record does not give, it would be known again only
        // by its contents, and one edited on disk since would be taken for a
        // new document and this one for deleted.
        const back = copied
          ? // The copy is this pass's own, made a moment ago under a free name.
            await fs.unlink(target).then(
              () => true,
              () => false,
            )
          : await moveFile(target, from).then(
              () => true,
              () => false,
            );
        // If that cannot be written either, nothing of the move was: the
        // record still says where the file was, which is where it is.
        if (back) await store.fileStayed(document).catch(() => {});
        return false;
      }
      document.localPath = target;
      if (copied && stamp) {
        const left: LeftOriginal = {
          target,
          source,
          copy: stamp,
          sha256: await hashFile(target).catch(() => null),
        };
        const outcome = await removeOriginal(from, left);
        // Not removed now (open in another program): remembered, so that
        // the folder it is in does not take it for a new document, and
        // removes it when it can.
        if (outcome === "left") options.leftOriginals?.set(from, left);
      }
      return true;
    } catch {
      return false;
    }
  };

  // ---- Documents whose files are gone ---------------------------------------

  for (const document of lost) {
    if (found.has(document.id)) continue;
    // Look once more: the scan may have run in the instant a program was
    // swapping its saved file into place.
    const there = await presence(document.localPath!);
    if (there === "file") {
      options.missing.delete(document.id);
      if (!isUnder(document.localPath!, root) && options.keptByMike?.(document.localPath!)) {
        // Its file is in another of Mike's folders: the document was moved
        // to this one in the app (a Library document added to a project).
        // The file follows it, as a file moved within the folder would.
        if (await bringIn(document)) result.moved += 1;
        else result.again = true;
        continue;
      }
      result.again = true;
      continue;
    }
    // The disk could not be asked. That is no reason to remove anything.
    if (there === "unknown") {
      options.missing.delete(document.id);
      continue;
    }
    const since = options.missing.get(document.id);
    if (since === undefined) {
      options.missing.set(document.id, options.now);
      result.again = true;
      continue;
    }
    if (options.now - since < options.graceMs) {
      result.again = true;
      continue;
    }
    options.missing.delete(document.id);
    await store.deleteDocument(document);
    result.removed += 1;
  }
  for (const id of [...options.missing.keys()]) {
    if (!lost.some((document) => document.id === id)) options.missing.delete(id);
  }

  // ---- Documents added in the app -------------------------------------------

  for (const document of documents) {
    if (document.localPath) continue;
    const dir = dirOf(document.folderId);
    if (!dir) continue;
    const wanted = safeName(document.filename, "Untitled document");
    if (!documentTypeOf(wanted)) continue;
    await fs.mkdir(dir, { recursive: true });
    const names = await takenIn(dir);
    const name = freeName(wanted, (candidate) => names.has(nameKey(candidate)));
    const place = await store.placeDocument(document, path.join(dir, name), name);
    if (place) result.placed += 1;
  }

  // ---- Folders removed on disk ----------------------------------------------

  const remaining = new Set(
    (await store.documents()).map((document) => document.folderId).filter(Boolean) as string[],
  );
  const parents = new Set(folders.map((folder) => folder.parentId).filter(Boolean) as string[]);
  for (const folder of [...folders].sort((a, b) => depthOf(b) - depthOf(a))) {
    if (!folder.localPath) continue;
    const there = await presence(folder.localPath);
    if (there === "folder" || there === "unknown") continue;
    if (remaining.has(folder.id) || parents.has(folder.id)) continue;
    await store.deleteFolder(folder.id);
    result.folders += 1;
    // Its own parent may now be empty too.
    if (folder.parentId && !folders.some((other) => other.id !== folder.id && other.parentId === folder.parentId)) {
      parents.delete(folder.parentId);
    }
    folders.splice(folders.indexOf(folder), 1);
  }

  return result;
}

/**
 * Move a file to a name that was free when it was chosen, and not onto
 * another file: the name is looked at once more just before the move.
 *
 * It is a rename, and nothing cleverer. Giving the file its new name as a
 * second (hard) link and then removing the first would refuse a taken name
 * outright, but to a program that has the document open, and to whatever
 * watches the folder, that is one file deleted and another made, where a
 * rename is a file that moved and is followed. What is left is the instant
 * between the look and the rename.
 */
export async function moveFile(from: string, to: string): Promise<void> {
  if ((await presence(to)) !== "gone") throw new Error("local files: the name is taken");
  await fs.rename(from, to);
}

function isUnder(child: string, parent: string): boolean {
  return isInside(child, parent);
}

/**
 * Whether a name on disk is the name the app has, as Mike would write it.
 * On a disk that takes "Lease.pdf" and "LEASE.pdf" for one name they are the
 * same; on one that tells them apart, a rename that changes only the
 * capitals is a rename.
 */
function sameName(onDisk: string, inApp: string, folds: boolean): boolean {
  return folds
    ? nameKey(safeName(onDisk)) === nameKey(safeName(inApp))
    : safeName(onDisk).normalize("NFC") === safeName(inApp).normalize("NFC");
}

function sameType(a: string, b: string): boolean {
  return documentTypeOf(a) === documentTypeOf(b);
}
