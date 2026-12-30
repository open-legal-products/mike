/**
 * Storage adapter that reaches object storage through the storage broker
 * (src/storageBroker.ts) instead of holding the bucket's keys.
 *
 * Selected by STORAGE_BROKER_URL in the API process (see ../storage.ts). Each
 * call presents the current request's user token (lib/requestContext.ts); the
 * broker asks the database, as that user, what the token may do with the key.
 * A call with no signed-in user in context is refused here, before anything
 * is sent: the API has no identity of its own to fall back on.
 *
 * The API holds no bucket key and no download-signing secret in this mode, so
 * download links are signed and verified by the broker as well
 * (signDownloadLinkViaBroker / redeemDownloadLinkViaBroker), and the
 * filesystem driver's blob capabilities are redeemed by it
 * (openBlobViaBroker / storeBlobViaBroker).
 */

import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable } from "node:stream";
import { currentRequestContext } from "../requestContext";
import type { StorageAdapter, StoredObjectMetadata } from "./adapter";
import {
  BROKER_ERROR_CODES,
  BROKER_HEADERS,
  BROKER_ROUTES,
  isFixedErrorCode,
} from "./brokerProtocol";
import { storageReadTimeoutMs } from "./timeouts";

/**
 * The broker refused an operation, or could not perform it. `code` is a
 * BROKER_ERROR_CODES value or the store's own fixed code and `status` the
 * HTTP status, which is what storageFailureClass in ../storage.ts reads.
 */
export class StorageBrokerError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
  ) {
    super(`Storage broker refused the operation (${code})`);
    this.name = "StorageBrokerError";
  }
}

/** Writes may carry large bodies; they get a longer bound than reads. */
const WRITE_TIMEOUT_MS = 10 * 60_000;

function accessToken(): string {
  const context = currentRequestContext();
  // What the broker hands the database for this user: the access token, or
  // where requireAuth chose another form for it (lib/auth/credential.ts), that.
  const token = context?.accessToken && (context.storageCredential?.() ?? context.accessToken);
  if (!token) {
    // Fail closed: storage reached outside a signed-in request (a boot task,
    // a route without requireAuth) has no user to act for.
    throw new StorageBrokerError(BROKER_ERROR_CODES.unauthenticated, 401);
  }
  return token;
}

async function errorFrom(response: Response): Promise<StorageBrokerError> {
  let code: string = BROKER_ERROR_CODES.storeFailed;
  if (response.headers.get("content-type")?.includes("application/json")) {
    try {
      const body = (await response.json()) as { code?: unknown };
      if (isFixedErrorCode(body.code)) code = body.code;
    } catch {
      // A body that is not the broker's JSON leaves the default code.
    }
  } else {
    await response.body?.cancel().catch(() => undefined);
  }
  if (response.status === 404 && code === BROKER_ERROR_CODES.storeFailed) {
    code = BROKER_ERROR_CODES.missing;
  }
  return new StorageBrokerError(code, response.status);
}

function combinedSignal(timeoutMs: number, outer?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return outer ? AbortSignal.any([timeout, outer]) : timeout;
}

export type BrokerClientOptions = {
  /** Base URL of the broker, e.g. http://storage-broker:3002 */
  baseUrl: string;
  /** For tests: the fetch to use. */
  fetch?: typeof fetch;
};

export function createBrokerClient(options: BrokerClientOptions) {
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const doFetch = options.fetch ?? fetch;

  async function call(
    path: string,
    init: Omit<RequestInit, "signal"> & {
      token?: string | null;
      timeoutMs?: number;
      signal?: AbortSignal;
      /** Required by fetch for a streamed request body. */
      duplex?: "half";
    },
  ): Promise<Response> {
    const headers = new Headers(init.headers);
    if (init.token) headers.set("authorization", `Bearer ${init.token}`);
    const { token: _token, timeoutMs: _timeout, signal: _signal, ...rest } = init;
    return doFetch(`${baseUrl}${path}`, {
      ...(rest as RequestInit),
      headers,
      signal: combinedSignal(init.timeoutMs ?? storageReadTimeoutMs(), init.signal),
    });
  }

  async function json<T>(
    path: string,
    body: unknown,
    token: string | null,
  ): Promise<T> {
    const response = await call(path, {
      method: "POST",
      token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw await errorFrom(response);
    return (await response.json()) as T;
  }

  const objectPath = (key: string) =>
    `${BROKER_ROUTES.object}?key=${encodeURIComponent(key)}`;

  const adapter: StorageAdapter = {
    enabled: true,
    configurationHint:
      "STORAGE_BROKER_URL must point at a running storage broker",

    async uploadFile(key, content, contentType) {
      const token = accessToken();
      const response = await call(objectPath(key), {
        method: "PUT",
        token,
        timeoutMs: WRITE_TIMEOUT_MS,
        headers: {
          "content-type": "application/octet-stream",
          [BROKER_HEADERS.writeContentType]: contentType,
        },
        body: Buffer.from(content),
      });
      if (!response.ok) throw await errorFrom(response);
      await response.body?.cancel();
    },

    async uploadFileFromPath(key, filePath, contentType) {
      const token = accessToken();
      const { size } = await stat(filePath);
      const body = createReadStream(filePath);
      try {
        const response = await call(objectPath(key), {
          method: "PUT",
          token,
          timeoutMs: WRITE_TIMEOUT_MS,
          headers: {
            "content-type": "application/octet-stream",
            "content-length": String(size),
            [BROKER_HEADERS.writeContentType]: contentType,
          },
          body: Readable.toWeb(body) as ReadableStream,
          duplex: "half",
        });
        if (!response.ok) throw await errorFrom(response);
        await response.body?.cancel();
      } finally {
        if (!body.destroyed) body.destroy();
      }
    },

    async getSignedUploadUrl(key, contentType, expectedSizeBytes, expiresIn) {
      const { url } = await json<{ url: string | null }>(
        BROKER_ROUTES.signedUploadUrl,
        { key, contentType, sizeBytes: expectedSizeBytes, expiresIn },
        accessToken(),
      );
      return url;
    },

    async downloadFile(key) {
      const token = accessToken();
      const response = await call(objectPath(key), { method: "GET", token });
      if (response.status === 404) {
        const error = await errorFrom(response);
        if (error.code === BROKER_ERROR_CODES.missing) return null;
        throw error;
      }
      if (!response.ok) throw await errorFrom(response);
      return await response.arrayBuffer();
    },

    async openReadStream(key, options) {
      const token = accessToken();
      const response = await call(objectPath(key), {
        method: "GET",
        token,
        // The facade bounds each wait on the stream; this bounds nothing
        // beyond the caller's own signal.
        timeoutMs: 24 * 60 * 60_000,
        signal: options?.signal,
      });
      if (!response.ok) throw await errorFrom(response);
      if (!response.body) return null;
      return Readable.fromWeb(response.body as never) as AsyncIterable<Uint8Array>;
    },

    async headFile(key): Promise<StoredObjectMetadata | null> {
      const token = accessToken();
      const response = await call(objectPath(key), { method: "HEAD", token });
      if (response.status === 404) return null;
      if (!response.ok) {
        // A HEAD answer has no body: the status is all there is.
        throw new StorageBrokerError(
          response.status === 403
            ? BROKER_ERROR_CODES.denied
            : response.status === 401
              ? BROKER_ERROR_CODES.unauthenticated
              : BROKER_ERROR_CODES.storeFailed,
          response.status,
        );
      }
      const size = Number(response.headers.get(BROKER_HEADERS.size));
      return {
        size: Number.isFinite(size) ? size : 0,
        etag: response.headers.get(BROKER_HEADERS.etag),
        contentType: response.headers.get(BROKER_HEADERS.contentType),
      };
    },

    async listFiles(prefix) {
      const token = accessToken();
      const response = await call(
        `${BROKER_ROUTES.list}?prefix=${encodeURIComponent(prefix)}`,
        { method: "GET", token },
      );
      if (!response.ok) throw await errorFrom(response);
      const body = (await response.json()) as { keys?: unknown };
      return Array.isArray(body.keys)
        ? body.keys.filter((key): key is string => typeof key === "string")
        : [];
    },

    async copyFile(sourceKey, targetKey) {
      await json<unknown>(
        BROKER_ROUTES.copy,
        { source: sourceKey, target: targetKey },
        accessToken(),
      );
    },

    async deleteFile(key) {
      const token = accessToken();
      const response = await call(objectPath(key), { method: "DELETE", token });
      if (!response.ok) throw await errorFrom(response);
      await response.body?.cancel();
    },

    async getSignedUrl(key, expiresIn, _responseContentDisposition, downloadFilename) {
      // The broker builds the Content-Disposition from the filename itself,
      // so a header value is never taken from the API.
      const { url } = await json<{ url: string | null }>(
        BROKER_ROUTES.signedUrl,
        { key, expiresIn, downloadFilename: downloadFilename ?? null },
        accessToken(),
      );
      return url;
    },
  };

  return {
    adapter,

    /** A non-expiring chat download token for `key`, signed by the broker. */
    async signDownloadLink(key: string, filename: string): Promise<string> {
      const { token } = await json<{ token: string }>(
        BROKER_ROUTES.signLink,
        { key, filename },
        accessToken(),
      );
      return token;
    },

    /**
     * The object a download link names, or null when the link's signature
     * does not hold or the signed-in user may no longer read the object.
     */
    async redeemDownloadLink(
      link: string,
    ): Promise<{ key: string; filename: string } | null> {
      const token = accessToken();
      const response = await call(BROKER_ROUTES.redeemLink, {
        method: "POST",
        token,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: link }),
      });
      if (response.status === 404 || response.status === 403 || response.status === 400) {
        await response.body?.cancel();
        return null;
      }
      if (!response.ok) throw await errorFrom(response);
      return (await response.json()) as { key: string; filename: string };
    },

    /**
     * Redeem a filesystem blob capability (GET or HEAD). No user token: the
     * capability is the authorisation. Resolves null for an invalid link or a
     * missing object.
     */
    async openBlob(
      blobToken: string,
      method: "GET" | "HEAD",
      signal?: AbortSignal,
    ): Promise<
      | {
          metadata: StoredObjectMetadata;
          filename: string;
          body: Readable | null;
        }
      | null
    > {
      const response = await call(
        `${BROKER_ROUTES.blobs}/${encodeURIComponent(blobToken)}`,
        { method, token: null, timeoutMs: 24 * 60 * 60_000, signal },
      );
      if (response.status === 404 || response.status === 403) {
        await response.body?.cancel().catch(() => undefined);
        return null;
      }
      if (!response.ok) throw await errorFrom(response);
      const size = Number(response.headers.get(BROKER_HEADERS.size));
      return {
        metadata: {
          size: Number.isFinite(size) ? size : 0,
          etag: response.headers.get(BROKER_HEADERS.etag),
          contentType: response.headers.get(BROKER_HEADERS.contentType),
        },
        filename: decodeURIComponent(
          response.headers.get(BROKER_HEADERS.filename) ?? "download",
        ),
        body:
          method === "GET" && response.body
            ? Readable.fromWeb(response.body as never)
            : null,
      };
    },

    /** Redeem a filesystem upload capability by streaming `body` to it. */
    async storeBlob(
      blobToken: string,
      contentType: string,
      body: Readable,
    ): Promise<"stored" | "invalid_link" | "size_mismatch" | "type_mismatch"> {
      const response = await call(
        `${BROKER_ROUTES.blobs}/${encodeURIComponent(blobToken)}`,
        {
          method: "PUT",
          token: null,
          timeoutMs: WRITE_TIMEOUT_MS,
          headers: { "content-type": contentType || "application/octet-stream" },
          body: Readable.toWeb(body) as ReadableStream,
          duplex: "half",
        },
      );
      if (response.ok) {
        await response.body?.cancel();
        return "stored";
      }
      const error = await errorFrom(response);
      if (error.code === BROKER_ERROR_CODES.invalidLink) return "invalid_link";
      if (error.code === BROKER_ERROR_CODES.tooLarge) return "size_mismatch";
      if (error.code === BROKER_ERROR_CODES.invalid) return "type_mismatch";
      throw error;
    },
  };
}

export type BrokerClient = ReturnType<typeof createBrokerClient>;

/**
 * The broker URL this process should use, or null to use a direct adapter.
 * Only the API process uses the broker: the worker has no user to act for
 * and keeps its own keys (lib/roleSecrets.ts).
 */
export function storageBrokerUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const value = env.STORAGE_BROKER_URL?.trim();
  return value ? value : null;
}
