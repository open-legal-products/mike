import { createServer, type Server } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

// The wait an API start gives Redis (index.ts): long enough to use one that is
// there, and never longer than its bound for one that is not.
let server: Server | null = null;
let close: (() => Promise<void>) | null = null;

async function connectTo(answers: boolean) {
    server = createServer((socket) => {
        socket.on("error", () => {});
        // INFO is the ready check; an empty reply passes it.
        socket.on("data", () => answers && socket.write("$0\r\n\r\n".repeat(4)));
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    vi.stubEnv("REDIS_URL", `redis://127.0.0.1:${port}`);
    vi.resetModules();
    const connection = await import("../connection.js");
    close = connection.closeRedisConnection;
    return connection;
}

afterEach(async () => {
    server?.close();
    await close?.().catch(() => {});
    vi.unstubAllEnvs();
});

describe("waitForRedisProducer", () => {
    it("resolves once Redis is ready, and at once after that", async () => {
        const { waitForRedisProducer } = await connectTo(true);
        expect(await waitForRedisProducer(5_000)).toBe(true);
        expect(await waitForRedisProducer(0)).toBe(true);
    });

    it("gives up at its bound when Redis accepts and never answers", async () => {
        const { waitForRedisProducer } = await connectTo(false);
        const started = Date.now();
        expect(await waitForRedisProducer(200)).toBe(false);
        expect(Date.now() - started).toBeLessThan(1_000);
    });
});
