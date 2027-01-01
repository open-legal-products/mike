/**
 * Object storage facade for Mike document management.
 *
 * The transport lives behind the StorageAdapter interface
 * (./storage/adapter.ts); the default is the S3-protocol adapter
 * (./storage/s3.ts — Cloudflare R2, RustFS, MinIO, Amazon S3); STORAGE_DRIVER
 * selects ./storage/filesystem.ts ("fs"), ./storage/supabase.ts ("supabase"),
 * or the experimental ./storage/azure.ts ("azure") and ./storage/gcs.ts ("gcs")
 * instead. This module owns the
 * policy every backend shares: not-configured degradation (reads return
 * null/empty, writes throw), error logging, StorageOperationError wrapping,
 * Content-Disposition building, and the storage-key layout.
 *
 * Deployments on a different object store implement StorageAdapter in one
 * file and call setStorageAdapter() at boot; no call sites change.
 */

import { AppError, type ErrorKind } from "./appError";
import { bestEffort } from "./observability/sentry";
import { Readable } from "node:stream";
import type {
  StorageAdapter,
  StoredObjectMetadata,
} from "./storage/adapter";
import { createS3StorageAdapter } from "./storage/s3";
import { createFilesystemStorageAdapter } from "./storage/filesystem";
import { createSupabaseStorageAdapter } from "./storage/supabase";
import { createAzureStorageAdapter } from "./storage/azure";
import { createGcsStorageAdapter } from "./storage/gcs";
import { storageDriver, type StorageDriver } from "./storageSettings";
import { buildContentDisposition } from "./storage/filenames";
import { storageReadTimeoutMs } from "./storage/timeouts";
import path from "node:path";
import { isMainThread } from "node:worker_threads";
import { processRoles } from "./roleSecrets";
import {
  createBrokerClient,
  storageBrokerUrl,
  type BrokerClient,
} from "./storage/broker";
import { signDownload } from "./downloadTokens";
export { StorageBrokerError } from "./storage/broker";
export { BlobUploadSizeError } from "./storage/filesystem";
export {
  buildContentDisposition,
  encodeRFC5987,
  normalizeDownloadFilename,
  sanitizeDispositionFilename,
} from "./storage/filenames";

export type { StorageAdapter, StoredObjectMetadata } from "./storage/adapter";

/**
 * Whether this process reaches storage through the storage broker: only an
 * API process that runs no background work of its own (WORKERS_MODE=none),
 * with STORAGE_BROKER_URL set. The worker keeps a direct adapter: it has no
 * user to act for. lib/roleSecrets.ts refuses to start an API that is told
 * to use the broker but would also run workers or still holds bucket keys.
 */
function configuredBrokerUrl(): string | null {
  const url = storageBrokerUrl();
  if (!url) return null;
  const roles = processRoles({
    entry: path.basename(process.argv[1] ?? ""),
    mainThread: isMainThread,
    workersMode: process.env.WORKERS_MODE,
  });
  return roles.length === 1 && roles[0] === "api" ? url : null;
}

let brokerClient: BrokerClient | null = null;

function createConfiguredAdapter(): StorageAdapter {
  const url = configuredBrokerUrl();
  if (url) {
    brokerClient = createBrokerClient({ baseUrl: url });
    return brokerClient.adapter;
  }
  switch (storageDriver()) {
    case "fs":
      return createFilesystemStorageAdapter();
    case "supabase":
      return createSupabaseStorageAdapter();
    case "azure":
      return createAzureStorageAdapter();
    case "gcs":
      return createGcsStorageAdapter();
    default:
      return createS3StorageAdapter();
  }
}

let adapter: StorageAdapter = createConfiguredAdapter();

export let storageEnabled = adapter.enabled;

export type StorageBackendKind = StorageDriver | "broker" | "custom";

let backendKind: StorageBackendKind = brokerClient ? "broker" : storageDriver();

/** Which adapter serves storage, for diagnostics. Never an endpoint or bucket. */
export function storageBackendKind(): StorageBackendKind {
  return backendKind;
}

/** Replace the storage backend. Call before the first request is served. */
export function setStorageAdapter(next: StorageAdapter): void {
  adapter = next;
  storageEnabled = next.enabled;
  backendKind = "custom";
  brokerClient = null;
}

/**
 * Reach storage through a storage broker client (or, with null, go back to
 * the configured direct adapter). For an in-process API + broker pair in
 * tests; a deployment sets STORAGE_BROKER_URL instead.
 */
export function setStorageBrokerClient(next: BrokerClient | null): void {
  if (!next) {
    brokerClient = null;
    adapter = createConfiguredAdapter();
    storageEnabled = adapter.enabled;
    backendKind = brokerClient ? "broker" : "custom";
    return;
  }
  brokerClient = next;
  adapter = next.adapter;
  storageEnabled = true;
  backendKind = "broker";
}

/** The broker this process uses, or null when it holds a direct adapter. */
export function storageBroker(): BrokerClient | null {
  return brokerClient;
}

/**
 * A persistent chat download URL ("/download/<token>") for the object at
 * `key`. With a broker, the broker authorises the signed-in user for the
 * object and signs the link; the API holds no signing secret. Without one,
 * it is signed here, as before.
 */
export async function createDownloadUrl(key: string, filename: string): Promise<string> {
  if (brokerClient) {
    return `/download/${await brokerClient.signDownloadLink(key, filename)}`;
  }
  return `/download/${signDownload(key, filename)}`;
}

export type StorageFailureClass =
  | "not_found"
  | "ambiguous_404"
  | "bucket_not_found"
  | "access_denied"
  | "storage_unconfigured"
  | "timeout"
  | "other";

const ACCESS_DENIED_CODES = new Set(["AccessDenied", "AuthenticationFailed", "AuthorizationFailure", "InvalidAccessKeyId", "SignatureDoesNotMatch", "EACCES", "EPERM"]);
const TIMEOUT_CODES = new Set(["TimeoutError", "AbortError", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "RequestTimeout"]);
const NOT_FOUND_CODES = new Set(["NoSuchKey", "BlobNotFound", "ENOENT"]);

/**
 * Why a read produced no bytes, as one fixed word. Pass the error
 * downloadFile threw, or null when it answered null: a missing object, or
 * storage that is not configured, which the facade answers the same way.
 * `not_found` is only a store's object-specific answer (NoSuchKey, ENOENT);
 * a 404 that does not name the object (S3's bare NotFound, a gateway's page)
 * is `ambiguous_404`, and a missing bucket is `bucket_not_found`. Only the
 * store's fixed codes and HTTP status are read, never its message.
 */
export function storageFailureClass(failure: unknown): StorageFailureClass {
  if (failure === null || failure === undefined) return storageEnabled ? "not_found" : "storage_unconfigured";
  const seen = new Set<object>();
  let current: unknown = failure;
  for (let depth = 0; depth < 6 && current && typeof current === "object" && !seen.has(current); depth++) {
    seen.add(current);
    const item = current as { code?: unknown; name?: unknown; status?: unknown; statusCode?: unknown; $metadata?: { httpStatusCode?: unknown }; cause?: unknown };
    // Google Cloud Storage puts the HTTP status in `code`.
    const status = item.status ?? item.statusCode ?? item.$metadata?.httpStatusCode ?? item.code;
    for (const code of [item.code, item.name]) {
      if (typeof code !== "string") continue;
      if (ACCESS_DENIED_CODES.has(code)) return "access_denied";
      if (TIMEOUT_CODES.has(code)) return "timeout";
      if (NOT_FOUND_CODES.has(code)) return "not_found";
      if (code === "NoSuchBucket" || code === "ContainerNotFound") return "bucket_not_found";
      if (code === "NotFound") return "ambiguous_404";
    }
    if (status === 401 || status === 403) return "access_denied";
    if (status === 404) return "ambiguous_404";
    if (status === 408 || status === 504) return "timeout";
    current = item.cause;
  }
  return "other";
}

const STORAGE_FAILURE_KIND = {
  HEAD: "storage.head_failed",
  copy: "storage.copy_failed",
  upload: "storage.upload_failed",
  download: "storage.download_failed",
  delete: "storage.delete_failed",
  link: "storage.link_failed",
} as const satisfies Record<string, ErrorKind>;

export type StorageOperation = keyof typeof STORAGE_FAILURE_KIND;

/**
 * One object-storage call failed. The operation is the kind (one issue per
 * operation), the adapter's own error is the cause (its AWS/system code
 * reaches Sentry as `failure_code`); the key never leaves the process.
 */
export class StorageOperationError extends AppError {
  constructor(readonly operation: StorageOperation, options?: { cause?: unknown }) {
    super(STORAGE_FAILURE_KIND[operation], `Object storage ${operation} failed`, options);
  }
}

/**
 * A storage failure this facade absorbs: the caller gets null, as it does
 * when storage is not configured, so nothing above reports it. Report it
 * here, once, with the operation (and the SDK's code via the cause) on the
 * event, then log the SAME object: the console bridge recognises a reported
 * error and files no second, context-free "Failure in application".
 */
function requireStorageConfig(): void {
  if (!adapter.enabled) {
    throw new Error(adapter.configurationHint);
  }
}

/**
 * Fail closed for workflows where treating an unconfigured object store as an
 * empty/successful operation would discard the only durable deletion pointer.
 */
export function assertStorageConfigured(): void {
  requireStorageConfig();
}

// ---------------------------------------------------------------------------
// Upload
// ---------------------------------------------------------------------------

export async function uploadFile(
  key: string,
  content: ArrayBuffer,
  contentType: string,
): Promise<void> {
  requireStorageConfig();
  await adapter.uploadFile(key, content, contentType);
}

export async function uploadFileFromPath(
  key: string,
  filePath: string,
  contentType: string,
): Promise<void> {
  requireStorageConfig();
  try {
    await adapter.uploadFileFromPath(key, filePath, contentType);
  } catch (error) {
    throw new StorageOperationError("upload", { cause: error });
  }
}

/** A signed `PUT`: where the browser sends the file, and the headers it must send. */
export type SignedUpload = { url: string; headers: Record<string, string> };

/**
 * Presign a single direct browser `PUT`. The declared content type and byte
 * count are part of the signature, so the URL cannot be replayed with a
 * different body: the browser sets `Content-Length` from the body itself, and
 * any other size fails signature validation at the store.
 */
export async function getSignedUpload(
  key: string,
  contentType: string,
  expectedSizeBytes: number,
  expiresIn = 900,
): Promise<SignedUpload | null> {
  if (!adapter.enabled) return null;
  try {
    const url = await adapter.getSignedUploadUrl(
      key,
      contentType,
      expectedSizeBytes,
      expiresIn,
    );
    return url
      ? { url, headers: { "Content-Type": contentType, ...adapter.signedUploadHeaders } }
      : null;
  } catch (error) {
    // Thrown once with the SDK's own code on the cause; the route that
    // answers reports it. Logging and returning null here filed the failure
    // twice: once from storage, once from the caller's cause-less throw.
    throw new AppError(
      "storage.signed_url_failed",
      "Object storage signed upload URL failed",
      { cause: error },
    );
  }
}

export async function headFile(
  key: string,
): Promise<StoredObjectMetadata | null> {
  if (!adapter.enabled) return null;
  try {
    return await adapter.headFile(key);
  } catch (error) {
    // Thrown, not logged: the caller that catches this reports it, and a
    // console line here filed the same failure a second time.
    throw new StorageOperationError("HEAD", { cause: error });
  }
}

export async function copyFile(
  sourceKey: string,
  targetKey: string,
): Promise<void> {
  requireStorageConfig();
  try {
    await adapter.copyFile(sourceKey, targetKey);
  } catch (error) {
    throw new StorageOperationError("copy", { cause: error });
  }
}

// ---------------------------------------------------------------------------
// Download
// ---------------------------------------------------------------------------

export async function downloadFile(key: string): Promise<ArrayBuffer | null> {
  if (!adapter.enabled) return null;
  try {
    return await adapter.downloadFile(key);
  } catch (error) {
    // null is "not there" (the adapters translate a missing object); a
    // transport or permission failure is thrown so the caller's handler
    // reports it once, with the store's own code on the cause.
    throw new StorageOperationError("download", { cause: error });
  }
}

/**
 * Read an object the caller can go on without: a cached rendition, an
 * optional PDF copy, a fallback source. null for an object that is not
 * there, and null for a failure too, which is reported once here as a
 * warning with the store's code, because the caller will carry on and
 * nothing else would file it. A read the caller cannot do without uses
 * downloadFile, whose failure propagates to the handler that reports it.
 */
export async function downloadFileIfAvailable(
  key: string,
): Promise<ArrayBuffer | null> {
  return (await bestEffort(downloadFile(key), { what: "optional-read" })) ?? null;
}

/**
 * Lazily stream an object from the store. The read starts only when a consumer
 * reads from the returned stream, allowing archive writers to apply
 * backpressure without buffering whole files or opening every object
 * concurrently.
 */
export function createFileReadStream(key: string): Readable {
  return Readable.from(
    (async function* () {
      requireStorageConfig();
      try {
        const body = await adapter.openReadStream(key);
        if (!body) {
          throw new StorageOperationError("download");
        }
        for await (const chunk of body) {
          yield chunk;
        }
      } catch (error) {
        // Thrown, not logged (see headFile).
        if (error instanceof StorageOperationError) throw error;
        throw new StorageOperationError("download", { cause: error });
      }
    })(),
  );
}

function asDownloadError(error: unknown): StorageOperationError {
  return error instanceof StorageOperationError
    ? error
    : new StorageOperationError("download", { cause: error });
}

/**
 * Wait for one step of a storage read, but never longer than the read timeout
 * and never past an abort. The race settles even when the store has stalled
 * (and its own promise never settles), which is what lets a timed-out or
 * abandoned read be torn down instead of pinning its caller.
 */
function boundedStep<T>(step: Promise<T>, controller: AbortController): Promise<T> {
  // The losing side of the race may reject later; it is already handled.
  step.catch(() => undefined);
  const { signal } = controller;
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const onAbort = () => reject(signal.reason);
    const timer = setTimeout(() => {
      controller.abort(
        new DOMException("Object storage read timed out", "TimeoutError"),
      );
    }, storageReadTimeoutMs());
    signal.addEventListener("abort", onAbort, { once: true });
    step.then(resolve, reject).finally(() => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    });
  });
}

/**
 * Open an object for a streamed response (a download handed straight to the
 * client) without holding the whole object in memory.
 *
 * The object is opened, and its first chunk read, before this resolves, so a
 * store that cannot serve it fails HERE with a StorageOperationError while the
 * caller can still answer with an error status. After that, failures surface
 * as an error on the returned stream.
 *
 * Every wait on the store is bounded by the storage read timeout, and the
 * read is released (the request cancelled, the socket or file closed) when
 * the returned stream is destroyed, the timeout fires, or `signal` aborts.
 * Unlike downloadFile, the timeout bounds each wait on the store rather than
 * the whole transfer, so a slow client applying backpressure is not cut off.
 */
export async function openFileStream(
  key: string,
  options: { signal?: AbortSignal } = {},
): Promise<Readable> {
  requireStorageConfig();
  const controller = new AbortController();
  const outer = options.signal;
  const forward = () => controller.abort(outer?.reason);
  if (outer?.aborted) forward();
  else outer?.addEventListener("abort", forward, { once: true });
  const release = () => {
    controller.abort();
    outer?.removeEventListener("abort", forward);
  };

  let iterator: AsyncIterator<Uint8Array>;
  let first: IteratorResult<Uint8Array>;
  try {
    const body = await boundedStep(
      adapter.openReadStream(key, { signal: controller.signal }),
      controller,
    );
    if (!body) throw new StorageOperationError("download");
    iterator = body[Symbol.asyncIterator]();
    first = await boundedStep(iterator.next(), controller);
  } catch (error) {
    release();
    // Thrown, not logged (see headFile).
    throw asDownloadError(error);
  }

  let pending: IteratorResult<Uint8Array> | null = first;
  return new Readable({
    read() {
      const step = pending
        ? Promise.resolve(pending)
        : boundedStep(iterator.next(), controller);
      pending = null;
      step.then(
        (result) => {
          if (this.destroyed) return;
          this.push(result.done ? null : result.value);
        },
        (error) => {
          if (!this.destroyed) this.destroy(asDownloadError(error));
        },
      );
    },
    destroy(error, callback) {
      // Abort first: a store that is mid-read only lets go when its signal
      // fires, and return() on an iterator with a pending next() would wait
      // for that read to finish.
      release();
      iterator.return?.().catch(() => undefined);
      callback(error);
    },
  });
}

export async function listFiles(prefix: string): Promise<string[]> {
  if (!adapter.enabled) return [];
  return adapter.listFiles(prefix);
}

// ---------------------------------------------------------------------------
// Delete
// ---------------------------------------------------------------------------

export async function deleteFile(key: string): Promise<void> {
  if (!adapter.enabled) return;
  // An empty key names no object. Sent anyway, the SDK either rejects it
  // (a missing URI label) or, on some stores, addresses the bucket itself.
  if (!key) return;
  try {
    // The adapter resolves when the store itself says the object is already
    // gone (see deleteFile in ./storage/adapter.ts), so reaching this catch
    // means the delete genuinely failed.
    await adapter.deleteFile(key);
  } catch (error) {
    // Same shape as HEAD/copy/download failures: the operation is named and
    // the SDK error (with its errno or S3 code) is the cause, which is where
    // the Sentry privacy boundary reads storage_operation and failure_code.
    throw new StorageOperationError("delete", { cause: error });
  }
}

/**
 * Delete an object the caller can live without but must not leak (a
 * rollback, a cancelled upload's staging blob). A failure here is not the
 * caller's failure, so instead of `.catch(() => {})` it is reported as a
 * warning grouped by `stage`. The key never goes on the event: keys embed
 * the user's original filename.
 */
export function deleteFileBestEffort(
  key: string,
  stage: string,
): Promise<void | undefined> {
  return deleteFilesBestEffort([key], stage);
}

/**
 * Best-effort delete of several objects that belong to ONE operation (an
 * upload's staging and sealed copies). Every key is attempted, but the
 * operation reports at most one warning: when storage is unreachable or the
 * credentials are wrong, every key fails for the same reason, and one event
 * per key only multiplies the noise (MIKE-BACKEND-5/6 arrived in pairs).
 * Null/empty keys are skipped: there is nothing to delete.
 */
export function deleteFilesBestEffort(
  keys: ReadonlyArray<string | null | undefined>,
  stage: string,
): Promise<void | undefined> {
  const targets = keys.filter((key): key is string => !!key);
  if (targets.length === 0) return Promise.resolve();
  const work = Promise.allSettled(targets.map((key) => deleteFile(key))).then(
    (results) => {
      const failed = results.find(
        (result): result is PromiseRejectedResult => result.status === "rejected",
      );
      if (failed) throw failed.reason;
    },
  );
  return bestEffort(work, {
    what: stage,
    tags: { component: "storage", stage, storage_operation: "delete" },
  });
}

// ---------------------------------------------------------------------------
// Signed URL (pre-signed for temporary direct access)
// ---------------------------------------------------------------------------

export async function getSignedUrl(
  key: string,
  expiresIn = 3600,
  downloadFilename?: string,
): Promise<string | null> {
  if (!adapter.enabled) return null;
  try {
    // Override the response Content-Disposition so the browser uses this
    // filename on download, instead of the last path segment of the storage
    // key (which includes the document UUID). The `download` attribute on <a>
    // is ignored for cross-origin URLs, so we have to set it server-side.
    const responseContentDisposition = downloadFilename
      ? buildContentDisposition("attachment", downloadFilename)
      : undefined;
    return await adapter.getSignedUrl(
      key,
      expiresIn,
      responseContentDisposition,
      downloadFilename,
    );
  } catch (error) {
    throw new AppError(
      "storage.signed_url_failed",
      "Object storage signed URL failed",
      { cause: error },
    );
  }
}

// ---------------------------------------------------------------------------
// Files kept in a folder of the person's own (the desktop app)
// ---------------------------------------------------------------------------

function localFileStore(): NonNullable<StorageAdapter["localFiles"]> {
  requireStorageConfig();
  if (!adapter.localFiles) {
    throw new StorageOperationError("link", {
      cause: new Error("this storage does not keep files in the person's folders"),
    });
  }
  return adapter.localFiles;
}

/** The file on this computer that `key` is kept in, or null. */
export function localFilePath(key: string): string | null {
  if (!adapter.enabled || !adapter.localFiles) return null;
  return adapter.localFiles.linkedPath(key);
}

/** Keep `key` in the file at `target` from now on. Its bytes are not copied. */
export async function linkLocalFile(key: string, target: string): Promise<void> {
  const store = localFileStore();
  try {
    await store.link(key, target);
  } catch (error) {
    throw new StorageOperationError("link", { cause: error });
  }
}

/** Move the bytes stored under `key` to a new file at `target` and keep them there. */
export async function moveToLocalFile(key: string, target: string): Promise<void> {
  const store = localFileStore();
  try {
    await store.moveInto(key, target);
  } catch (error) {
    throw new StorageOperationError("link", { cause: error });
  }
}

/** Stop keeping `key` in a file. The file is left where it is. */
export async function unlinkLocalFile(key: string): Promise<void> {
  const store = localFileStore();
  try {
    await store.unlink(key);
  } catch (error) {
    throw new StorageOperationError("link", { cause: error });
  }
}

// ---------------------------------------------------------------------------
// Storage key helpers
// ---------------------------------------------------------------------------

export function storageKey(
  userId: string,
  docId: string,
  filename: string,
): string {
  return `documents/${userId}/${docId}/source${storageExtension(filename, ".bin")}`;
}

export function generatedDocKey(
  userId: string,
  docId: string,
  filename: string,
): string {
  return `generated/${userId}/${docId}/generated${storageExtension(filename, ".docx")}`;
}

export function versionStorageKey(
  userId: string,
  docId: string,
  versionSlug: string,
  filename: string,
): string {
  return `documents/${userId}/${docId}/versions/${versionSlug}${storageExtension(filename, ".bin")}`;
}

/**
 * Cache slot for a document version's extracted plain text (see the
 * document.precompute_text job). Keyed by version id alone: versions are
 * immutable apart from two in-place rewrite sites, both of which invalidate
 * this key, so the version id fully identifies the bytes the text came from.
 */
export function extractedTextKey(versionId: string): string {
  return `extracted-text/${versionId}.txt`;
}

function storageExtension(filename: string, fallback: string): string {
  const lastDot = filename.lastIndexOf(".");
  if (lastDot < 0) return fallback;
  const ext = filename.slice(lastDot).toLowerCase();
  return /^\.[a-z0-9]{1,16}$/.test(ext) ? ext : fallback;
}

// ---------------------------------------------------------------------------
// Streamed signed uploads (filesystem driver)
// ---------------------------------------------------------------------------

/**
 * Redeem a backend-minted upload capability by streaming the request body
 * into storage. Only the filesystem driver mints those capabilities (an S3
 * store takes the browser's presigned PUT directly), so a transport without
 * writeBlobFromStream rejects the call rather than silently dropping bytes.
 */
export async function writeBlobFromStream(
  key: string,
  body: Readable,
  maxBytes: number,
): Promise<number> {
  if (!adapter.writeBlobFromStream) {
    throw new Error("writeBlobFromStream is only available on the fs driver");
  }
  requireStorageConfig();
  return adapter.writeBlobFromStream(key, body, maxBytes);
}

/** Remove a partially written blob after a failed or oversized upload. */
export async function discardBlob(key: string): Promise<void> {
  await adapter.discardBlob?.(key);
}
