import { beforeAll, describe, expect, it, vi } from "vitest";

// Exercises the real AWS SDK signer: presigning is offline, so this catches
// query parameters the SDK adds on its own.
let getSignedUpload: typeof import("../storage").getSignedUpload;
let getSignedUrl: typeof import("../storage").getSignedUrl;

function signedHeaders(url: string): string {
  return new URL(url).searchParams.get("X-Amz-SignedHeaders") ?? "";
}

beforeAll(async () => {
  process.env.R2_ENDPOINT_URL = "https://account.r2.cloudflarestorage.com";
  process.env.R2_PUBLIC_ENDPOINT_URL = "";
  process.env.R2_ACCESS_KEY_ID = "test-access-key";
  process.env.R2_SECRET_ACCESS_KEY = "test-secret-key";
  process.env.R2_BUCKET_NAME = "mike";
  vi.resetModules();
  ({ getSignedUpload, getSignedUrl } = await import("../storage.js"));
});

describe("signed download URLs", () => {
  it("uses the public endpoint when the storage endpoint is internal", async () => {
    process.env.R2_PUBLIC_ENDPOINT_URL = "http://localhost:9000";
    try {
      const url = await getSignedUrl("documents/u1/d1/source.docx");
      expect(new URL(url!).host).toBe("localhost:9000");
    } finally {
      process.env.R2_PUBLIC_ENDPOINT_URL = "";
    }
  });
});

describe("signed direct-upload URLs", () => {
  it("does not carry a checksum computed over the empty signable body", async () => {
    const upload = await getSignedUpload(
      "upload-sessions/u1/s1/f1/staging",
      "application/pdf",
      1_234,
    );

    const parameters = new URL(upload!.url).searchParams;
    expect(parameters.get("x-amz-checksum-crc32")).toBeNull();
    expect(parameters.get("x-amz-sdk-checksum-algorithm")).toBeNull();
  });

  it("signs the declared content type and byte count", async () => {
    const upload = await getSignedUpload(
      "upload-sessions/u1/s1/f1/staging",
      "application/pdf",
      1_234,
    );

    expect(signedHeaders(upload!.url)).toBe("content-length;content-type;host");
    expect(upload!.headers).toEqual({ "Content-Type": "application/pdf" });
  });

  it("produces a different signature for a different declared size", async () => {
    const [small, large] = await Promise.all([
      getSignedUpload("upload-sessions/u1/s1/f1/staging", "application/pdf", 1_024),
      getSignedUpload("upload-sessions/u1/s1/f1/staging", "application/pdf", 5_000_000),
    ]);

    expect(new URL(small!.url).searchParams.get("X-Amz-Signature")).not.toBe(
      new URL(large!.url).searchParams.get("X-Amz-Signature"),
    );
  });
});
