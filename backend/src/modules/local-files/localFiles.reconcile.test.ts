import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  moveFile,
  reconcileFolder,
  removeOriginal,
  type DocumentRow,
  type FilePlace,
  type FolderRow,
  type LeftOriginal,
  type Store,
} from "./localFiles.reconcile";
import { fileStamp, foldsCase, hashFile } from "./localFiles.scan";

/**
 * The app's side, held in memory. Bytes of a document that is only in the
 * app (just added) are kept in `pending` until the pass puts them on disk.
 */
class MemoryStore implements Store {
  folderRows: FolderRow[] = [];
  documentRows: DocumentRow[] = [];
  pending = new Map<string, string>();
  events: string[] = [];

  async folders() {
    return this.folderRows.map((row) => ({ ...row }));
  }
  async documents() {
    return this.documentRows.map((row) => ({ ...row }));
  }
  private row(id: string) {
    return this.documentRows.find((row) => row.id === id)!;
  }
  async createFolder(folder: { name: string; parentId: string | null; localPath: string }) {
    const row = { id: randomUUID(), ...folder };
    this.folderRows.push(row);
    this.events.push(`folder+ ${folder.name}`);
    return { ...row };
  }
  async setFolderPath(id: string, localPath: string) {
    this.folderRows.find((row) => row.id === id)!.localPath = localPath;
  }
  async deleteFolder(id: string) {
    const row = this.folderRows.find((item) => item.id === id)!;
    this.events.push(`folder- ${row.name}`);
    this.folderRows = this.folderRows.filter((item) => item.id !== id);
  }
  async createDocument(file: FilePlace & { folderId: string | null; filename: string; type: string; sha256: string }) {
    this.documentRows.push({
      id: randomUUID(),
      folderId: file.folderId,
      filename: file.filename,
      localPath: file.localPath,
      size: file.size,
      mtimeMs: file.mtimeMs,
      sha256: file.sha256,
    });
    this.events.push(`document+ ${file.filename}`);
  }
  async placeDocument(document: DocumentRow, target: string, filename: string) {
    const bytes = this.pending.get(document.id);
    if (bytes === undefined) return null;
    await fs.writeFile(target, bytes, { flag: "wx" });
    const stamp = (await fileStamp(target))!;
    Object.assign(this.row(document.id), { localPath: target, filename, ...stamp, sha256: await hashFile(target) });
    this.pending.delete(document.id);
    this.events.push(`placed ${filename}`);
    return { localPath: target, ...stamp };
  }
  async moveDocument(document: DocumentRow, place: FilePlace & { folderId: string | null; filename: string }) {
    Object.assign(this.row(document.id), place);
    this.events.push(`moved ${place.filename}`);
  }
  async fileStayed(document: DocumentRow) {
    Object.assign(this.row(document.id), {
      localPath: document.localPath,
      size: document.size,
      mtimeMs: document.mtimeMs,
      filename: document.filename,
    });
    this.events.push(`stayed ${document.filename}`);
  }
  async contentsChanged(document: DocumentRow, place: FilePlace & { sha256: string }) {
    Object.assign(this.row(document.id), place);
    this.events.push(`changed ${document.filename}`);
  }
  async stampChanged(document: DocumentRow, place: FilePlace) {
    Object.assign(this.row(document.id), place);
  }
  async deleteDocument(document: DocumentRow) {
    this.documentRows = this.documentRows.filter((row) => row.id !== document.id);
    this.events.push(`document- ${document.filename}`);
  }
  addInApp(filename: string, bytes: string, folderId: string | null = null) {
    const id = randomUUID();
    this.documentRows.push({ id, folderId, filename, localPath: null, size: null, mtimeMs: null, sha256: null });
    this.pending.set(id, bytes);
    return id;
  }
  names() {
    return this.documentRows.map((row) => row.filename).sort();
  }
}

let root: string;
let store: MemoryStore;
let missing: Map<string, number>;
let now: number;

/** One pass. Time moves on by a second each time unless told otherwise. */
async function pass(advanceMs = 1000) {
  now += advanceMs;
  return reconcileFolder(root, store, { missing, graceMs: 2000, now });
}
const write = async (relative: string, contents: string) => {
  const file = path.join(root, relative);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, contents);
  return file;
};
const tree = async () => {
  const out: string[] = [];
  const walk = async (dir: string) => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        out.push(path.relative(root, full) + "/");
        await walk(full);
      } else out.push(path.relative(root, full));
    }
  };
  await walk(root);
  return out.sort();
};

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "mike-reconcile-"));
  store = new MemoryStore();
  missing = new Map();
  now = 1_000_000;
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe("what is on disk shows in the app", () => {
  it("lists documents and their folders, and leaves everything else alone", async () => {
    await write("Lease.pdf", "lease");
    await write("Contracts/NDA.docx", "nda");
    await write("Contracts/Signed/NDA signed.pdf", "signed");
    await write("Contracts/photo.jpg", "not a document");
    await write(".DS_Store", "hidden");
    await write("~$NDA.docx", "word lock");
    const before = await tree();

    const result = await pass();

    expect(result.added).toBe(3);
    expect(store.names()).toEqual(["Lease.pdf", "NDA signed.pdf", "NDA.docx"]);
    expect(store.folderRows.map((row) => row.name).sort()).toEqual(["Contracts", "Signed"]);
    const signed = store.folderRows.find((row) => row.name === "Signed")!;
    expect(signed.parentId).toBe(store.folderRows.find((row) => row.name === "Contracts")!.id);
    expect(store.documentRows.find((row) => row.filename === "NDA signed.pdf")!.folderId).toBe(signed.id);
    // Reading a folder changes nothing in it.
    expect(await tree()).toEqual(before);
    // And a second look finds nothing to do.
    store.events = [];
    expect(await pass()).toMatchObject({ added: 0, changed: 0, moved: 0, removed: 0, placed: 0 });
    expect(store.events).toEqual([]);
  });

  it("keeps the same document when its file is edited", async () => {
    const file = await write("Lease.docx", "first draft");
    await pass();
    const id = store.documentRows[0].id;

    await fs.writeFile(file, "second draft, longer");
    const result = await pass();

    expect(result).toMatchObject({ added: 0, changed: 1, removed: 0 });
    expect(store.documentRows).toHaveLength(1);
    expect(store.documentRows[0].id).toBe(id);
    expect(store.documentRows[0].sha256).toBe(await hashFile(file));
    expect(await tree()).toEqual(["Lease.docx"]);
  });

  it("does not call a file changed when it was saved with the same contents", async () => {
    const file = await write("Lease.docx", "same");
    await pass();
    await fs.utimes(file, new Date(), new Date(Date.now() + 60_000));

    const result = await pass();

    expect(result.changed).toBe(0);
    expect(store.events.filter((event) => event.startsWith("changed"))).toEqual([]);
    expect(store.documentRows[0].mtimeMs).toBe((await fileStamp(file))!.mtimeMs);
  });

  it("keeps the same document when its file is renamed or moved", async () => {
    await write("Lease.docx", "the lease");
    await write("Other.docx", "another");
    await pass();
    const id = store.documentRows.find((row) => row.filename === "Lease.docx")!.id;

    await fs.mkdir(path.join(root, "Signed"));
    await fs.rename(path.join(root, "Lease.docx"), path.join(root, "Signed", "Lease (signed).docx"));
    const result = await pass();

    expect(result).toMatchObject({ added: 0, moved: 1, removed: 0 });
    const moved = store.documentRows.find((row) => row.id === id)!;
    expect(moved.filename).toBe("Lease (signed).docx");
    expect(moved.folderId).toBe(store.folderRows.find((row) => row.name === "Signed")!.id);
    expect(store.documentRows).toHaveLength(2);
  });

  it("follows a renamed folder without losing the documents in it", async () => {
    await write("Drafts/A.docx", "a");
    await write("Drafts/B.docx", "b");
    await pass();
    const ids = store.documentRows.map((row) => row.id).sort();

    await fs.rename(path.join(root, "Drafts"), path.join(root, "Final"));
    await pass();
    await pass(3000);

    expect(store.documentRows.map((row) => row.id).sort()).toEqual(ids);
    expect(store.folderRows.map((row) => row.name)).toEqual(["Final"]);
    expect(store.documentRows.every((row) => row.folderId === store.folderRows[0].id)).toBe(true);
  });

  it("removes a document only once its file has stayed gone", async () => {
    const file = await write("Lease.docx", "the lease");
    await pass();

    await fs.rm(file);
    const first = await pass();
    expect(first).toMatchObject({ removed: 0, again: true });
    expect(store.documentRows).toHaveLength(1);

    // Still inside the wait.
    expect((await pass(500)).removed).toBe(0);
    const later = await pass(2000);
    expect(later.removed).toBe(1);
    expect(store.documentRows).toHaveLength(0);
  });

  it("keeps the document when a program saves by replacing the file", async () => {
    const file = await write("Lease.docx", "before");
    await pass();
    const id = store.documentRows[0].id;

    // Word's save: the file is away for a moment, then a new one has its name.
    await fs.rm(file);
    await pass();
    await fs.writeFile(file, "after the save");
    const result = await pass(5000);

    expect(result).toMatchObject({ removed: 0, added: 0, changed: 1 });
    expect(store.documentRows.map((row) => row.id)).toEqual([id]);
    expect(missing.size).toBe(0);
  });

  it("says the folder is missing instead of removing what was in it", async () => {
    await write("Lease.docx", "the lease");
    await pass();
    await fs.rm(root, { recursive: true });

    const result = await pass(10_000);

    expect(result.rootMissing).toBe(true);
    expect(store.documentRows).toHaveLength(1);
    await fs.mkdir(root, { recursive: true });
  });

  // A folder Mike may not read (no permission, a disk that answered with an
  // error) says nothing of what is in it. Its documents were not seen, which
  // is not the same as their files being gone.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "keeps the documents of a folder it cannot read",
    async () => {
      await write("Open.pdf", "open");
      await write("Locked/Deed.pdf", "deed");
      await pass();
      const locked = path.join(root, "Locked");

      for (const mode of [0o000, 0o600, 0o100]) {
        await fs.chmod(locked, mode);
        try {
          await pass();
          const later = await pass(5000);
          expect(later.removed).toBe(0);
          expect(later.again).toBe(false);
          expect(store.names()).toEqual(["Deed.pdf", "Open.pdf"]);
          expect(store.folderRows.map((row) => row.name)).toEqual(["Locked"]);
        } finally {
          await fs.chmod(locked, 0o755);
        }
      }

      // Readable again, and really deleted: now it goes.
      await fs.rm(path.join(locked, "Deed.pdf"));
      await pass();
      expect((await pass(5000)).removed).toBe(1);
      expect(store.names()).toEqual(["Open.pdf"]);
    },
  );

  it("lists a file once when a link in the folder leads to it as well", async () => {
    await write("Actual/A.pdf", "a");
    await write("B.pdf", "b");
    await fs.symlink(path.join(root, "Actual"), path.join(root, "Alias"), "dir");
    await fs.symlink(path.join(root, "B.pdf"), path.join(root, "B again.pdf"), "file");

    await pass();
    await pass();

    expect(store.names()).toEqual(["A.pdf", "B.pdf"]);
    expect(store.folderRows.map((row) => row.name)).toEqual(["Actual"]);
  });

  it("takes two names that differ only in capitals for two files where the disk does", async () => {
    await write("Lease.pdf", "one");
    await write("lease.pdf", "two, and longer");
    const one = (await fs.readdir(root)).length === 1;
    expect(await foldsCase(root)).toBe(one);
    if (one) return; // A Mac's or Windows' usual disk: there is one file.

    await pass();
    expect(store.names()).toEqual(["Lease.pdf", "lease.pdf"]);
    expect(new Set(store.documentRows.map((row) => row.sha256)).size).toBe(2);

    await fs.rm(path.join(root, "lease.pdf"));
    await pass();
    await pass(5000);
    expect(store.names()).toEqual(["Lease.pdf"]);
  });

  // The Mike folder was moved and the records followed, but this run was
  // started on the old place (where the folder is could not be written
  // down). The files are where the records say: nothing is removed.
  it("removes nothing whose file is where its record says, outside this folder", async () => {
    await write("Lease.pdf", "the lease");
    await pass();
    const elsewhere = await fs.mkdtemp(path.join(os.tmpdir(), "mike-elsewhere-"));
    try {
      await fs.rename(path.join(root, "Lease.pdf"), path.join(elsewhere, "Lease.pdf"));
      store.documentRows[0].localPath = path.join(elsewhere, "Lease.pdf");

      expect((await pass()).removed).toBe(0);
      expect((await pass(5000)).removed).toBe(0);
      expect(store.names()).toEqual(["Lease.pdf"]);
      expect(await fs.readdir(elsewhere)).toEqual(["Lease.pdf"]);
    } finally {
      await fs.rm(elsewhere, { recursive: true, force: true });
    }
  });

  // The folder can be on a volume set up unlike its parent's. A link beside
  // the folder, under its name in other capitals, stands in here for a parent
  // that takes the two names for one.
  it("asks the folder itself, not the one it is in, whether capitals are told apart", async () => {
    const flipped = [...path.basename(root)]
      .map((letter) => (letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase()))
      .join("");
    const beside = path.join(path.dirname(root), flipped);
    // Something answers to that name already: another entry, or the folder
    // itself on a disk that folds case, where there is nothing to stand in for.
    if (flipped === path.basename(root) || (await fs.lstat(beside).catch(() => null))) return;
    await fs.symlink(root, beside, "dir");
    try {
      expect(await foldsCase(root)).toBe(true); // Nothing inside to ask with: the parent's answer.
      await write("Lease.pdf", "one");
      expect(await foldsCase(root)).toBe(false);
    } finally {
      await fs.rm(beside, { force: true });
    }
  });

  // Two names of one file (a hard link) are two entries, not one file that
  // answers to both spellings.
  it("does not take two names of one file for a disk that folds capitals", async () => {
    await write("0Probe.pdf", "one");
    const twin = path.join(root, "0pROBE.PDF");
    if (await fs.lstat(twin).catch(() => null)) return; // The disk folds case itself.
    await fs.link(path.join(root, "0Probe.pdf"), twin);
    expect(await foldsCase(root)).toBe(false);
  });

  it("says when a folder was made or removed on disk and nothing else changed", async () => {
    await fs.mkdir(path.join(root, "Empty"));
    expect((await pass()).folders).toBe(1);
    expect((await pass()).folders).toBe(0);
    await fs.rmdir(path.join(root, "Empty"));
    expect((await pass()).folders).toBe(1);
    expect(store.folderRows).toEqual([]);
  });

  // Windows has no such names to make the fixture of.
  it.skipIf(process.platform === "win32")("never renames a file for a character Mike itself would not use", async () => {
    await write('Smith "final" draft?.docx', "odd name");
    await write("Board: minutes/Minutes.pdf", "minutes");
    const before = await tree();

    await pass();
    await pass();

    expect(await tree()).toEqual(before);
    expect(store.names()).toEqual(["Minutes.pdf", 'Smith "final" draft?.docx']);
  });
});

describe("what is done in the app shows on disk", () => {
  it("puts an added document in the folder under its own name", async () => {
    store.addInApp("Lease.pdf", "added in Mike");

    const result = await pass();

    expect(result.placed).toBe(1);
    expect(await fs.readFile(path.join(root, "Lease.pdf"), "utf8")).toBe("added in Mike");
    // Mike's own file is not then taken for a new or changed one.
    store.events = [];
    expect(await pass()).toMatchObject({ added: 0, changed: 0, placed: 0 });
    expect(store.events).toEqual([]);
    expect(store.documentRows).toHaveLength(1);
  });

  it("numbers the name when one is taken", async () => {
    await write("Lease.pdf", "already here");
    await pass();
    store.addInApp("Lease.pdf", "a second lease");
    store.addInApp("Lease.pdf", "a third lease");

    await pass();

    expect(await tree()).toEqual(["Lease (2).pdf", "Lease (3).pdf", "Lease.pdf"]);
    expect(store.names()).toEqual(["Lease (2).pdf", "Lease (3).pdf", "Lease.pdf"]);
    expect(await fs.readFile(path.join(root, "Lease.pdf"), "utf8")).toBe("already here");
  });

  it("makes a folder made in the app and puts its documents in it", async () => {
    const folder = { id: randomUUID(), name: "Contracts", parentId: null, localPath: null };
    store.folderRows.push(folder);
    store.addInApp("NDA.docx", "nda", folder.id);

    await pass();

    expect(await tree()).toEqual(["Contracts/", "Contracts/NDA.docx"]);
    expect(store.folderRows[0].localPath).toBe(path.join(root, "Contracts"));
  });

  it("renames the file when the document is renamed", async () => {
    await write("Lease.docx", "the lease");
    await pass();
    store.documentRows[0].filename = "Lease - 12 High Street.docx";

    const result = await pass();

    expect(result.moved).toBe(1);
    expect(await tree()).toEqual(["Lease - 12 High Street.docx"]);
    expect(store.documentRows).toHaveLength(1);
    expect((await pass()).moved).toBe(0);
  });

  // "Lease.pdf" and "LEASE.pdf" are one name to a disk that folds capitals,
  // and two to one that does not: there the file takes the new spelling.
  it("renames the file when only the capitals of the document's name changed", async () => {
    await write("Lease.pdf", "the lease");
    await pass();
    store.documentRows[0].filename = "LEASE.pdf";

    const result = await pass();

    if (await foldsCase(root)) {
      // One name: nothing to do, and nothing is numbered.
      expect(result.moved).toBe(0);
      expect(await tree()).toHaveLength(1);
      return;
    }
    expect(result.moved).toBe(1);
    expect(await tree()).toEqual(["LEASE.pdf"]);
    expect(store.documentRows).toHaveLength(1);
    expect(store.documentRows[0].localPath).toBe(path.join(root, "LEASE.pdf"));
    expect((await pass()).moved).toBe(0);
  });

  // Edited in Word and renamed in Mike before Mike looked again: both happen.
  it("reads a file that was edited on disk and renamed in the app in one go", async () => {
    const file = await write("Lease.docx", "the lease");
    await pass();
    const id = store.documentRows[0].id;
    await fs.writeFile(file, "the lease, with a longer second clause");
    await fs.utimes(file, new Date(), new Date(Date.now() + 5000));
    store.documentRows[0].filename = "Lease - signed.docx";

    const result = await pass();

    expect(result).toMatchObject({ moved: 1, changed: 1 });
    const row = store.documentRows[0];
    expect(row.id).toBe(id);
    expect(row.localPath).toBe(path.join(root, "Lease - signed.docx"));
    expect(row.sha256).toBe(await hashFile(row.localPath!));
    expect(await pass()).toMatchObject({ moved: 0, changed: 0 });
  });

  // The name was free when it was chosen; another program took it since.
  it("does not replace a file that has taken the name a move was going to", async () => {
    const from = await write("A.pdf", "a");
    const taken = await write("B.pdf", "someone else's");

    await expect(moveFile(from, taken)).rejects.toThrow();

    expect(await fs.readFile(taken, "utf8")).toBe("someone else's");
    expect(await fs.readFile(from, "utf8")).toBe("a");
    await moveFile(from, path.join(root, "C.pdf"));
    expect(await tree()).toEqual(["B.pdf", "C.pdf"]);
  });

  // A folder renamed to a name that something else has is numbered, once.
  it("leaves a folder alone once it has been given a numbered name", async () => {
    await write("Drafts/A.docx", "a");
    await write("Final/B.docx", "b");
    await pass();
    store.folderRows.find((row) => row.name === "Drafts")!.name = "Final";

    await pass();
    expect(await tree()).toEqual(["Final (2)/", "Final (2)/A.docx", "Final/", "Final/B.docx"]);
    await pass();
    await pass();

    expect(await tree()).toEqual(["Final (2)/", "Final (2)/A.docx", "Final/", "Final/B.docx"]);
    expect(store.documentRows).toHaveLength(2);
  });

  it("moves the file when the document is moved to another folder", async () => {
    await write("Lease.docx", "the lease");
    await write("Signed/Other.docx", "other");
    await pass();
    const signed = store.folderRows.find((row) => row.name === "Signed")!;
    store.documentRows.find((row) => row.filename === "Lease.docx")!.folderId = signed.id;

    await pass();

    expect(await tree()).toEqual(["Signed/", "Signed/Lease.docx", "Signed/Other.docx"]);
    expect(store.documentRows).toHaveLength(2);
  });

  it("renames the folder on disk when it is renamed in the app", async () => {
    await write("Drafts/A.docx", "a");
    await write("Drafts/Old/B.docx", "b");
    await pass();
    const ids = store.documentRows.map((row) => row.id).sort();
    store.folderRows.find((row) => row.name === "Drafts")!.name = "Final";

    await pass();
    const settled = await pass(5000);

    expect(await tree()).toEqual(["Final/", "Final/A.docx", "Final/Old/", "Final/Old/B.docx"]);
    expect(store.documentRows.map((row) => row.id).sort()).toEqual(ids);
    expect(store.folderRows.map((row) => row.name).sort()).toEqual(["Final", "Old"]);
    expect(settled).toMatchObject({ added: 0, removed: 0 });
  });
});

// A Library document added to a project is the project's from then on. Its
// file is still in the Library until the project's folder is next looked at.
describe("a document that was moved to another folder in the app", () => {
  let library: string;

  beforeEach(async () => {
    library = await fs.mkdtemp(path.join(os.tmpdir(), "mike-reconcile-library-"));
  });

  afterEach(async () => {
    await fs.rm(library, { recursive: true, force: true });
  });

  /** The project's folder is `root`; the document's file is in the Library. */
  async function movedInApp() {
    const file = path.join(library, "Lease.pdf");
    await fs.writeFile(file, "the lease");
    const stamp = (await fileStamp(file))!;
    const id = randomUUID();
    store.documentRows.push({
      id,
      folderId: null,
      filename: "Lease.pdf",
      localPath: file,
      ...stamp,
      sha256: await hashFile(file),
    });
    return { id, file };
  }
  const look = (dir: string, onto: MemoryStore, extra: Parameters<typeof reconcileFolder>[2]) => {
    now += 1000;
    return reconcileFolder(dir, onto, extra);
  };

  it("brings the file after it", async () => {
    const { id, file } = await movedInApp();
    const options = { missing, graceMs: 2000, now, keptByMike: (asked: string) => asked.startsWith(library) };

    const result = await look(root, store, options);

    expect(result.moved).toBe(1);
    expect(await fs.readdir(library)).toEqual([]);
    expect(await fs.readFile(path.join(root, "Lease.pdf"), "utf8")).toBe("the lease");
    expect(store.documentRows).toHaveLength(1);
    expect(store.documentRows[0]).toMatchObject({ id, localPath: path.join(root, "Lease.pdf") });
    expect(file).not.toBe(store.documentRows[0].localPath);
    // And that is the end of it.
    const again = await look(root, store, options);
    expect(again).toMatchObject({ moved: 0, added: 0, removed: 0, again: false });
  });

  it("gives it a name that is free in the folder it comes to", async () => {
    await write("Lease.pdf", "another lease, already here");
    await pass();
    await movedInApp();

    await look(root, store, { missing, graceMs: 2000, now, keptByMike: () => true });

    expect(await tree()).toEqual(["Lease (2).pdf", "Lease.pdf"]);
    expect(store.names()).toEqual(["Lease (2).pdf", "Lease.pdf"]);
    expect(await fs.readFile(path.join(root, "Lease.pdf"), "utf8")).toBe("another lease, already here");
  });

  // A file somewhere that is not Mike's (a Mike folder that was half moved)
  // is never fetched: the document waits for it where it is.
  it("leaves a file that is not in one of Mike's folders where it is", async () => {
    const { file } = await movedInApp();

    const result = await look(root, store, { missing, graceMs: 2000, now, keptByMike: () => false });

    expect(result).toMatchObject({ moved: 0, removed: 0, again: true });
    expect(await fs.readFile(file, "utf8")).toBe("the lease");
    expect(await tree()).toEqual([]);
  });

  // Seen from the Library, before the project has fetched it: the file is
  // not a document the Library lacks.
  it("is not listed a second time by the folder its file is still in", async () => {
    const { file } = await movedInApp();
    const libraryStore = new MemoryStore();

    const result = await look(library, libraryStore, {
      missing: new Map(),
      graceMs: 2000,
      now,
      heldElsewhere: async () => [file],
    });

    expect(result.added).toBe(0);
    expect(libraryStore.documentRows).toEqual([]);
    // Without that answer it is a file like any other.
    expect((await look(library, libraryStore, { missing: new Map(), graceMs: 2000, now })).added).toBe(1);
  });

  // The file was moved and the document could not be told. Left there, the
  // document would be known again only by its contents, and one edited on
  // disk since would be taken for a new document and this one for deleted.
  it("puts the file back when the document cannot be told where it is", async () => {
    const { id, file } = await movedInApp();
    // Edited in another program since the app last read it.
    await fs.writeFile(file, "the lease, as amended on disk");
    const options = { missing, graceMs: 2000, now, keptByMike: () => true };
    const record = store.moveDocument.bind(store);
    store.moveDocument = async () => {
      throw new Error("the database is away");
    };

    const result = await look(root, store, options);

    expect(result).toMatchObject({ moved: 0, added: 0, again: true });
    expect(await tree()).toEqual([]);
    expect(await fs.readFile(file, "utf8")).toBe("the lease, as amended on disk");
    expect(store.events).toContain("stayed Lease.pdf");
    expect(store.documentRows).toHaveLength(1);
    expect(store.documentRows[0]).toMatchObject({ id, localPath: file });

    // The next look brings it, as the same document.
    store.moveDocument = record;
    expect((await look(root, store, options)).moved).toBe(1);
    expect(store.documentRows).toHaveLength(1);
    expect(store.documentRows[0]).toMatchObject({ id, localPath: path.join(root, "Lease.pdf") });
    for (let n = 0; n < 4; n += 1) await look(root, store, options);
    expect(store.documentRows.map((row) => row.id)).toEqual([id]);
  });

  // Its place was written and something after it was not (its name): the
  // file goes back, and so does what was written, so that the two agree and
  // the next look does the whole of it.
  it("takes back what was written when not all of it could be", async () => {
    const { id, file } = await movedInApp();
    const options = { missing, graceMs: 2000, now, keptByMike: () => true };
    const record = store.moveDocument.bind(store);
    store.moveDocument = async (document, place) => {
      await record(document, place);
      throw new Error("the name could not be written");
    };

    expect(await look(root, store, options)).toMatchObject({ moved: 0, again: true });

    expect(await fs.readdir(library)).toEqual(["Lease.pdf"]);
    expect(await tree()).toEqual([]);
    expect(store.documentRows[0]).toMatchObject({ id, localPath: file });

    store.moveDocument = record;
    expect((await look(root, store, options)).moved).toBe(1);
    expect(store.documentRows.map((row) => row.localPath)).toEqual([path.join(root, "Lease.pdf")]);
  });

  describe("from another disk", () => {
    let spy: { mockRestore(): void };

    beforeEach(() => {
      const rename = fs.rename.bind(fs);
      spy = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
        if (String(from).startsWith(library)) throw Object.assign(new Error("cross-device link"), { code: "EXDEV" });
        return rename(from, to);
      });
    });

    afterEach(() => spy.mockRestore());

    it("copies the file and removes the original", async () => {
      const { id } = await movedInApp();
      const result = await look(root, store, { missing, graceMs: 2000, now, keptByMike: () => true });
      expect(result.moved).toBe(1);
      expect(await fs.readdir(library)).toEqual([]);
      expect(await fs.readFile(path.join(root, "Lease.pdf"), "utf8")).toBe("the lease");
      expect(store.documentRows[0]).toMatchObject({ id, localPath: path.join(root, "Lease.pdf") });
    });

    it("removes its copy, and keeps the original, when the document cannot be told", async () => {
      const { id, file } = await movedInApp();
      store.moveDocument = async () => {
        throw new Error("the database is away");
      };
      const result = await look(root, store, { missing, graceMs: 2000, now, keptByMike: () => true });
      expect(result).toMatchObject({ moved: 0, again: true });
      expect(await tree()).toEqual([]);
      expect(await fs.readFile(file, "utf8")).toBe("the lease");
      expect(store.documentRows[0]).toMatchObject({ id, localPath: file });
    });

    // Saved in another program between the copy and the removal of the
    // original: what it says now goes across, and is not removed unread.
    it("takes across what was saved while the document was being recorded", async () => {
      const { id, file } = await movedInApp();
      const record = store.moveDocument.bind(store);
      store.moveDocument = async (document, place) => {
        await fs.writeFile(file, "the lease, as amended this instant");
        await fs.utimes(file, new Date(), new Date(Date.now() + 5000));
        return record(document, place);
      };

      const result = await look(root, store, { missing, graceMs: 2000, now, keptByMike: () => true });

      expect(result.moved).toBe(1);
      expect(await fs.readFile(path.join(root, "Lease.pdf"), "utf8")).toBe("the lease, as amended this instant");
      expect(await fs.readdir(library)).toEqual([]);
      // The app still holds what it read before, so the next look reads the file again.
      store.moveDocument = record;
      expect((await look(root, store, { missing, graceMs: 2000, now, keptByMike: () => true })).changed).toBe(1);
      expect(store.documentRows.map((row) => row.id)).toEqual([id]);
    });

    // The same, by a save that left the file's length and its time as they
    // were (a disk that keeps time to two seconds): it is known by what it
    // says, and is not removed unread.
    it("takes across a save that changed neither the size nor the time", async () => {
      const { file } = await movedInApp();
      const before = await fs.stat(file);
      const record = store.moveDocument.bind(store);
      store.moveDocument = async (document, place) => {
        await fs.writeFile(file, "THE LEASE");
        await fs.utimes(file, before.atime, before.mtime);
        return record(document, place);
      };

      const result = await look(root, store, { missing, graceMs: 2000, now, keptByMike: () => true });

      expect(result.moved).toBe(1);
      expect((await fs.stat(path.join(root, "Lease.pdf"))).size).toBe(before.size);
      expect(await fs.readFile(path.join(root, "Lease.pdf"), "utf8")).toBe("THE LEASE");
      expect(await fs.readdir(library)).toEqual([]);
    });

    // Open in another program, which will not let it go: the original stays,
    // is not taken for a new document by the folder it is in, and is removed
    // when it can be.
    it("remembers an original it could not remove, and removes it later", async () => {
      const { file } = await movedInApp();
      const leftOriginals = new Map();
      const unlink = fs.unlink.bind(fs);
      const held = vi.spyOn(fs, "unlink").mockImplementation(async (target) => {
        if (String(target) === file) throw Object.assign(new Error("in use"), { code: "EBUSY" });
        return unlink(target);
      });
      const libraryStore = new MemoryStore();
      try {
        const result = await look(root, store, { missing, graceMs: 2000, now, keptByMike: () => true, leftOriginals });
        expect(result.moved).toBe(1);
        expect([...leftOriginals.keys()]).toEqual([file]);
        expect(await fs.readFile(file, "utf8")).toBe("the lease");

        const seen = await look(library, libraryStore, { missing: new Map(), graceMs: 2000, now, leftOriginals });
        expect(seen.added).toBe(0);
        expect(await fs.readdir(library)).toEqual(["Lease.pdf"]);
      } finally {
        held.mockRestore();
      }
      // Let go of: the next look at the folder it is in removes it.
      const after = await look(library, libraryStore, { missing: new Map(), graceMs: 2000, now, leftOriginals });
      expect(after.added).toBe(0);
      expect(leftOriginals.size).toBe(0);
      expect(await fs.readdir(library)).toEqual([]);
      expect(libraryStore.documentRows).toEqual([]);
      expect(await fs.readFile(path.join(root, "Lease.pdf"), "utf8")).toBe("the lease");
    });
  });
});

// The original of a file fetched from another disk goes only when the copy
// says what it says. The copy is read for that, not judged by size and time.
describe("the original of a file that was copied to another disk", () => {
  let dir: string;
  let from: string;
  let target: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "mike-original-"));
    from = path.join(dir, "Lease.pdf");
    target = path.join(dir, "copy", "Lease.pdf");
    await fs.mkdir(path.dirname(target));
    await fs.writeFile(from, "the lease");
    await fs.copyFile(from, target);
  });

  afterEach(() => fs.rm(dir, { recursive: true, force: true }));

  const copied = async (): Promise<LeftOriginal> => ({ target, sha256: await hashFile(target) });

  it("is removed when the copy says the same", async () => {
    expect(await removeOriginal(from, await copied())).toBe("gone");
    expect(await fs.readdir(dir)).toEqual(["copy"]);
    expect(await fs.readFile(target, "utf8")).toBe("the lease");
  });

  // Deleted since (by a program that syncs the folder, say): the original is
  // then the only one there is.
  it("stays when the copy is no longer there", async () => {
    const left = await copied();
    await fs.rm(target);
    expect(await removeOriginal(from, left)).toBe("kept");
    expect(await fs.readFile(from, "utf8")).toBe("the lease");
  });

  // Both saved since, the copy to the same length and the same time: what
  // the copy now says is not written over with what the original says.
  it("stays, and is not written over the copy, when both were saved since", async () => {
    const left = await copied();
    const was = await fs.stat(target);
    await fs.writeFile(target, "THE LEASE");
    await fs.utimes(target, was.atime, was.mtime);
    await fs.writeFile(from, "another lease altogether");

    expect(await removeOriginal(from, left)).toBe("kept");
    expect(await fs.readFile(target, "utf8")).toBe("THE LEASE");
    expect(await fs.readFile(from, "utf8")).toBe("another lease altogether");
  });

  // What was copied could not be read back when the copy was made, so a
  // copy that differs may have been saved since: its size and time do not say.
  it("stays, and is not written over the copy, when what was copied is not known", async () => {
    const left = { ...(await copied()), sha256: null };
    const was = await fs.stat(target);
    await fs.writeFile(target, "THE LEASE");
    await fs.utimes(target, was.atime, was.mtime);

    expect(await removeOriginal(from, left)).toBe("kept");
    expect(await fs.readFile(target, "utf8")).toBe("THE LEASE");
    expect(await fs.readFile(from, "utf8")).toBe("the lease");
  });

  // Nothing was saved since: the two say the same, and that is enough.
  it("is removed when what was copied is not known and the copy says the same", async () => {
    expect(await removeOriginal(from, { ...(await copied()), sha256: null })).toBe("gone");
    expect(await fs.readFile(target, "utf8")).toBe("the lease");
  });

  it("is left for later while the copy cannot be read", async () => {
    const left = await copied();
    await fs.rm(target);
    await fs.mkdir(target);
    expect(await removeOriginal(from, left)).toBe("left");
    expect(await fs.readFile(from, "utf8")).toBe("the lease");
  });
});
