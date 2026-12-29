/**
 * S3-protocol storage adapter — Cloudflare R2 in production, RustFS in the
 * local compose stack, MinIO in CI. Any S3-compatible service works.
 *
 * Required env vars (each but S3_REGION also has an older R2_* name; see
 * ../storageSettings.ts):
 *   S3_ENDPOINT_URL      — https://<account-id>.r2.cloudflarestorage.com
 *   S3_ACCESS_KEY_ID     — access key id
 *   S3_SECRET_ACCESS_KEY — secret access key
 * Optional:
 *   S3_BUCKET_NAME       — bucket name (default: "mike")
 *   S3_REGION            — the bucket's region (default: "auto", which R2,
 *                          RustFS and MinIO accept; Amazon S3 needs the real one)
 *   S3_PUBLIC_ENDPOINT_URL — origin browsers reach, when it differs from the
 *                            server-side endpoint (presigned uploads and downloads)
 */

import {
  S3Client,
  PutObjectCommand,
  CopyObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
} from "@aws-sdk/client-s3";
import * as S3Commands from "@aws-sdk/client-s3";
import { getSignedUrl as awsGetSignedUrl } from "@aws-sdk/s3-request-presigner";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import type { StorageAdapter } from "./adapter";
import { releaseOnAbort } from "./body";
import { s3BrowserEndpoint, s3Setting } from "../storageSettings";
import { storageReadTimeoutMs } from "./timeouts";

const GetObjectCommand = (S3Commands as any).GetObjectCommand;

// The SDK defaults to computing a CRC32 checksum for every PutObject. When a
// request is only presigned, that checksum is computed over the *empty*
// signable body and hoisted into the query string, so a checksum-validating
// store rejects the browser's real body. Only send a checksum where the S3
// operation actually requires one.
const CHECKSUM_DEFAULTS = {
  requestChecksumCalculation: "WHEN_REQUIRED",
  responseChecksumValidation: "WHEN_REQUIRED",
} as const;

export function createS3StorageAdapter(): StorageAdapter {
  const bucket = s3Setting("bucket")?.value ?? "mike";
  const enabled = Boolean(
    s3Setting("endpoint") && s3Setting("accessKeyId") && s3Setting("secretAccessKey"),
  );

  function createClient(endpoint: string): S3Client {
    return new S3Client({
      region: s3Setting("region")?.value ?? "auto",
      endpoint,
      forcePathStyle: true,
      ...CHECKSUM_DEFAULTS,
      credentials: {
        accessKeyId: s3Setting("accessKeyId")!.value,
        secretAccessKey: s3Setting("secretAccessKey")!.value,
      },
    });
  }

  let cachedClient: S3Client | undefined;
  function client(): S3Client {
    cachedClient ??= createClient(s3Setting("endpoint")!.value);
    return cachedClient;
  }

  // Every URL presigned for the *browser* must be signed against an endpoint
  // the browser can actually reach. Self-hosted deploys talk to storage over
  // the compose network (http://storage:9000) — a hostname that only resolves
  // inside Docker — and an S3 signature is bound to the host it was signed
  // for, so the URL cannot be rewritten after the fact. S3_PUBLIC_ENDPOINT_URL
  // lets those deploys sign against the host-published endpoint; cloud R2/S3
  // endpoints are already public, so it falls back to S3_ENDPOINT_URL and
  // nothing changes there. Used for both direct-upload PUTs and presigned
  // downloads.
  let cachedBrowserSigningClient:
    | { endpoint: string; client: S3Client }
    | undefined;
  function browserSigningClient(): S3Client {
    const endpoint = s3BrowserEndpoint()!.value;
    if (cachedBrowserSigningClient?.endpoint === endpoint) {
      return cachedBrowserSigningClient.client;
    }
    const signingClient = createClient(endpoint);
    cachedBrowserSigningClient = { endpoint, client: signingClient };
    return signingClient;
  }

  return {
    enabled,
    configurationHint:
      "S3_ENDPOINT_URL, S3_ACCESS_KEY_ID, and S3_SECRET_ACCESS_KEY must be set",

    async uploadFile(key, content, contentType) {
      await client().send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: Buffer.from(content),
          ContentType: contentType,
        }),
      );
    },

    async uploadFileFromPath(key, filePath, contentType) {
      const metadata = await stat(filePath);
      const body = createReadStream(filePath);
      try {
        await client().send(
          new PutObjectCommand({
            Bucket: bucket,
            Key: key,
            Body: body,
            ContentLength: metadata.size,
            ContentType: contentType,
          }),
        );
      } finally {
        if (!body.destroyed) body.destroy();
      }
    },

    async getSignedUploadUrl(key, contentType, expectedSizeBytes, expiresIn) {
      return await awsGetSignedUrl(
        browserSigningClient(),
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          ContentType: contentType,
          ContentLength: expectedSizeBytes,
        }),
        {
          expiresIn,
          signableHeaders: new Set(["content-type", "content-length"]),
        },
      );
    },

    async downloadFile(key) {
      // See ./timeouts.ts. Aborting tears the socket down mid-body too.
      const abortSignal = AbortSignal.timeout(storageReadTimeoutMs());
      let response: any;
      try {
        response = await client().send(
          new GetObjectCommand({ Bucket: bucket, Key: key }),
          { abortSignal },
        );
      } catch (error) {
        // A missing object is an answer (null), the same translation as
        // headFile: GET names it NoSuchKey. Anything else is a failure.
        if ((error as { name?: unknown } | null)?.name === "NoSuchKey") return null;
        throw error;
      }
      if (!response.Body) return null;
      releaseOnAbort(response.Body, abortSignal);
      const bytes = await response.Body.transformToByteArray();
      return bytes.buffer as ArrayBuffer;
    },

    async openReadStream(key, options) {
      const abortSignal = options?.signal;
      const response = (await client().send(
        new GetObjectCommand({ Bucket: bucket, Key: key }),
        abortSignal ? { abortSignal } : undefined,
      )) as any;
      const body = response.Body;
      if (!body) return null;
      // The SDK's signal covers the request; once the body is flowing, tear
      // the socket down here so an abort never leaves it half-read.
      releaseOnAbort(body, abortSignal);
      return body as AsyncIterable<Uint8Array>;
    },

    async headFile(key) {
      try {
        const response = await client().send(
          new HeadObjectCommand({ Bucket: bucket, Key: key }),
        );
        return {
          size: response.ContentLength ?? 0,
          etag: response.ETag ?? null,
          contentType: response.ContentType ?? null,
        };
      } catch (error) {
        // A missing object is an expected answer, not a transport failure —
        // translate it here, where the protocol's 404 shape is known.
        const status = (error as { $metadata?: { httpStatusCode?: number } })
          .$metadata?.httpStatusCode;
        if (status === 404) return null;
        throw error;
      }
    },

    async listFiles(prefix) {
      const keys: string[] = [];
      let ContinuationToken: string | undefined;
      do {
        const response = await client().send(
          new ListObjectsV2Command({
            Bucket: bucket,
            Prefix: prefix,
            ContinuationToken,
          }),
        );
        for (const item of response.Contents ?? []) {
          if (item.Key) keys.push(item.Key);
        }
        ContinuationToken = response.NextContinuationToken;
      } while (ContinuationToken);
      return keys;
    },

    async copyFile(sourceKey, targetKey) {
      const copySource = encodeURIComponent(`${bucket}/${sourceKey}`).replace(
        /%2F/g,
        "/",
      );
      await client().send(
        new CopyObjectCommand({
          Bucket: bucket,
          Key: targetKey,
          CopySource: copySource,
        }),
      );
    },

    async deleteFile(key) {
      try {
        await client().send(
          new DeleteObjectCommand({ Bucket: bucket, Key: key }),
        );
      } catch (error) {
        // "The object is not there" is the outcome a delete asks for, but
        // only the store's own answer to that effect may count. S3, R2 and
        // MinIO answer a DeleteObject on a missing key with 204; an
        // S3-compatible store that answers 404 instead names the reason in
        // the body, and the SDK surfaces that as `NoSuchKey`. A 404 WITHOUT
        // that code (the SDK calls it "NotFound") is what a wrong endpoint, a
        // proxy path or a bucket-level 404 produce while the object may well
        // still exist. Treating it as success would let the durable cleanup
        // jobs (dbq/storageCleanup, documents.cleanupJobs, application/accounts/dataCleanup)
        // record the key as deleted, stop retrying, and leave the bytes
        // behind for good, so anything other than NoSuchKey stays a failure.
        if ((error as { name?: unknown } | null)?.name === "NoSuchKey") return;
        throw error;
      }
    },

    async getSignedUrl(key, expiresIn, responseContentDisposition) {
      // Signed download URLs are followed by the browser too, so they use the
      // same browser-reachable signing client as direct uploads.
      const command = new GetObjectCommand({
        Bucket: bucket,
        Key: key,
        ResponseContentDisposition: responseContentDisposition,
      }) as any;
      return awsGetSignedUrl(browserSigningClient(), command, { expiresIn });
    },
  };
}
