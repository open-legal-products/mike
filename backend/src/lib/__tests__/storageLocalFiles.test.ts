import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs/promises";
import os from "os";
import path from "path";

// The desktop app keeps a document in a folder of the person's own. The key
// keeps working; the bytes are the file's.
async function loadStorage(root: string, localFiles = true) {
  vi.resetModules();
  process.env.STORAGE_DRIVER = "fs";
  process.env.STORAGE_FS_ROOT = root;
  process.env.DOWNLOAD_SIGNING_SECRET = "test-signing-secret";
  if (localFiles) process.env.MIKE_LOCAL_FILES = "1";
  else delete process.env.MIKE_LOCAL_FILES;
  delete process.env.R2_ENDPOINT_URL;
  delete process.env.R2_ACCESS_KEY_ID;
  delete process.env.R2_SECRET_ACCESS_KEY;
  return import("../storage.js");
}

const bytes = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;
const text = (buffer: ArrayBuffer | null) => (buffer ? Buffer.from(buffer).toString() : null);

let root: string;
let folder: string;

beforeEach(async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "mike-local-files-"));
  root = path.join(base, "store");
  folder = path.join(base, "Mike", "Library");
  await fs.mkdir(root, { recursive: true });
  await fs.mkdir(folder, { recursive: true });
});

afterEach(async () => {
  delete process.env.STORAGE_DRIVER;
  delete process.env.STORAGE_FS_ROOT;
  delete process.env.MIKE_LOCAL_FILES;
  await fs.rm(path.dirname(root), { recursive: true, force: true });
});

describe("files kept in the person's folders", () => {
  const key = "documents/u1/d1/source.docx";

  it("reads a linked key from the file it names", async () => {
    const storage = await loadStorage(root);
    const file = path.join(folder, "Lease.docx");
    await fs.writeFile(file, "the lease");

    await storage.linkLocalFile(key, file);

    expect(storage.localFilePath(key)).toBe(file);
    expect(text(await storage.downloadFile(key))).toBe("the lease");
    expect((await storage.headFile(key))?.size).toBe(9);
    const chunks: Buffer[] = [];
    for await (const chunk of storage.createFileReadStream(key)) chunks.push(chunk as Buffer);
    expect(Buffer.concat(chunks).toString()).toBe("the lease");
  });

  it("writes a linked key into the same file and leaves nothing beside it", async () => {
    const storage = await loadStorage(root);
    const file = path.join(folder, "Lease.docx");
    await fs.writeFile(file, "before");
    await storage.linkLocalFile(key, file);

    await storage.uploadFile(key, bytes("after"), "application/octet-stream");

    expect(await fs.readFile(file, "utf8")).toBe("after");
    expect(await fs.readdir(folder)).toEqual(["Lease.docx"]);
    // The store holds the link, not a second copy of the document.
    await expect(fs.stat(path.join(root, key))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("copies into a linked key's file", async () => {
    const storage = await loadStorage(root);
    const file = path.join(folder, "Lease.docx");
    await fs.writeFile(file, "before");
    await storage.linkLocalFile(key, file);
    await storage.uploadFile("documents/u1/d1/edits/a.docx", bytes("edited"), "x");

    await storage.copyFile("documents/u1/d1/edits/a.docx", key);

    expect(await fs.readFile(file, "utf8")).toBe("edited");
  });

  it("never deletes the person's file", async () => {
    const storage = await loadStorage(root);
    const file = path.join(folder, "Lease.docx");
    await fs.writeFile(file, "the lease");
    await storage.linkLocalFile(key, file);

    await storage.deleteFile(key);

    expect(await fs.readFile(file, "utf8")).toBe("the lease");
    expect(storage.localFilePath(key)).toBeNull();
    expect(await storage.downloadFile(key)).toBeNull();
  });

  it("moves stored bytes into a folder under a name that is free", async () => {
    const storage = await loadStorage(root);
    await storage.uploadFile(key, bytes("uploaded"), "x");
    const file = path.join(folder, "Contracts", "Lease.docx");

    await storage.moveToLocalFile(key, file);

    expect(await fs.readFile(file, "utf8")).toBe("uploaded");
    expect(text(await storage.downloadFile(key))).toBe("uploaded");
    await expect(fs.stat(path.join(root, key))).rejects.toMatchObject({ code: "ENOENT" });

    // A name that is taken is refused, and the file there is untouched.
    const other = "documents/u1/d2/source.docx";
    await storage.uploadFile(other, bytes("second"), "x");
    await expect(storage.moveToLocalFile(other, file)).rejects.toThrow();
    expect(await fs.readFile(file, "utf8")).toBe("uploaded");
    expect(text(await storage.downloadFile(other))).toBe("second");
  });

  // The name of a person's file can be as long as a name may be. What is
  // written beside it while it is replaced must not be longer still.
  it("replaces a file whose name is as long as a name can be", async () => {
    const storage = await loadStorage(root);
    const file = path.join(folder, `${"L".repeat(235)}.docx`);
    await fs.writeFile(file, "before");
    await storage.linkLocalFile(key, file);

    await storage.uploadFile(key, bytes("after"), "application/octet-stream");

    expect(await fs.readFile(file, "utf8")).toBe("after");
    expect(await fs.readdir(folder)).toEqual([path.basename(file)]);
  });

  // The copy in the folder is the document's file only once the link says
  // so. If the link cannot be written, the copy would be a second file, and
  // be listed as a second document: it is taken back, and nothing is left.
  it("takes back the copy when the move into a folder cannot be finished", async () => {
    const storage = await loadStorage(root);
    await storage.uploadFile(key, bytes("uploaded"), "x");
    const file = path.join(folder, "Lease.docx");
    const rename = fs.rename.bind(fs);
    const failing = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (String(to).endsWith(".mikelink")) throw new Error("the disk is full");
      return rename(from, to);
    });

    try {
      await expect(storage.moveToLocalFile(key, file)).rejects.toThrow();
    } finally {
      failing.mockRestore();
    }

    expect(await fs.readdir(folder)).toEqual([]);
    expect(await fs.readdir(path.dirname(path.join(root, key)))).toEqual(["source.docx"]);
    expect(text(await storage.downloadFile(key))).toBe("uploaded");
    // And it can be tried again.
    await storage.moveToLocalFile(key, file);
    expect(await fs.readFile(file, "utf8")).toBe("uploaded");
  });

  // Only the copy made here is taken back. A file that has replaced it
  // meanwhile is the person's own.
  it("keeps a file that has taken the copy's place when the move cannot be finished", async () => {
    const storage = await loadStorage(root);
    await storage.uploadFile(key, bytes("uploaded"), "x");
    const file = path.join(folder, "Lease.docx");
    const rename = fs.rename.bind(fs);
    const failing = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (!String(to).endsWith(".mikelink")) return rename(from, to);
      // Saved the way editors save: written beside the file, then put in its place.
      await fs.writeFile(`${file}.saving`, "theirs, and longer");
      await rename(`${file}.saving`, file);
      throw new Error("the disk is full");
    });

    try {
      await expect(storage.moveToLocalFile(key, file)).rejects.toThrow();
    } finally {
      failing.mockRestore();
    }

    expect(await fs.readFile(file, "utf8")).toBe("theirs, and longer");
    expect(text(await storage.downloadFile(key))).toBe("uploaded");
  });

  it("follows a file that was renamed once the link is written again", async () => {
    const storage = await loadStorage(root);
    const file = path.join(folder, "Lease.docx");
    await fs.writeFile(file, "the lease");
    await storage.linkLocalFile(key, file);
    const renamed = path.join(folder, "Lease (signed).docx");
    await fs.rename(file, renamed);

    expect(await storage.downloadFile(key)).toBeNull();
    await storage.linkLocalFile(key, renamed);

    expect(text(await storage.downloadFile(key))).toBe("the lease");
  });

  it("lists a linked key under its own name", async () => {
    const storage = await loadStorage(root);
    const file = path.join(folder, "Lease.docx");
    await fs.writeFile(file, "the lease");
    await storage.linkLocalFile(key, file);
    await storage.uploadFile("documents/u1/d1/edits/a.docx", bytes("x"), "x");

    expect(await storage.listFiles("documents/u1/")).toEqual([
      "documents/u1/d1/edits/a.docx",
      key,
    ]);
  });

  it("ignores links unless the desktop app asked for them", async () => {
    const storage = await loadStorage(root, false);
    const file = path.join(folder, "Lease.docx");
    await fs.writeFile(file, "the lease");
    await fs.mkdir(path.dirname(path.join(root, key)), { recursive: true });
    await fs.writeFile(path.join(root, key) + ".mikelink", JSON.stringify({ path: file }));

    expect(await storage.downloadFile(key)).toBeNull();
    await expect(storage.linkLocalFile(key, file)).rejects.toThrow();
  });
});
