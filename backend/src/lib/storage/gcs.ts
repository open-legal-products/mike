/**
 * Google Cloud Storage adapter (`STORAGE_DRIVER=gcs`).
 *
 * EXPERIMENTAL: tested against an emulator (fake-gcs-server) only, which does
 * not check signatures. What is missing is listed in docs/deployment.md,
 * "Google Cloud Storage".
 *
 * Required env vars:
 *   GCS_BUCKET_NAME — bucket name. It must exist and be private.
 *
 * Credentials are Google's Application Default Credentials: the service
 * account of the machine it runs on, or the key file that
 * GOOGLE_APPLICATION_CREDENTIALS names. Without a key file, signing browser
 * URLs needs the iam.serviceAccounts.signBlob permission.
 *
 * The bucket setting and the default credentials follow two forks that run on
 * GCS (augment-cro/Eulex-desk, amal66/mike). Both answer a failure like a
 * missing object; here a failure is thrown, or a failed delete would be
 * recorded as done.
 *
 * A signed upload URL binds the content type but not the size. The
 * upload-session seal step (modules/uploads) checks both.
 */

import type { StorageAdapter } from "./adapter";
import { collectBody, releaseOnAbort } from "./body";
import { storageReadTimeoutMs } from "./timeouts";

/**
 * Google answers a missing object and a missing bucket with the same 404 and
 * reason; only the message says which. Anything that does not name the object
 * stays a failure (see deleteFile in ./s3.ts).
 */
export function isMissingObject(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  return Number(code) === 404 && typeof message === "string" && /\bNo such object\b/i.test(message);
}

export function createGcsStorageAdapter(): StorageAdapter {
  const bucketName = process.env.GCS_BUCKET_NAME?.trim();

  // Loaded on first use, so installs on another store never load the SDK.
  async function connect() {
    const { Storage } = await import("@google-cloud/storage");
    return new Storage().bucket(bucketName!);
  }
  let cachedBucket: ReturnType<typeof connect> | undefined;
  const bucket = () => (cachedBucket ??= connect());

  return {
    enabled: Boolean(bucketName),
    configurationHint: "GCS_BUCKET_NAME must be set for STORAGE_DRIVER=gcs",

    async uploadFile(key, content, contentType) {
      await (await bucket()).file(key).save(Buffer.from(content), {
        contentType,
        resumable: false,
      });
    },

    async uploadFileFromPath(key, filePath, contentType) {
      await (await bucket()).upload(filePath, {
        destination: key,
        contentType,
        resumable: false,
      });
    },

    async getSignedUploadUrl(key, contentType, _expectedSizeBytes, expiresIn) {
      const [url] = await (await bucket()).file(key).getSignedUrl({
        version: "v4",
        action: "write",
        expires: Date.now() + expiresIn * 1000,
        contentType,
      });
      return url;
    },

    async downloadFile(key) {
      const signal = AbortSignal.timeout(storageReadTimeoutMs());
      try {
        return await collectBody((await bucket()).file(key).createReadStream(), signal);
      } catch (error) {
        if (isMissingObject(error)) return null;
        throw error;
      }
    },

    async openReadStream(key, options) {
      const body = (await bucket()).file(key).createReadStream();
      releaseOnAbort(body, options?.signal);
      return body;
    },

    async headFile(key) {
      try {
        const [metadata] = await (await bucket()).file(key).getMetadata();
        return {
          size: Number(metadata.size ?? 0),
          // Google's JSON answer leaves off the quotes an ETag header needs.
          etag: metadata.etag ? `"${metadata.etag.replace(/^"|"$/g, "")}"` : null,
          contentType: metadata.contentType ?? null,
        };
      } catch (error) {
        if (isMissingObject(error)) return null;
        throw error;
      }
    },

    async listFiles(prefix) {
      const [files] = await (await bucket()).getFiles({ prefix });
      return files.map((file) => file.name);
    },

    async copyFile(sourceKey, targetKey) {
      const files = await bucket();
      await files.file(sourceKey).copy(files.file(targetKey));
    },

    async deleteFile(key) {
      try {
        await (await bucket()).file(key).delete();
      } catch (error) {
        if (!isMissingObject(error)) throw error;
      }
    },

    async getSignedUrl(key, expiresIn, responseContentDisposition) {
      const [url] = await (await bucket()).file(key).getSignedUrl({
        version: "v4",
        action: "read",
        expires: Date.now() + expiresIn * 1000,
        responseDisposition: responseContentDisposition,
      });
      return url;
    },
  };
}
