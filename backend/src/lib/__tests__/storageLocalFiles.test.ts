import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { Readable } from "stream";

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

  // The copy is known by the file that was opened to make it, not by what
  // answers to its name afterwards: a file put in its place straight away
  // (before anything else here could look) is not taken for the copy.
  it("keeps a file that took the copy's place the moment it was made", async () => {
    const storage = await loadStorage(root);
    await storage.uploadFile(key, bytes("uploaded"), "x");
    const file = path.join(folder, "Lease.docx");
    const rename = fs.rename.bind(fs);
    const stat = fs.stat.bind(fs);
    let replaced = false;
    // The first thing asked of the name after the copy is made finds the
    // person's file there already.
    const asking = vi.spyOn(fs, "stat").mockImplementation(async (asked, options) => {
      if (!replaced && String(asked) === file && (await stat(file).catch(() => null))) {
        replaced = true;
        await fs.writeFile(`${file}.saving`, "theirs");
        await rename(`${file}.saving`, file);
      }
      return stat(asked, options as never) as never;
    });
    const failing = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (String(to).endsWith(".mikelink")) throw new Error("the disk is full");
      return rename(from, to);
    });

    try {
      await expect(storage.moveToLocalFile(key, file)).rejects.toThrow();
    } finally {
      failing.mockRestore();
      asking.mockRestore();
    }

    expect(replaced).toBe(true);
    expect(await fs.readFile(file, "utf8")).toBe("theirs");
    expect(text(await storage.downloadFile(key))).toBe("uploaded");
  });

  // A document kept private (readable by its owner alone) stays so when an
  // edit replaces it, and what is written beside it meanwhile is private too.
  describe.skipIf(process.platform === "win32")("the permissions of a file that is replaced", () => {
    const modeOf = async (file: string) => (await fs.stat(file)).mode & 0o777;

    it("keeps a private file private", async () => {
      const storage = await loadStorage(root);
      const file = path.join(folder, "Lease.docx");
      await fs.writeFile(file, "before");
      await fs.chmod(file, 0o600);
      await storage.linkLocalFile(key, file);

      await storage.uploadFile(key, bytes("after"), "application/octet-stream");

      expect(await fs.readFile(file, "utf8")).toBe("after");
      expect(await modeOf(file)).toBe(0o600);
    });

    it("keeps a shared file shared, and a copied one as it was, not as its source is", async () => {
      const storage = await loadStorage(root);
      const file = path.join(folder, "Lease.docx");
      await fs.writeFile(file, "before");
      await fs.chmod(file, 0o640);
      await storage.linkLocalFile(key, file);
      const source = path.join(path.dirname(root), "generated.docx");
      await fs.writeFile(source, "generated");
      await fs.chmod(source, 0o666);

      await storage.uploadFileFromPath(key, source, "application/octet-stream");

      expect(await fs.readFile(file, "utf8")).toBe("generated");
      expect(await modeOf(file)).toBe(0o640);
    });

    // A group this user can give a file to, other than the one a new file gets.
    const otherGroup = (() => {
      const own = process.platform === "win32" ? undefined : process.getegid?.();
      if (own === undefined) return null;
      if (process.geteuid?.() === 0) return own + 54321;
      return process.getgroups?.().find((gid) => gid !== own) ?? null;
    })();

    it.skipIf(otherGroup === null)(
      "gives the group's access to no other group when the group cannot be kept",
      async () => {
        const storage = await loadStorage(root);
        const file = path.join(folder, "Lease.docx");
        await fs.writeFile(file, "before");
        await fs.chown(file, process.getuid!(), otherGroup!);
        await fs.chmod(file, 0o640);
        await storage.linkLocalFile(key, file);
        const refused = Object.assign(new Error("not permitted"), { code: "EPERM" });
        const chown = vi.spyOn(fs, "chown").mockRejectedValue(refused);

        try {
          await storage.uploadFile(key, bytes("after"), "application/octet-stream");
        } finally {
          chown.mockRestore();
        }

        expect(await fs.readFile(file, "utf8")).toBe("after");
        expect((await fs.stat(file)).gid).not.toBe(otherGroup);
        expect(await modeOf(file)).toBe(0o600);
      },
    );

    it("writes beside the file only what nobody else can read", async () => {
      const storage = await loadStorage(root);
      const file = path.join(folder, "Lease.docx");
      await fs.writeFile(file, "before");
      await fs.chmod(file, 0o644);
      await storage.linkLocalFile(key, file);
      const writeFile = fs.writeFile.bind(fs) as (...args: unknown[]) => Promise<void>;
      const seen: number[] = [];
      const watching = vi.spyOn(fs, "writeFile").mockImplementation(async (...args: unknown[]) => {
        if (String(args[0]).endsWith(".mike-tmp")) seen.push(await modeOf(String(args[0])));
        return writeFile(...args);
      });
      try {
        await storage.uploadFile(key, bytes("after"), "application/octet-stream");
      } finally {
        watching.mockRestore();
      }
      expect(seen).toEqual([0o600]);
      expect(await modeOf(file)).toBe(0o644);
    });

    it("does the same for a file written as it is received", async () => {
      const storage = await loadStorage(root);
      const file = path.join(folder, "Lease.docx");
      await fs.writeFile(file, "before");
      await fs.chmod(file, 0o600);
      await storage.linkLocalFile(key, file);

      const body = Readable.from([Buffer.from("received")]);
      await storage.writeBlobFromStream(key, body as never, 8);

      expect(await fs.readFile(file, "utf8")).toBe("received");
      expect(await modeOf(file)).toBe(0o600);
      expect(await fs.readdir(folder)).toEqual(["Lease.docx"]);
    });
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
