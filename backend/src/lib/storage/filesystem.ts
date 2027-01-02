/**
 * Filesystem storage adapter — STORAGE_DRIVER=fs. Built for the
 * self-contained desktop app (no storage daemon to supervise), but works for
 * any single-node deploy. Objects live under STORAGE_FS_ROOT, one file per
 * storage key.
 *
 * The filesystem has no presigned URLs, so signed downloads and direct
 * uploads are backend-served instead: an expiring HMAC "blob token" (see
 * ../downloadTokens.ts) on the unauthenticated /download/signed/:token route
 * carries the same capability semantics a presigned URL has. BACKEND_PUBLIC_URL
 * must be the browser-reachable base URL of this backend (the desktop
 * supervisor sets it; it defaults to localhost:PORT, which is correct for
 * local single-machine use).
 */

import { randomUUID } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import fs, { stat } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform, addAbortSignal } from "node:stream";
import { pipeline } from "node:stream/promises";
import { signBlobToken, signBlobUploadToken } from "../downloadTokens";
import type { StorageAdapter } from "./adapter";
import { normalizeDownloadFilename } from "./filenames";

export class BlobUploadSizeError extends Error {
  constructor() {
    super("Upload size does not match the link");
    this.name = "BlobUploadSizeError";
  }
}

function backendPublicUrl(): string {
  return (
    process.env.BACKEND_PUBLIC_URL ??
    `http://localhost:${process.env.PORT ?? 3001}`
  ).replace(/\/+$/, "");
}

async function fsWalk(dir: string, out: string[], root: string): Promise<void> {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await fsWalk(full, out, root);
    else if (entry.isFile())
      out.push(path.relative(root, full).split(path.sep).join("/"));
  }
}

function isMissingFile(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

// ---------------------------------------------------------------------------
// Files kept in a folder of the person's own (the desktop app)
//
// The desktop app keeps a document where the person can open it: in ~/Mike, or
// in a project's own folder. The document's storage key does not change for
// that. Beside where the key's file would be sits a small link file naming the
// real one, and every operation on the key goes to it:
//
//   read, size      the real file
//   write, copy to  the real file, replaced in one step
//   delete          the link only. Nothing here ever erases a person's file.
//
// So the rest of the backend reads, converts and edits such a document exactly
// as it does one kept under STORAGE_FS_ROOT. Links are honoured only when
// MIKE_LOCAL_FILES=1, which the desktop app sets.
// ---------------------------------------------------------------------------

const LINK_SUFFIX = ".mikelink";

function localFilesEnabled(): boolean {
  return process.env.MIKE_LOCAL_FILES === "1";
}

/** The real file a stored path stands for, or null when it holds its own bytes. */
function linkedTarget(stored: string): string | null {
  if (!localFilesEnabled()) return null;
  let raw: string;
  try {
    raw = readFileSync(stored + LINK_SUFFIX, "utf8");
  } catch (error) {
    if (isMissingFile(error) || (error as NodeJS.ErrnoException)?.code === "ENOTDIR") return null;
    throw error;
  }
  const target = (JSON.parse(raw) as { path?: unknown }).path;
  if (typeof target !== "string" || !path.isAbsolute(target)) {
    throw new Error("a stored file's link names no file");
  }
  return target;
}

/**
 * A name for a temporary file next to `target`. A sibling, so the rename
 * stays on one volume; hidden and named as a temporary file so that nothing
 * watching the folder takes it for a document. It does not carry the
 * target's own name, which may already be as long as a name can be.
 */
function tempBeside(target: string): string {
  return path.join(path.dirname(target), `.${randomUUID()}.mike-tmp`);
}

/** Only the person themselves: what a file being written has until it is whole. */
const PRIVATE_MODE = 0o600;

/**
 * Give the file about to replace `target` the permissions `target` has, so
 * that a document the person keeps to themselves is not opened to everyone
 * who can reach the folder by being edited. (Its group too, where this user
 * may give it; a rename would otherwise make it this user's own group's.
 * Where the group cannot be given, the group's permissions are dropped.)
 * With nothing there to take after, it stays the person's own.
 */
async function takeAccessOf(target: string, temp: string): Promise<void> {
  const existing = await fs.stat(target).catch(() => null);
  if (!existing) return;
  let mode = existing.mode & 0o7777;
  if (process.platform !== "win32" && typeof process.getuid === "function") {
    await fs.chown(temp, process.getuid(), existing.gid).catch(() => {});
    // Where the group could not be given, what the old group could do must
    // not pass to this user's own group: nobody gains access by an edit.
    const made = await fs.stat(temp);
    if (made.gid !== existing.gid) mode &= ~0o2070;
  }
  await fs.chmod(temp, mode);
}

/**
 * Put `write`'s output where `target` is, whole or not at all. What is
 * written beside it meanwhile can be read by nobody else, and what replaces
 * it can be read by whoever could read it before.
 */
async function replaceFile(target: string, write: (temp: string) => Promise<void>): Promise<void> {
  const temp = tempBeside(target);
  try {
    await (await fs.open(temp, "wx", PRIVATE_MODE)).close();
    await write(temp);
    // A copy can bring its source's permissions with it.
    await fs.chmod(temp, PRIVATE_MODE);
    await takeAccessOf(target, temp);
    await fs.rename(temp, target);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

export function createFilesystemStorageAdapter(): StorageAdapter {
  const fsRoot = process.env.STORAGE_FS_ROOT;

  // The one place a storage key becomes a filesystem path. Every fs call in this
  // adapter goes through here, so containment is proven once rather than trusted
  // three times.
  //
  // Keys are backend-constructed today, but they are built from user-supplied
  // filenames, so resolve-and-check anyway: path.join alone is not a fence —
  // it *canonicalizes* "../" rather than rejecting it, so join(root, "../x")
  // happily lands outside root, and an absolute key ignores root entirely.
  // path.resolve collapses both cases into one absolute path we can then test.
  //
  // The test is deliberately a SINGLE startsWith guard. An earlier shape —
  //   if (resolved !== root && !resolved.startsWith(root + path.sep)) throw
  // — is equally safe at runtime, but falling through it only proves a
  // *disjunction* ("resolved is exactly root" OR "resolved is under root"),
  // which neither a reader nor a static analyser can reduce to a containment
  // fact; CodeQL reported the fs calls below as js/path-injection for precisely
  // that reason. Falling through the form below proves one thing and nothing
  // weaker: resolved is under rootPrefix.
  //
  // Comparing against root + path.sep, not bare root, is what closes the classic
  // sibling escape — "/data/store-evil" startsWith "/data/store". The endsWith
  // guard keeps that correct when root is itself a separator (e.g. "/").
  //
  // Before resolving, the key must also be a plain relative key: no NUL, no
  // backslash (a separator on Windows), no leading "/", and no "." or ".."
  // segment. Containment alone lets "playbooks/<me>/x/../../../documents/<them>"
  // through — it resolves inside the root, just not inside the prefix a caller
  // checked. Backend-built keys never contain any of these.
  function fsPathFor(key: string): string {
    if (
      key.includes("\0") ||
      key.includes("\\") ||
      key.startsWith("/") ||
      key.split("/").some((segment) => segment === "." || segment === "..")
    ) {
      throw new Error(`unsafe storage key: ${key}`);
    }
    const root = path.resolve(fsRoot!);
    const rootPrefix = root.endsWith(path.sep) ? root : root + path.sep;
    const resolved = path.resolve(root, key);
    if (!resolved.startsWith(rootPrefix)) {
      throw new Error(`storage key escapes STORAGE_FS_ROOT: ${key}`);
    }
    return resolved;
  }

  /** Where a key's bytes are read from: its linked file, else its own. */
  function readPathFor(key: string): string {
    const stored = fsPathFor(key);
    return linkedTarget(stored) ?? stored;
  }

  /** Write a key's bytes: into its linked file if it has one, else its own. */
  async function writeKey(key: string, write: (file: string) => Promise<void>): Promise<void> {
    const stored = fsPathFor(key);
    const linked = linkedTarget(stored);
    if (linked) return replaceFile(linked, write);
    await fs.mkdir(path.dirname(stored), { recursive: true });
    await write(stored);
  }

  /**
   * Stream a request body straight onto disk for the signed PUT route.
   * Streaming (rather than an express body parser) is what keeps a
   * multi-hundred-megabyte upload from being buffered in the process.
   * Rejects before any byte beyond the capability's signed limit reaches
   * disk. The request remains readable after rejection so the route can
   * return its validation response instead of resetting the connection.
   */
  async function writeBlobFromStream(
    key: string,
    body: Readable,
    maxBytes: number,
  ): Promise<number> {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
      throw new BlobUploadSizeError();
    }
    const stored = fsPathFor(key);
    const target = linkedTarget(stored) ?? stored;
    await fs.mkdir(path.dirname(target), { recursive: true });
    // Stream into a sibling temp file and rename on success, so an aborted or
    // oversized upload never truncates a blob already stored at this key and
    // never leaves a partial file behind for any caller.
    const temp = target === stored
      ? `${target}.${randomUUID()}.part`
      : tempBeside(target);
    // A file of the person's own is replaced under the permissions it has;
    // a blob in the store is made as the store makes its files.
    const linked = target !== stored;
    const handle = linked ? await fs.open(temp, "wx", PRIVATE_MODE) : await fs.open(temp, "wx");
    let committed = false;
    let written = 0;
    const bounded = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        if (chunk.length > maxBytes - written) {
          callback(new BlobUploadSizeError());
          return;
        }
        written += chunk.length;
        callback(null, chunk);
      },
    });
    const abort = (error: Error) => bounded.destroy(error);
    const aborted = () => bounded.destroy(new Error("Upload aborted"));
    const closed = () => {
      if (!body.readableEnded) aborted();
    };
    body.once("error", abort);
    body.once("aborted", aborted);
    body.once("close", closed);
    try {
      if (body.destroyed) throw new Error("Upload aborted");
      const sink = handle.createWriteStream();
      const completed = pipeline(bounded, sink);
      body.pipe(bounded);
      await completed;
      if (written !== maxBytes) throw new BlobUploadSizeError();
      if (linked) await takeAccessOf(target, temp);
      await fs.rename(temp, target);
      committed = true;
    } finally {
      body.unpipe(bounded);
      body.off("error", abort);
      body.off("aborted", aborted);
      body.off("close", closed);
      // Drain a rejected request without writing it. Keeping the incoming HTTP
      // stream out of pipeline lets Express send the expected 400 response.
      if (!body.readableEnded && !body.destroyed) body.resume();
      await handle.close().catch(() => {});
      if (!committed) await fs.rm(temp, { force: true }).catch(() => {});
    }
    return written;
  }

  return {
    enabled: Boolean(fsRoot),
    configurationHint: "STORAGE_FS_ROOT must be set when STORAGE_DRIVER=fs",

    async uploadFile(key, content) {
      await writeKey(key, (file) => fs.writeFile(file, Buffer.from(content)));
    },

    async uploadFileFromPath(key, filePath) {
      // copyFile streams internally, so a large generated PDF never has to be
      // buffered whole the way the ArrayBuffer overload above would.
      await writeKey(key, (file) => fs.copyFile(filePath, file));
    },

    async getSignedUploadUrl(key, contentType, expectedSizeBytes, expiresIn) {
      // The write-side twin of the blob token: an expiring HMAC capability
      // naming exactly one key, content type and byte count, redeemed by PUT
      // on the same /download/signed/:token route the read tokens use. The
      // declared type and size are inside the signature, so — as with an S3
      // presigned PUT — the capability cannot be replayed with another body.
      const token = signBlobUploadToken(
        key,
        contentType,
        expectedSizeBytes,
        expiresIn,
      );
      return `${backendPublicUrl()}/download/signed/${token}`;
    },

    async downloadFile(key) {
      try {
        const bytes = await fs.readFile(readPathFor(key));
        return bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength,
        ) as ArrayBuffer;
      } catch (error) {
        // A missing file is an answer (null), not a failure worth logging.
        if (isMissingFile(error)) return null;
        throw error;
      }
    },

    async openReadStream(key, options) {
      // createReadStream opens lazily, so the facade's contract holds:
      // nothing is read until a consumer pulls.
      const stream = createReadStream(readPathFor(key));
      return options?.signal ? addAbortSignal(options.signal, stream) : stream;
    },

    async headFile(key) {
      try {
        const info = await stat(readPathFor(key));
        // The filesystem has no content hash, so the etag is a weak validator
        // from size and modification time (the same one static file servers
        // use): it changes whenever the file is rewritten, which is all a
        // download's conditional GET needs.
        const etag = `W/"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"`;
        return { size: info.size, etag, contentType: null };
      } catch (error) {
        if (isMissingFile(error)) return null;
        throw error;
      }
    },

    async listFiles(prefix) {
      // S3 prefixes are plain string prefixes, not directories
      // ("documents/u1/d" matches "documents/u1/d2/…"). Walk the deepest
      // whole directory in the prefix, then string-filter, so the two
      // drivers agree exactly.
      const root = path.resolve(fsRoot!);
      const lastSlash = prefix.lastIndexOf("/");
      const dirPart = lastSlash >= 0 ? prefix.slice(0, lastSlash) : "";
      const all: string[] = [];
      await fsWalk(dirPart ? fsPathFor(dirPart) : root, all, root);
      // A linked key is listed under its own name, as one that holds bytes is.
      const keys = all.map((key) =>
        localFilesEnabled() && key.endsWith(LINK_SUFFIX) ? key.slice(0, -LINK_SUFFIX.length) : key,
      );
      return [...new Set(keys)].filter((key) => key.startsWith(prefix)).sort();
    },

    async copyFile(sourceKey, targetKey) {
      const source = readPathFor(sourceKey);
      await writeKey(targetKey, (file) => fs.copyFile(source, file));
    },

    async deleteFile(key) {
      const stored = fsPathFor(key);
      for (const file of localFilesEnabled() ? [stored + LINK_SUFFIX, stored] : [stored]) {
        try {
          await fs.unlink(file);
        } catch (error) {
          if (!isMissingFile(error)) throw error;
        }
      }
    },

    localFiles: {
      linkedPath(key) {
        return linkedTarget(fsPathFor(key));
      },

      async link(key, target) {
        if (!localFilesEnabled()) throw new Error("MIKE_LOCAL_FILES is not set");
        if (!path.isAbsolute(target)) throw new Error("a stored file can only be linked to an absolute path");
        const stored = fsPathFor(key);
        await fs.mkdir(path.dirname(stored), { recursive: true });
        const link = stored + LINK_SUFFIX;
        const temp = `${link}.${randomUUID()}.part`;
        try {
          await fs.writeFile(temp, JSON.stringify({ path: target }));
          await fs.rename(temp, link);
        } catch (error) {
          await fs.rm(temp, { force: true }).catch(() => {});
          throw error;
        }
        // The key's own bytes, if it held any, are now the linked file's.
        await fs.rm(stored, { force: true });
      },

      async moveInto(key, target) {
        if (!localFilesEnabled()) throw new Error("MIKE_LOCAL_FILES is not set");
        const stored = fsPathFor(key);
        if (linkedTarget(stored)) throw new Error("the stored file is already kept in a folder");
        await fs.mkdir(path.dirname(target), { recursive: true });
        // Refuses a name that is taken. The bytes are at both places until
        // the link is written, so a reader never finds neither.
        //
        // Made and filled through one open file, which is then asked what it
        // is: that answer is about the copy made here and nothing else. Asked
        // of the name afterwards, it could be about a file that had already
        // taken the copy's place, and that file would be removed below as if
        // it were the copy.
        const copy = await fs.open(target, "wx");
        let made: Awaited<ReturnType<typeof copy.stat>> | null = null;
        try {
          await copy.writeFile(createReadStream(stored));
          made = await copy.stat();
        } catch (error) {
          const own = await copy.stat().catch(() => null);
          await copy.close().catch(() => {});
          const there = await fs.stat(target).catch(() => null);
          if (own && there && there.dev === own.dev && there.ino === own.ino) {
            await fs.rm(target, { force: true }).catch(() => {});
          }
          throw error;
        }
        await copy.close();
        try {
          await this.link(key, target);
        } catch (error) {
          // The link is what makes the copy the document's file. Without it
          // the copy is a second file in the person's folder, which would be
          // listed as a second document: take it back. Once the link is
          // written the copy is the file, whatever failed after.
          let linked: string | null = null;
          try {
            linked = linkedTarget(stored);
          } catch {
            linked = null;
          }
          // Only the copy made here is taken back. A file that has replaced
          // it meanwhile is someone's own, and stays.
          const there = await fs.stat(target).catch(() => null);
          const ours =
            !!there &&
            there.dev === made.dev &&
            there.ino === made.ino &&
            there.size === made.size &&
            there.mtimeMs === made.mtimeMs;
          if (linked !== target && ours) await fs.rm(target, { force: true }).catch(() => {});
          throw error;
        }
      },

      async unlink(key) {
        await fs.rm(fsPathFor(key) + LINK_SUFFIX, { force: true });
      },
    },

    async getSignedUrl(key, expiresIn, _responseContentDisposition, downloadFilename) {
      // The /download/signed route sets Content-Disposition itself from the
      // filename inside the token, so the prebuilt header is not needed here.
      const filename =
        downloadFilename ?? normalizeDownloadFilename(path.posix.basename(key));
      return `${backendPublicUrl()}/download/signed/${signBlobToken(key, filename, expiresIn)}`;
    },

    writeBlobFromStream,

    async discardBlob(key) {
      // Only a key's own bytes: an upload is never staged in a linked file.
      await fs.rm(fsPathFor(key), { force: true }).catch(() => {});
    },
  };
}
