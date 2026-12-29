import { generateKeyPairSync } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { JWT } from "google-auth-library";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { StorageAdapter } from "../storage/adapter";
import { createAzureStorageAdapter, isMissingBlob } from "../storage/azure";
import { createGcsStorageAdapter, isMissingObject } from "../storage/gcs";

// Azure Blob Storage and Google Cloud Storage, with the real SDKs. The first
// two suites need no network. The last runs against local emulators:
//
//   docker run -d --rm -p 127.0.0.1:10100:10000 mcr.microsoft.com/azure-storage/azurite \
//     azurite-blob --blobHost 0.0.0.0 --skipApiVersionCheck
//   docker run -d --rm -p 127.0.0.1:4543:4443 fsouza/fake-gcs-server -scheme http \
//     -port 4443 -external-url http://127.0.0.1:4543 -public-host 127.0.0.1:4543
//   AZURITE_TEST_URL=http://127.0.0.1:10100 GCS_EMULATOR_TEST_URL=http://127.0.0.1:4543 \
//     npm test --prefix backend -- src/lib/__tests__/storageCloudDrivers.test.ts

const AZURITE = process.env.AZURITE_TEST_URL;
const GCS_EMULATOR = process.env.GCS_EMULATOR_TEST_URL;

// Azurite's published development account; not a secret.
const AZURITE_KEY =
  "Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw=="; // gitleaks:allow

let keyDirectory: string;
beforeAll(() => {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  keyDirectory = mkdtempSync(path.join(tmpdir(), "mike-gcs-key-"));
  const keyFile = path.join(keyDirectory, "key.json");
  writeFileSync(
    keyFile,
    JSON.stringify({
      type: "service_account",
      project_id: "mike-test",
      client_email: "storage@mike-test.iam.gserviceaccount.com",
      private_key: privateKey,
    }),
  );
  vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", keyFile);
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(keyDirectory, { recursive: true, force: true });
});

const DISPOSITION = `attachment; filename="a b.pdf"; filename*=UTF-8''a%20b.pdf`;

describe("signed browser URLs", () => {
  it("signs an Azure upload that expires, over https, for one blob", async () => {
    vi.stubEnv(
      "AZURE_STORAGE_CONNECTION_STRING",
      `DefaultEndpointsProtocol=https;AccountName=firm;AccountKey=${AZURITE_KEY};EndpointSuffix=core.windows.net`,
    );
    const azure = createAzureStorageAdapter();
    expect(azure.enabled).toBe(true);
    expect(azure.signedUploadHeaders).toEqual({ "x-ms-blob-type": "BlockBlob" });

    const upload = new URL((await azure.getSignedUploadUrl("u/a b.pdf", "application/pdf", 3, 900))!);
    expect(upload.origin + upload.pathname).toBe("https://firm.blob.core.windows.net/mike/u/a%20b.pdf");
    expect(upload.searchParams.get("sp")).toBe("cw");
    expect(upload.searchParams.get("sr")).toBe("b");
    expect(upload.searchParams.get("spr")).toBe("https");
    const seconds = (Date.parse(upload.searchParams.get("se")!) - Date.now()) / 1000;
    expect(seconds).toBeGreaterThan(880);
    expect(seconds).toBeLessThanOrEqual(900);

    const download = new URL((await azure.getSignedUrl("u/a.pdf", 60, DISPOSITION))!);
    expect(download.searchParams.get("sp")).toBe("r");
    expect(download.searchParams.get("rscd")).toBe(DISPOSITION);
  });

  it("signs a Google upload that binds the content type", async () => {
    vi.stubEnv("GCS_BUCKET_NAME", "firm-files");
    const gcs = createGcsStorageAdapter();
    const upload = new URL((await gcs.getSignedUploadUrl("u/a b.pdf", "application/pdf", 3, 900))!);
    expect(upload.origin + upload.pathname).toBe("https://storage.googleapis.com/firm-files/u/a%20b.pdf");
    expect(upload.searchParams.get("X-Goog-SignedHeaders")).toBe("content-type;host");
    expect(Number(upload.searchParams.get("X-Goog-Expires"))).toBeGreaterThan(890);

    const download = new URL((await gcs.getSignedUrl("u/a.pdf", 60, DISPOSITION))!);
    expect(download.searchParams.get("response-content-disposition")).toBe(DISPOSITION);
  });

  it("is off without its settings", () => {
    vi.stubEnv("AZURE_STORAGE_CONNECTION_STRING", "");
    vi.stubEnv("GCS_BUCKET_NAME", "");
    expect(createAzureStorageAdapter().enabled).toBe(false);
    expect(createGcsStorageAdapter().enabled).toBe(false);
  });
});

// A delete that takes any 404 for "gone" makes the cleanup jobs forget files
// that still exist.
describe("a missing object", () => {
  it("is only what Azure says about the blob", () => {
    expect(isMissingBlob({ statusCode: 404, code: "BlobNotFound" })).toBe(true);
    expect(isMissingBlob({ statusCode: 404, details: { errorCode: "BlobNotFound" } })).toBe(true);
    expect(isMissingBlob({ statusCode: 404, code: "ContainerNotFound" })).toBe(false);
    expect(isMissingBlob({ statusCode: 404 })).toBe(false);
    expect(isMissingBlob(null)).toBe(false);
  });

  it("is only what Google says about the object", () => {
    expect(isMissingObject({ code: 404, message: "No such object: firm-files/u/a.pdf" })).toBe(true);
    expect(isMissingObject({ code: 404, message: "The specified bucket does not exist." })).toBe(false);
    expect(isMissingObject({ code: 404, message: "Not Found" })).toBe(false);
    expect(isMissingObject({ code: 403, message: "No such object" })).toBe(false);
    expect(isMissingObject(undefined)).toBe(false);
  });
});

/** The emulators and the stub below take any token; never ask Google for one. */
function stubGoogleSignIn(): void {
  vi.spyOn(
    JWT.prototype as unknown as { getRequestMetadataAsync: () => Promise<{ headers: Headers }> },
    "getRequestMetadataAsync",
  ).mockImplementation(async () => ({ headers: new Headers({ authorization: "Bearer test" }) }));
}

// The emulator answers a bare "Not Found" for a missing object. Google names
// it, in JSON for metadata and deletes and as plain text for a read, so this
// answers the way Google does.
describe("Google's 404 answers, through the SDK", () => {
  let message = "";
  const server = createServer((req, res) => {
    const media = req.url!.includes("alt=media");
    res.writeHead(404, { "content-type": media ? "text/html; charset=UTF-8" : "application/json" });
    res.end(
      media
        ? message
        : JSON.stringify({ error: { code: 404, message, errors: [{ message, domain: "global", reason: "notFound" }] } }),
    );
  });
  let gcs: StorageAdapter;
  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    vi.stubEnv("STORAGE_EMULATOR_HOST", `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    vi.stubEnv("GCS_BUCKET_NAME", "firm-files");
    stubGoogleSignIn();
    gcs = createGcsStorageAdapter();
    // The SDK reads the emulator's address when it is first used.
    message = "No such object: firm-files/warm-up";
    await gcs.headFile("warm-up");
  });
  afterAll(() => {
    vi.stubEnv("STORAGE_EMULATOR_HOST", undefined);
    server.closeAllConnections();
    server.close();
  });

  it("treats a missing object as missing", async () => {
    message = "No such object: firm-files/u/a.pdf";
    await expect(gcs.headFile("u/a.pdf")).resolves.toBeNull();
    await expect(gcs.downloadFile("u/a.pdf")).resolves.toBeNull();
    await expect(gcs.deleteFile("u/a.pdf")).resolves.toBeUndefined();
  });

  it("keeps a missing bucket a failure", async () => {
    message = "The specified bucket does not exist.";
    await expect(gcs.headFile("u/a.pdf")).rejects.toThrow();
    await expect(gcs.downloadFile("u/a.pdf")).rejects.toThrow();
    await expect(gcs.deleteFile("u/a.pdf")).rejects.toThrow();
  });
});

type Store = { name: string; url: string | undefined; create: (bucket: string) => StorageAdapter; makeBucket: (bucket: string) => Promise<void> };

const STORES: Store[] = [
  {
    name: "Azurite",
    url: AZURITE,
    create(bucket) {
      vi.stubEnv(
        "AZURE_STORAGE_CONNECTION_STRING",
        `DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;AccountKey=${AZURITE_KEY};BlobEndpoint=${AZURITE}/devstoreaccount1;`,
      );
      vi.stubEnv("AZURE_STORAGE_CONTAINER_NAME", bucket);
      return createAzureStorageAdapter();
    },
    async makeBucket(bucket) {
      const { BlobServiceClient } = await import("@azure/storage-blob");
      await BlobServiceClient.fromConnectionString(process.env.AZURE_STORAGE_CONNECTION_STRING!)
        .getContainerClient(bucket)
        .create();
    },
  },
  {
    name: "fake-gcs-server",
    url: GCS_EMULATOR,
    create(bucket) {
      vi.stubEnv("STORAGE_EMULATOR_HOST", GCS_EMULATOR!);
      vi.stubEnv("GCS_BUCKET_NAME", bucket);
      return createGcsStorageAdapter();
    },
    async makeBucket(bucket) {
      stubGoogleSignIn();
      const { Storage } = await import("@google-cloud/storage");
      await new Storage({ projectId: "mike-test" }).createBucket(bucket);
    },
  },
];

const bytes = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;
const text = (buffer: ArrayBuffer | null) => buffer && new TextDecoder().decode(buffer);

for (const { name, url, create, makeBucket } of STORES) {
  describe.skipIf(!url)(`against ${name}`, () => {
    let store: StorageAdapter;
    beforeAll(async () => {
      const bucket = `mike-${Date.now()}`;
      store = create(bucket);
      await makeBucket(bucket);
    });

    it("stores, describes, reads, copies, lists and deletes", async () => {
      const key = "documents/u 1/é & #/source.pdf";
      await store.uploadFile(key, bytes("hello"), "application/pdf");
      expect(await store.headFile(key)).toEqual({
        size: 5,
        etag: expect.stringMatching(/^"[^"]+"$/),
        contentType: "application/pdf",
      });
      const read = await store.downloadFile(key);
      expect(read!.byteLength).toBe(5);
      expect(text(read)).toBe("hello");

      await store.copyFile(key, "documents/copy.pdf");
      expect(text(await store.downloadFile("documents/copy.pdf"))).toBe("hello");
      expect((await store.headFile("documents/copy.pdf"))!.contentType).toBe("application/pdf");

      await store.uploadFile("other/x.txt", bytes("x"), "text/plain");
      expect((await store.listFiles("documents/")).sort()).toEqual(["documents/copy.pdf", key].sort());

      await store.deleteFile(key);
      expect(await store.listFiles("documents/")).toEqual(["documents/copy.pdf"]);
      // fake-gcs-server does not name the missing object; see above.
      if (name === "fake-gcs-server") return;
      expect(await store.headFile(key)).toBeNull();
      expect(await store.downloadFile(key)).toBeNull();
      await expect(store.deleteFile(key)).resolves.toBeUndefined();
    });

    it("sends a file from disk, streams it back, and lets go on abort", async () => {
      const file = path.join(keyDirectory, "big.bin");
      const content = Buffer.alloc(9 * 1024 * 1024, "mike");
      writeFileSync(file, content);
      await store.uploadFileFromPath("big.bin", file, "application/octet-stream");
      expect((await store.headFile("big.bin"))!.size).toBe(content.length);

      const chunks: Uint8Array[] = [];
      for await (const chunk of (await store.openReadStream("big.bin"))!) chunks.push(chunk);
      expect(Buffer.concat(chunks).equals(content)).toBe(true);

      const abort = new AbortController();
      const body = (await store.openReadStream("big.bin", { signal: abort.signal }))!;
      await expect(
        (async () => {
          for await (const _ of body) abort.abort(new Error("reader left"));
        })(),
      ).rejects.toThrow();
    });

    it("takes a browser's PUT and serves its download", async () => {
      const upload = await store.getSignedUploadUrl("staging/a b.pdf", "application/pdf", 5, 60);
      const put = await fetch(upload!, {
        method: "PUT",
        headers: { "Content-Type": "application/pdf", ...store.signedUploadHeaders },
        body: "hello",
      });
      expect(put.status, await put.text()).toBeLessThan(300);
      expect(await store.headFile("staging/a b.pdf")).toMatchObject({ size: 5, contentType: "application/pdf" });

      const get = await fetch((await store.getSignedUrl("staging/a b.pdf", 60, DISPOSITION))!);
      expect(get.status).toBe(200);
      expect(await get.text()).toBe("hello");
    });

    it("keeps a missing bucket a failure, not a missing file", async () => {
      const lost = create(`gone-${Date.now()}`);
      await expect(lost.headFile("a")).rejects.toThrow();
      await expect(lost.downloadFile("a")).rejects.toThrow();
      await expect(lost.deleteFile("a")).rejects.toThrow();
    });
  });
}
