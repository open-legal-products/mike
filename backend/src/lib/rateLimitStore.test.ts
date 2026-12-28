import { readFileSync } from "node:fs";
import path from "node:path";
import { MemoryStore, type Options } from "express-rate-limit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { evalScript, redisEnabled, reportError } = vi.hoisted(() => ({
  evalScript: vi.fn(),
  redisEnabled: vi.fn(() => true),
  reportError: vi.fn(),
}));

vi.mock("./dbq/driver", () => ({ redisEnabled }));
vi.mock("./observability/sentry", () => ({ reportError }));
vi.mock("./queue/connection", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getRedisProducerConnection: () => ({ eval: evalScript }),
}));

let module: typeof import("./rateLimitStore");

/** A store as express-rate-limit sets one up: a ten-minute window. */
function store(name = "test") {
  const made = module.rateLimitStore(name);
  void made.init?.({ windowMs: 600_000 } as Options);
  return made;
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  redisEnabled.mockReturnValue(true);
  evalScript.mockReset();
  reportError.mockReset();
  module = await import("./rateLimitStore.js");
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("rateLimitStore", () => {
  it("counts in memory, without touching Redis, when Redis is not in use", async () => {
    redisEnabled.mockReturnValue(false);
    const limiter = store();
    expect(limiter).toBeInstanceOf(MemoryStore);
    expect((await limiter.increment("a")).totalHits).toBe(1);
    expect(evalScript).not.toHaveBeenCalled();
  });

  it("answers with Redis's count and the time its window ends", async () => {
    evalScript.mockResolvedValue([7, 30_000]);
    expect(await store().increment("a")).toEqual({
      totalHits: 7,
      resetTime: new Date(Date.now() + 30_000),
    });
  });

  it("keeps limiting in this process while Redis is unreachable", async () => {
    evalScript.mockRejectedValue(new Error("Stream isn't writeable"));
    const limiter = store();
    const hits = [];
    for (let i = 0; i < 3; i++) hits.push((await limiter.increment("a")).totalHits);
    expect(hits).toEqual([1, 2, 3]);
    // The queue listeners own the report of an unreachable Redis.
    expect(reportError).not.toHaveBeenCalled();
  });

  it("holds one request for a Redis that hangs, and none after it until the retry", async () => {
    evalScript.mockReturnValue(new Promise(() => {}));
    const limiter = store();
    const first = limiter.increment("a");
    await vi.advanceTimersByTimeAsync(module.RATE_LIMIT_REDIS_TIMEOUT_MS);
    expect((await first).totalHits).toBe(1);

    // Another limiter shares the outage; neither waits for a timer.
    expect((await limiter.increment("a")).totalHits).toBe(2);
    expect((await store("other").increment("a")).totalHits).toBe(1);
    expect(evalScript).toHaveBeenCalledTimes(1);

    evalScript.mockResolvedValue([41, 1_000]);
    await vi.advanceTimersByTimeAsync(module.RATE_LIMIT_REDIS_RETRY_MS);
    expect((await limiter.increment("a")).totalHits).toBe(41);
  });

  it("never rejects from decrement or resetKey", async () => {
    evalScript.mockRejectedValue(new Error("Connection is closed."));
    const limiter = store();
    await limiter.increment("a");
    await limiter.increment("a");
    await limiter.decrement("a");
    expect((await limiter.increment("a")).totalHits).toBe(2);
    await limiter.resetKey("a");
    expect((await limiter.increment("a")).totalHits).toBe(1);
  });

  it("reports a Redis that refuses the command, once", async () => {
    const refusal = Object.assign(new Error("READONLY You can't write against a read only replica."), {
      name: "ReplyError",
    });
    evalScript.mockRejectedValue(refusal);
    const limiter = store();
    await limiter.increment("a");
    await vi.advanceTimersByTimeAsync(module.RATE_LIMIT_REDIS_RETRY_MS);
    await limiter.increment("a");
    expect(evalScript).toHaveBeenCalledTimes(2);
    expect(reportError).toHaveBeenCalledTimes(1);
    expect(reportError.mock.calls[0][0]).toMatchObject({
      kind: "rate_limit.redis_refused",
      cause: refusal,
    });
  });

  it("sends Redis no address, user id or email", async () => {
    evalScript.mockResolvedValue([1, 1_000]);
    await store().increment("203.0.113.9");
    expect(JSON.stringify(evalScript.mock.calls)).not.toContain("203.0.113.9");
  });
});

describe("the limiters", () => {
  const read = (file: string) => readFileSync(path.join(__dirname, "..", file), "utf8");
  const app = read("app.ts");
  const routes = ["modules/auth/auth.routes.ts", "modules/uploads/uploads.routes.ts"].map(read);

  it("each keep their counts under a name of their own", () => {
    const names = [
      ...app.matchAll(/makeLimiter\(\{\s*name: "([^"]+)"/g),
      ...routes.join("\n").matchAll(/store: rateLimitStore\("([^"]+)"\)/g),
    ].map((match) => match[1]);
    // One name per limiter there is, so one made without a name fails here.
    const limiters =
      app.match(/= makeLimiter\(/g)!.length + routes.join("\n").match(/= rateLimit\(/g)!.length;
    expect(names).toHaveLength(limiters);
    expect(new Set(names).size).toBe(names.length);
  });
});
