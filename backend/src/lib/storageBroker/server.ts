// The storage broker's HTTP server: the only request-serving process that
// holds the bucket keys and the download-signing secret.
//
// Every user operation is authorised for the bearer token it carries by the
// database (./authorizer.ts) before the store is touched; a refused request
// reads and writes no bytes. The protocol is in lib/storage/brokerProtocol.ts.
//
// Nothing here logs a token, a key or object contents: failures are logged as
// the operation, a fixed category (lib/safeError.ts) and the store's fixed
// error code.

import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import express, {
  type NextFunction,
  type Request,
  type Response,
} from "express";
import type { StorageAdapter } from "../storage/adapter";
import {
  BROKER_ERROR_CODES,
  BROKER_HEADERS,
  BROKER_ROUTES,
  isFixedErrorCode,
  isWellFormedStorageKey,
  isWellFormedStoragePrefix,
  type ObjectAccess,
} from "../storage/brokerProtocol";
import { buildContentDisposition } from "../storage/filenames";
import {
  signDownload,
  verifyBlobToken,
  verifyBlobUploadToken,
  verifyDownload,
} from "../downloadTokens";
import { safeError } from "../safeError";
import {
  BrokerAuthorizationUnavailableError,
  BrokerUnauthenticatedError,
  type BrokerAuthorizer,
} from "./authorizer";

export type StorageBrokerOptions = {
  adapter: StorageAdapter;
  authorizer: BrokerAuthorizer;
  /** Largest object a PUT may write. Default 2 GiB (the upload-session cap). */
  maxUploadBytes?: number;
  /** Longest lifetime of a presigned URL. Default 3600 s (today's longest). */
  maxUrlSeconds?: number;
  /** Where a PUT body is spooled before it is handed to the store. */
  spoolDir?: string;
  /** Failure log; defaults to console.error. Receives no key or token. */
  logFailure?: (operation: string, details: Record<string, string>) => void;
};

const DEFAULT_MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024;
const DEFAULT_MAX_URL_SECONDS = 3600;
const MAX_LIST_KEYS = 10_000;
const MAX_FILENAME_LENGTH = 255;
const CONTENT_TYPE =
  /^[A-Za-z0-9!#$&^_.+-]{1,127}\/[A-Za-z0-9!#$&^_.+-]{1,127}(?:\s*;\s*[A-Za-z0-9_-]{1,64}=[A-Za-z0-9._-]{1,64}){0,4}$/;

class BrokerHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

class UploadTooLargeError extends Error {}

function fail(status: number, code: string): never {
  throw new BrokerHttpError(status, code);
}

function bearerToken(req: Request): string {
  const header = req.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token) fail(401, BROKER_ERROR_CODES.unauthenticated);
  return token;
}

function keyParam(value: unknown): string {
  if (!isWellFormedStorageKey(value)) fail(400, BROKER_ERROR_CODES.invalid);
  return value;
}

function clampSeconds(value: unknown, max: number): number {
  const seconds = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : max;
  return Math.max(1, Math.min(max, seconds));
}

function storeCode(error: unknown): string {
  const seen = new Set<object>();
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current && typeof current === "object" && !seen.has(current); depth++) {
    seen.add(current);
    const item = current as { code?: unknown; name?: unknown; cause?: unknown };
    if (isFixedErrorCode(item.code)) return item.code;
    if (isFixedErrorCode(item.name) && item.name !== "Error") return item.name;
    current = item.cause;
  }
  return BROKER_ERROR_CODES.storeFailed;
}

function storeStatus(code: string): number {
  if (code === "NoSuchKey" || code === "ENOENT") return 404;
  return 502;
}

const asyncRoute =
  (handler: (req: Request, res: Response) => Promise<void>) =>
  (req: Request, res: Response, next: NextFunction) => {
    handler(req, res).catch(next);
  };

/** Copy `body` to a fresh spool file, refusing more than `maxBytes`. */
async function spool(body: Readable, dir: string, maxBytes: number): Promise<string> {
  const file = path.join(dir, `broker-${randomUUID()}.part`);
  let written = 0;
  const bounded = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      written += chunk.length;
      if (written > maxBytes) return callback(new UploadTooLargeError());
      callback(null, chunk);
    },
  });
  try {
    await pipeline(body, bounded, createWriteStream(file, { flags: "wx" }));
    return file;
  } catch (error) {
    await fs.rm(file, { force: true }).catch(() => undefined);
    throw error;
  }
}

export function createStorageBrokerApp(options: StorageBrokerOptions): express.Express {
  const { adapter, authorizer } = options;
  const maxUploadBytes = options.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES;
  const maxUrlSeconds = options.maxUrlSeconds ?? DEFAULT_MAX_URL_SECONDS;
  const spoolDir = options.spoolDir ?? os.tmpdir();
  const logFailure =
    options.logFailure ??
    ((operation: string, details: Record<string, string>) =>
      console.error(`[storage-broker] ${operation} failed`, details));

  /** Authorise `token` for `key` at `needed`, or refuse the request. */
  async function authorize(token: string, key: string, needed: ObjectAccess): Promise<void> {
    const access = await authorizer.access(token, key);
    if (access === "write" || (needed === "read" && access === "read")) return;
    fail(403, BROKER_ERROR_CODES.denied);
  }

  /** Run a store operation, translating its failure into the store's fixed code. */
  async function store<T>(operation: string, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof BrokerHttpError) throw error;
      const code = storeCode(error);
      if (storeStatus(code) !== 404) {
        logFailure(operation, { category: safeError(error).category, code });
      }
      throw new BrokerHttpError(storeStatus(code), code);
    }
  }

  function writeMetadata(
    res: Response,
    metadata: { size: number; etag: string | null; contentType: string | null },
  ): void {
    res.setHeader(BROKER_HEADERS.size, String(metadata.size));
    if (metadata.etag) res.setHeader(BROKER_HEADERS.etag, metadata.etag);
    if (metadata.contentType) res.setHeader(BROKER_HEADERS.contentType, metadata.contentType);
  }

  /** Stream an object the request is already authorised to read. */
  async function sendObject(req: Request, res: Response, key: string, extra?: Record<string, string>) {
    const metadata = await store("head", () => adapter.headFile(key));
    if (!metadata) fail(404, BROKER_ERROR_CODES.missing);
    writeMetadata(res, metadata);
    for (const [name, value] of Object.entries(extra ?? {})) res.setHeader(name, value);
    res.setHeader("content-type", "application/octet-stream");
    if (req.method === "HEAD") return void res.status(200).end();
    const abort = new AbortController();
    res.once("close", () => {
      if (!res.writableFinished) abort.abort();
    });
    const body = await store("read", () => adapter.openReadStream(key, { signal: abort.signal }));
    if (!body) fail(404, BROKER_ERROR_CODES.missing);
    res.setHeader("content-length", String(metadata.size));
    res.status(200);
    try {
      await pipeline(Readable.from(body), res);
    } catch (error) {
      // After the first byte the status cannot change: the short body
      // against Content-Length tells the API the read failed.
      if (!abort.signal.aborted) {
        logFailure("read", { category: safeError(error).category, code: storeCode(error) });
      }
      res.destroy();
    }
  }

  const app = express();
  app.disable("x-powered-by");
  const json = express.json({ limit: "64kb" });

  app.get(BROKER_ROUTES.health, (_req, res) => {
    res.json({ ok: true });
  });

  app.get(
    BROKER_ROUTES.object,
    asyncRoute(async (req, res) => {
      const token = bearerToken(req);
      const key = keyParam(req.query.key);
      await authorize(token, key, "read");
      await sendObject(req, res, key);
    }),
  );
  // Express answers HEAD with the GET route; HEAD is handled in sendObject.

  app.put(
    BROKER_ROUTES.object,
    asyncRoute(async (req, res) => {
      const token = bearerToken(req);
      const key = keyParam(req.query.key);
      const contentType = String(req.get(BROKER_HEADERS.writeContentType) ?? "");
      if (!CONTENT_TYPE.test(contentType)) fail(400, BROKER_ERROR_CODES.invalid);
      const declared = Number(req.get("content-length"));
      if (Number.isFinite(declared) && declared > maxUploadBytes) {
        fail(413, BROKER_ERROR_CODES.tooLarge);
      }
      // Authorised before a byte of the body is read.
      await authorize(token, key, "write");
      let file: string;
      try {
        file = await spool(req, spoolDir, maxUploadBytes);
      } catch (error) {
        if (error instanceof UploadTooLargeError) fail(413, BROKER_ERROR_CODES.tooLarge);
        throw error;
      }
      try {
        await store("upload", () => adapter.uploadFileFromPath(key, file, contentType));
      } finally {
        await fs.rm(file, { force: true }).catch(() => undefined);
      }
      res.status(204).end();
    }),
  );

  app.delete(
    BROKER_ROUTES.object,
    asyncRoute(async (req, res) => {
      const token = bearerToken(req);
      const key = keyParam(req.query.key);
      if (!(await authorizer.deletable(token, key))) fail(403, BROKER_ERROR_CODES.denied);
      await store("delete", () => adapter.deleteFile(key));
      res.status(204).end();
    }),
  );

  app.get(
    BROKER_ROUTES.list,
    asyncRoute(async (req, res) => {
      const token = bearerToken(req);
      const prefix = req.query.prefix;
      if (!isWellFormedStoragePrefix(prefix)) fail(400, BROKER_ERROR_CODES.invalid);
      // The answer holds only keys the caller may read, each decided by the
      // same per-key rule as a read. Names the caller may not read are never
      // returned, so a listing reveals nothing a read would not.
      const listed = await store("list", () => adapter.listFiles(prefix));
      const candidates = listed.filter((key) => isWellFormedStorageKey(key) && key.startsWith(prefix));
      if (candidates.length > MAX_LIST_KEYS) fail(413, BROKER_ERROR_CODES.tooLarge);
      const verdicts = await authorizer.accessMany(token, candidates);
      res.json({ keys: candidates.filter((key) => verdicts.get(key)) });
    }),
  );

  app.post(
    BROKER_ROUTES.copy,
    json,
    asyncRoute(async (req, res) => {
      const token = bearerToken(req);
      const source = keyParam(req.body?.source);
      const target = keyParam(req.body?.target);
      await authorize(token, source, "read");
      await authorize(token, target, "write");
      await store("copy", () => adapter.copyFile(source, target));
      res.json({ ok: true });
    }),
  );

  app.post(
    BROKER_ROUTES.signedUrl,
    json,
    asyncRoute(async (req, res) => {
      const token = bearerToken(req);
      const key = keyParam(req.body?.key);
      const filename = req.body?.downloadFilename;
      if (
        filename !== null &&
        filename !== undefined &&
        (typeof filename !== "string" || filename.length === 0 || filename.length > MAX_FILENAME_LENGTH)
      ) {
        fail(400, BROKER_ERROR_CODES.invalid);
      }
      await authorize(token, key, "read");
      const seconds = clampSeconds(req.body?.expiresIn, maxUrlSeconds);
      const url = await store("sign", () =>
        adapter.getSignedUrl(
          key,
          seconds,
          filename ? buildContentDisposition("attachment", filename) : undefined,
          filename ?? undefined,
        ),
      );
      res.json({ url });
    }),
  );

  app.post(
    BROKER_ROUTES.signedUploadUrl,
    json,
    asyncRoute(async (req, res) => {
      const token = bearerToken(req);
      const key = keyParam(req.body?.key);
      const contentType = req.body?.contentType;
      const sizeBytes = req.body?.sizeBytes;
      if (typeof contentType !== "string" || !CONTENT_TYPE.test(contentType)) {
        fail(400, BROKER_ERROR_CODES.invalid);
      }
      if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 1) fail(400, BROKER_ERROR_CODES.invalid);
      if (sizeBytes > maxUploadBytes) fail(413, BROKER_ERROR_CODES.tooLarge);
      await authorize(token, key, "write");
      const seconds = clampSeconds(req.body?.expiresIn, maxUrlSeconds);
      const url = await store("sign-upload", () =>
        adapter.getSignedUploadUrl(key, contentType, sizeBytes, seconds),
      );
      res.json({ url });
    }),
  );

  app.post(
    BROKER_ROUTES.signLink,
    json,
    asyncRoute(async (req, res) => {
      const token = bearerToken(req);
      const key = keyParam(req.body?.key);
      const filename = req.body?.filename;
      if (typeof filename !== "string" || filename.length === 0 || filename.length > MAX_FILENAME_LENGTH) {
        fail(400, BROKER_ERROR_CODES.invalid);
      }
      await authorize(token, key, "read");
      res.json({ token: signDownload(key, filename) });
    }),
  );

  app.post(
    BROKER_ROUTES.redeemLink,
    json,
    asyncRoute(async (req, res) => {
      const token = bearerToken(req);
      const link = req.body?.token;
      const info = typeof link === "string" && link.length <= 8192 ? verifyDownload(link) : null;
      if (!info || !isWellFormedStorageKey(info.path)) fail(404, BROKER_ERROR_CODES.invalidLink);
      // The signature only says the link was issued. Whether the signed-in
      // user may read the object is decided now, by the same rule as a read,
      // so a user who has lost access loses the link with it. A refusal is a
      // 404 like a bad signature: a link must not reveal what it names.
      const access = await authorizer.access(token, info.path);
      if (!access) fail(404, BROKER_ERROR_CODES.invalidLink);
      res.json({ key: info.path, filename: info.filename });
    }),
  );

  // Blob capabilities (the filesystem driver's presigned URLs) carry no user
  // token: the broker minted each one after authorising the user who asked.
  app.get(
    `${BROKER_ROUTES.blobs}/:token`,
    asyncRoute(async (req, res) => {
      const info = verifyBlobToken(String(req.params.token));
      if (!info || !isWellFormedStorageKey(info.path)) fail(404, BROKER_ERROR_CODES.invalidLink);
      await sendObject(req, res, info.path, {
        [BROKER_HEADERS.filename]: encodeURIComponent(info.filename),
      });
    }),
  );

  app.put(
    `${BROKER_ROUTES.blobs}/:token`,
    asyncRoute(async (req, res) => {
      const info = verifyBlobUploadToken(String(req.params.token));
      if (!info || !isWellFormedStorageKey(info.path)) fail(403, BROKER_ERROR_CODES.invalidLink);
      if (!adapter.writeBlobFromStream) fail(404, BROKER_ERROR_CODES.invalidLink);
      const declaredType = String(req.get("content-type") ?? "").split(";")[0].trim();
      if (declaredType && declaredType !== info.contentType) fail(400, BROKER_ERROR_CODES.invalid);
      try {
        await adapter.writeBlobFromStream(info.path, req, info.sizeBytes);
      } catch (error) {
        if ((error as Error)?.name === "BlobUploadSizeError") fail(413, BROKER_ERROR_CODES.tooLarge);
        throw error;
      }
      res.status(204).end();
    }),
  );

  app.use((_req: Request, res: Response) => {
    res.status(404).json({ code: BROKER_ERROR_CODES.invalid });
  });

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    let status = 500;
    let code: string = BROKER_ERROR_CODES.storeFailed;
    if (error instanceof BrokerHttpError) {
      status = error.status;
      code = error.code;
    } else if (error instanceof BrokerUnauthenticatedError) {
      status = 401;
      code = BROKER_ERROR_CODES.unauthenticated;
    } else if (error instanceof BrokerAuthorizationUnavailableError) {
      status = 503;
      code = BROKER_ERROR_CODES.authorizationUnavailable;
      logFailure("authorize", { category: safeError(error).category });
    } else if ((error as { type?: unknown })?.type === "entity.parse.failed") {
      status = 400;
      code = BROKER_ERROR_CODES.invalid;
    } else {
      logFailure("request", { category: safeError(error).category });
    }
    if (res.headersSent) return void res.destroy();
    // A refused PUT leaves its body unread; close rather than drain it.
    if (status >= 400 && !(res.req as Request).readableEnded) res.setHeader("connection", "close");
    res.status(status).json({ code });
  });

  return app;
}
