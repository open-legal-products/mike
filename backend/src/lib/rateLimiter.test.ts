import { readFileSync } from "node:fs";
import path from "node:path";
import express from "express";
import type { Options } from "express-rate-limit";
import request from "supertest";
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

let module: typeof import("./rateLimiter");
let now = 0;

/** Requests to an app with one limiter; a path ending in /fail answers 400. */
function limited(name = "test", options: Partial<Options> = {}, onRequest = () => {}) {
  const app = express();
  app.use(module.rateLimiter(name, { windowMs: 600_000, limit: 3, standardHeaders: true, ...options }));
  app.use((req, res) => {
    onRequest();
    res.status(req.path.endsWith("/fail") ? 400 : 200).end();
  });
  return async (path = "/") => {
    const response = await request(app).get(path);
    return { status: response.status, left: Number(response.headers["ratelimit-remaining"]) };
  };
}

const down = () => evalScript.mockRejectedValue(new Error("Stream isn't writeable"));
const decrements = () => evalScript.mock.calls.filter(([script]) => script.includes("DECR"));

beforeEach(async () => {
  vi.resetModules();
  now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  redisEnabled.mockReturnValue(true);
  evalScript.mockReset();
  reportError.mockReset();
  module = await import("./rateLimiter.js");
});

afterEach(() => vi.restoreAllMocks());

describe("rateLimiter", () => {
  it("counts in memory, without touching Redis, when Redis is not in use", async () => {
    redisEnabled.mockReturnValue(false);
    const get = limited();
    const statuses = [];
    for (let i = 0; i < 4; i++) statuses.push((await get()).status);
    expect(statuses).toEqual([200, 200, 200, 429]);
    expect(evalScript).not.toHaveBeenCalled();
  });

  it("goes by the count in Redis", async () => {
    const get = limited();
    evalScript.mockResolvedValue([2, 30_000]);
    expect(await get()).toEqual({ status: 200, left: 1 });
    evalScript.mockResolvedValue([4, 30_000]);
    expect(await get()).toEqual({ status: 429, left: 0 });
  });

  it("keeps limiting in this process while Redis is unreachable", async () => {
    down();
    const get = limited();
    const statuses = [];
    for (let i = 0; i < 4; i++) statuses.push((await get()).status);
    expect(statuses).toEqual([200, 200, 200, 429]);
    // The queue listeners own the report of an unreachable Redis.
    expect(reportError).not.toHaveBeenCalled();
  });

  it("holds one request for a Redis that hangs, and none after it until the retry", async () => {
    evalScript.mockReturnValue(new Promise(() => {}));
    const get = limited();
    const started = performance.now();
    expect(await get()).toEqual({ status: 200, left: 2 });
    expect(performance.now() - started).toBeGreaterThan(module.RATE_LIMIT_REDIS_TIMEOUT_MS - 50);

    // Another limiter shares the outage; neither asks Redis again yet.
    expect((await get()).left).toBe(1);
    expect((await limited("other")()).left).toBe(2);
    expect(evalScript).toHaveBeenCalledTimes(1);

    evalScript.mockResolvedValue([3, 1_000]);
    now += module.RATE_LIMIT_REDIS_RETRY_MS;
    expect((await get()).left).toBe(0);
  });

  it("takes a hit back from Redis when Redis counted it", async () => {
    const get = limited("test", { skipSuccessfulRequests: true });
    evalScript.mockResolvedValue([1, 30_000]);
    await get("/fail");
    expect(decrements()).toHaveLength(0);
    await get();
    await vi.waitFor(() => expect(decrements()).toHaveLength(1));
  });

  it("takes a hit counted here back here, though Redis has returned meanwhile", async () => {
    down();
    const get = limited("test", { skipSuccessfulRequests: true }, () => {
      evalScript.mockResolvedValue([1, 30_000]);
      now += module.RATE_LIMIT_REDIS_RETRY_MS;
    });
    await get();
    // Down again: what this process still counts shows in the next answer.
    down();
    expect((await get("/fail")).left).toBe(2);
    expect(decrements()).toHaveLength(0);
  });

  it("takes nothing off the count here for a hit Redis counted before it went away", async () => {
    down();
    const get = limited("test", { skipSuccessfulRequests: true }, () => down());
    expect((await get("/fail")).left).toBe(2);
    now += module.RATE_LIMIT_REDIS_RETRY_MS;
    evalScript.mockResolvedValue([1, 30_000]);
    await get();
    await vi.waitFor(() => expect(decrements()).toHaveLength(1));
    expect((await get("/fail")).left).toBe(1);
  });

  it("reports a Redis that refuses the command, once", async () => {
    const refusal = Object.assign(new Error("READONLY You can't write against a read only replica."), {
      name: "ReplyError",
    });
    evalScript.mockRejectedValue(refusal);
    const get = limited();
    await get();
    now += module.RATE_LIMIT_REDIS_RETRY_MS;
    await get();
    expect(evalScript).toHaveBeenCalledTimes(2);
    expect(reportError).toHaveBeenCalledTimes(1);
    expect(reportError.mock.calls[0][0]).toMatchObject({
      kind: "rate_limit.redis_refused",
      cause: refusal,
    });
  });

  it("sends Redis no client address", async () => {
    evalScript.mockResolvedValue([1, 1_000]);
    await limited("test", { keyGenerator: () => "203.0.113.9" })();
    expect(evalScript).toHaveBeenCalled();
    expect(JSON.stringify(evalScript.mock.calls)).not.toContain("203.0.113.9");
  });

  it("passes a downstream error on instead of answering the request again", async () => {
    evalScript.mockResolvedValue([1, 1_000]);
    const app = express();
    const handler = vi.fn(() => {
      throw new Error("downstream");
    });
    app.use(module.rateLimiter("test", { windowMs: 1_000 }), handler);
    app.use(((_error, _req, res, _next) => res.status(500).end()) as express.ErrorRequestHandler);
    await request(app).get("/").expect(500);
    expect(handler).toHaveBeenCalledTimes(1);
  });
});

describe("the limiters", () => {
  const read = (file: string) => readFileSync(path.join(__dirname, "..", file), "utf8");
  const app = read("app.ts");
  const routes = ["modules/auth/auth.routes.ts", "modules/uploads/uploads.routes.ts"].map(read);

  it("each keep their counts under a name of their own", () => {
    const names = [
      ...app.matchAll(/makeLimiter\(\{\s*name: "([^"]+)"/g),
      ...routes.join("\n").matchAll(/= rateLimiter\("([^"]+)",/g),
    ].map((match) => match[1]);
    // One name per limiter there is, so one made without a name fails here.
    const limiters =
      app.match(/= makeLimiter\(/g)!.length + routes.join("\n").match(/= rateLimit(?:er)?\(/g)!.length;
    expect(names).toHaveLength(limiters);
    expect(new Set(names).size).toBe(names.length);
  });
});
