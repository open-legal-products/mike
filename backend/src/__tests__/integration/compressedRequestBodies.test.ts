import { request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, it, expect, vi } from "vitest";

process.env.SUPABASE_URL = "http://supabase.test.local";
process.env.SUPABASE_PUBLISHABLE_KEY = "test-publishable-key";
process.env.SUPABASE_SECRET_KEY = "test-service-key";

vi.mock("@supabase/supabase-js", () => ({
    createClient: vi.fn(() => ({
        auth: {
            getUser: () =>
                Promise.resolve({ data: { user: null }, error: null }),
        },
    })),
}));

import { app } from "../../app";

// A few hundred bytes on the wire that expand to several megabytes: a
// decompression bomb in miniature. The server must refuse it unread rather
// than inflate it before authentication.
const inflated = JSON.stringify({ a: "0".repeat(4 * 1024 * 1024) });
const encodings = {
    gzip: gzipSync(inflated),
    br: brotliCompressSync(inflated),
};

// A non-browser client sets any Origin it likes, so the bodies are sent with a
// trusted one to reach the same code a real attacker would.
const TRUSTED_ORIGIN = process.env.FRONTEND_URL ?? "http://localhost:3000";

let server: Server;
let port: number;
beforeAll(async () => {
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    port = (server.address() as AddressInfo).port;
});
afterAll(() => new Promise((resolve) => server.close(resolve)));

// Raw http rather than supertest: superagent re-serialises a Buffer sent with
// a JSON content type, which would corrupt the compressed bytes.
function send(
    method: string,
    path: string,
    body: Buffer,
    headers: Record<string, string> = {},
): Promise<{ status: number; body: unknown }> {
    return new Promise((resolve, reject) => {
        const req = httpRequest(
            {
                host: "127.0.0.1",
                port,
                method,
                path,
                headers: {
                    "content-type": "application/json",
                    "content-length": String(body.length),
                    origin: TRUSTED_ORIGIN,
                    ...headers,
                },
            },
            (res) => {
                const chunks: Buffer[] = [];
                res.on("data", (chunk: Buffer) => chunks.push(chunk));
                res.on("end", () => {
                    const text = Buffer.concat(chunks).toString("utf8");
                    let parsed: unknown = text;
                    try {
                        parsed = JSON.parse(text);
                    } catch {}
                    resolve({ status: res.statusCode ?? 0, body: parsed });
                });
            },
        );
        req.on("error", reject);
        req.end(body);
    });
}

const routes: Array<[method: string, path: string]> = [
    ["POST", "/upload-sessions"],
    ["PUT", "/word-chat/tool-result"],
    ["POST", "/word-chat/tool-result"],
];

describe("compressed request bodies", () => {
    for (const [encoding, body] of Object.entries(encodings)) {
        it.each(routes)(
            `refuses a ${encoding} body on %s %s without inflating it`,
            async (method, path) => {
                const res = await send(method, path, body, {
                    "content-encoding": encoding,
                });

                expect({ path, status: res.status }).toEqual({ path, status: 415 });
                expect(res.body).toMatchObject({ code: "unsupported_encoding" });
            },
        );
    }

    it("still parses an uncompressed JSON body", async () => {
        const res = await send(
            "POST",
            "/upload-sessions",
            Buffer.from(JSON.stringify({ a: 1 })),
        );

        expect(res.status).toBe(401);
    });
});
