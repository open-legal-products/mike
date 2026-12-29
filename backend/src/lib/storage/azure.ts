/**
 * Azure Blob Storage adapter (`STORAGE_DRIVER=azure`).
 *
 * EXPERIMENTAL: tested against Microsoft's emulator (Azurite) only. What is
 * missing is listed in docs/deployment.md, "Azure Blob Storage".
 *
 * Required env vars:
 *   AZURE_STORAGE_CONNECTION_STRING — the storage account's connection string,
 *                                     with its AccountKey (signs browser URLs)
 * Optional:
 *   AZURE_STORAGE_CONTAINER_NAME — container name (default: "mike"). It must
 *                                  exist and be private.
 *
 * Two forks run on Azure Blob (Altien/mikeOssAzure, steueranwalt/mikeoss). The
 * connection string and the rule that only BlobNotFound means "gone" follow
 * them. They send browser transfers through the backend; this one signs URLs,
 * as Mike's other cloud drivers do.
 *
 * A signed upload URL (SAS) does not bind the body's size or type. The
 * upload-session seal step (modules/uploads) checks both, as it does for
 * Supabase Storage.
 */

import type { Readable } from "node:stream";
import type { StorageAdapter } from "./adapter";
import { collectBody, releaseOnAbort } from "./body";
import { hasAzureAccountKey } from "../storageSettings";
import { storageReadTimeoutMs } from "./timeouts";

/**
 * Only Azure's answer about this blob means it is gone. ContainerNotFound, or
 * a proxy's bare 404, says nothing about it (see deleteFile in ./s3.ts).
 */
export function isMissingBlob(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { code, details } = error as {
    code?: unknown;
    details?: { errorCode?: unknown } | null;
  };
  return code === "BlobNotFound" || details?.errorCode === "BlobNotFound";
}

export function createAzureStorageAdapter(): StorageAdapter {
  const connectionString = process.env.AZURE_STORAGE_CONNECTION_STRING?.trim();
  const containerName = process.env.AZURE_STORAGE_CONTAINER_NAME?.trim() || "mike";

  // Loaded on first use, so installs on another store never load the SDK.
  const sdk = () => import("@azure/storage-blob");
  async function connect() {
    const { BlobServiceClient } = await sdk();
    return BlobServiceClient.fromConnectionString(connectionString!).getContainerClient(containerName);
  }
  let cachedContainer: ReturnType<typeof connect> | undefined;
  const container = () => (cachedContainer ??= connect());

  async function open(key: string, abortSignal?: AbortSignal): Promise<Readable | null> {
    try {
      const response = await (await container())
        .getBlobClient(key)
        .download(0, undefined, { abortSignal });
      return (response.readableStreamBody as Readable | undefined) ?? null;
    } catch (error) {
      if (isMissingBlob(error)) return null;
      throw error;
    }
  }

  async function signedUrl(
    key: string,
    permissions: "r" | "cw",
    expiresIn: number,
    contentDisposition?: string,
  ): Promise<string> {
    const [{ BlobSASPermissions, SASProtocol }, client] = await Promise.all([sdk(), container()]);
    const blob = client.getBlobClient(key);
    return blob.generateSasUrl({
      permissions: BlobSASPermissions.parse(permissions),
      expiresOn: new Date(Date.now() + expiresIn * 1000),
      // Plain http is only ever the local emulator.
      protocol: blob.url.startsWith("https:") ? SASProtocol.Https : SASProtocol.HttpsAndHttp,
      contentDisposition,
    });
  }

  return {
    enabled: hasAzureAccountKey(connectionString),
    configurationHint:
      "AZURE_STORAGE_CONNECTION_STRING, with an AccountKey, must be set for STORAGE_DRIVER=azure",
    // Azure refuses a PUT that does not say which kind of blob it creates.
    signedUploadHeaders: { "x-ms-blob-type": "BlockBlob" },

    async uploadFile(key, content, contentType) {
      await (await container()).getBlockBlobClient(key).uploadData(Buffer.from(content), {
        blobHTTPHeaders: { blobContentType: contentType },
      });
    },

    async uploadFileFromPath(key, filePath, contentType) {
      await (await container()).getBlockBlobClient(key).uploadFile(filePath, {
        blobHTTPHeaders: { blobContentType: contentType },
      });
    },

    async getSignedUploadUrl(key, _contentType, _expectedSizeBytes, expiresIn) {
      return await signedUrl(key, "cw", expiresIn);
    },

    async downloadFile(key) {
      const signal = AbortSignal.timeout(storageReadTimeoutMs());
      const body = await open(key, signal);
      return body && (await collectBody(body, signal));
    },

    async openReadStream(key, options) {
      const body = await open(key, options?.signal);
      if (body) releaseOnAbort(body, options?.signal);
      return body;
    },

    async headFile(key) {
      try {
        const properties = await (await container()).getBlobClient(key).getProperties();
        return {
          size: properties.contentLength ?? 0,
          etag: properties.etag ?? null,
          contentType: properties.contentType ?? null,
        };
      } catch (error) {
        if (isMissingBlob(error)) return null;
        throw error;
      }
    },

    async listFiles(prefix) {
      const keys: string[] = [];
      for await (const blob of (await container()).listBlobsFlat({ prefix })) keys.push(blob.name);
      return keys;
    },

    async copyFile(sourceKey, targetKey) {
      const client = await container();
      // Within one account Azure copies on its own side, and the account key
      // authorizes the source. It keeps the content type.
      const copy = await client
        .getBlobClient(targetKey)
        .beginCopyFromURL(client.getBlobClient(sourceKey).url, { intervalInMs: 500 });
      const { copyStatus } = await copy.pollUntilDone();
      if (copyStatus !== "success") throw new Error("Azure Blob Storage did not finish the copy");
    },

    async deleteFile(key) {
      try {
        await (await container()).getBlobClient(key).delete();
      } catch (error) {
        if (!isMissingBlob(error)) throw error;
      }
    },

    async getSignedUrl(key, expiresIn, responseContentDisposition) {
      return await signedUrl(key, "r", expiresIn, responseContentDisposition);
    },
  };
}
