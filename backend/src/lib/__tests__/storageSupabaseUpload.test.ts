// Real fetch against a local server: storageSupabase.test.ts stubs fetch, so
// it cannot see a request the HTTP client refuses to send. Loading `undici`
// (as lib/mcp/client.ts does in the running backend) makes the package's
// stricter dispatcher the one the built-in fetch sends through.
import "undici";

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createSupabaseStorageAdapter } from "../storage/supabase";

type Received = { path: string; bytes: number; contentLength?: string };

let server: Server;
let received: Received[];
let dir: string;

beforeAll(async () => {
  received = [];
  server = createServer((req, res) => {
    let bytes = 0;
    req.on("data", (chunk: Buffer) => (bytes += chunk.length));
    req.on("end", () => {
      received.push({
        path: req.url ?? "",
        bytes,
        contentLength: req.headers["content-length"],
      });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ Key: "ok" }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  process.env.SUPABASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.SUPABASE_SECRET_KEY = "service-role-key";
  delete process.env.SUPABASE_STORAGE_BUCKET;
  dir = await mkdtemp(join(tmpdir(), "supabase-upload-"));
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  await rm(dir, { recursive: true, force: true });
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SECRET_KEY;
});

describe("Supabase storage uploads over real fetch", () => {
  it("sends an in-memory body with its length", async () => {
    await createSupabaseStorageAdapter().uploadFile(
      "documents/u/d/source.pdf",
      new Uint8Array(1234).buffer,
      "application/pdf",
    );
    expect(received.at(-1)).toEqual({
      path: "/storage/v1/object/mike/documents/u/d/source.pdf",
      bytes: 1234,
      contentLength: "1234",
    });
  });

  it("sends an empty in-memory body", async () => {
    await createSupabaseStorageAdapter().uploadFile("a/empty.txt", new ArrayBuffer(0), "text/plain");
    expect(received.at(-1)).toMatchObject({ bytes: 0, contentLength: "0" });
  });

  it("streams a file with its length instead of chunking it", async () => {
    const filePath = join(dir, "big.bin");
    await writeFile(filePath, Buffer.alloc(200_000, 7));
    await createSupabaseStorageAdapter().uploadFileFromPath("a/big.bin", filePath, "application/octet-stream");
    expect(received.at(-1)).toMatchObject({ bytes: 200_000, contentLength: "200000" });
  });
});
