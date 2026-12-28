import { readFileSync } from "node:fs";
import path from "node:path";
import express from "express";
import type { Options } from "express-rate-limit";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { connection, evalScript, redisEnabled, reportError } = vi.hoisted(() => ({
  connection: { status: "ready" },
  evalScript: vi.fn(),
  redisEnabled: vi.fn(() => true),
  reportError: vi.fn(),
}));

vi.mock("./dbq/driver", () => ({ redisEnabled }));
vi.mock("./observability/sentry", () => ({ reportError }));
vi.mock("./queue/connection", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getRedisProducerConnection: () => Object.assign(connection, { eval: evalScript }),
}));

let module: typeof import("./rateLimiter");
let now = 0;
const WINDOW_MS = 600_000;

/** What the script does, on hashes held here: field per process, hits as value. */
const hashes = new Map<string, Map<string, number>>();
const answer = async (_script: string, _keys: number, key: string, field: string, own: number) => {
  const hash = hashes.get(key) ?? new Map<string, number>();
  hashes.set(key, hash.set(field, own));
  return [...hash.values()].reduce((sum, hits) => sum + hits, 0) - own;
};
const up = () => {
  connection.status = "ready";
  evalScript.mockImplementation(answer);
};
const down = () => {
  connection.status = "reconnecting";
  evalScript.mockRejectedValue(new Error("Stream isn't writeable"));
};
/** Everybody's hits, as Redis has them. */
const inRedis = () => [...hashes.values()].flatMap((hash) => [...hash.values()]).reduce((a, b) => a + b, 0);

/** Requests to an app with one limiter; a path ending in /fail answers 400. */
function limited(name = "test", options: Partial<Options> = {}, onRequest = () => {}) {
  const app = express();
  app.use(module.rateLimiter(name, { windowMs: WINDOW_MS, limit: 3, standardHeaders: true, ...options }));
  app.use((req, res) => {
    onRequest();
    res.status(req.path.endsWith("/fail") ? 400 : 200).end();
  });
  return async (path = "/") => {
    const response = await request(app).get(path);
    return { status: response.status, left: Number(response.headers["ratelimit-remaining"]) };
  };
}
async function statuses(get: ReturnType<typeof limited>, times: number) {
  const seen = [];
  for (let i = 0; i < times; i++) seen.push((await get()).status);
  return seen;
}
/** Another process: its own module state, the same Redis. */
async function replica() {
  vi.resetModules();
  module = await import("./rateLimiter.js");
}

beforeEach(async () => {
  // The start of a window, so that no test crosses into the next by chance.
  now = 1_800_000_000_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  redisEnabled.mockReturnValue(true);
  hashes.clear();
  evalScript.mockReset();
  up();
  reportError.mockReset();
  await replica();
});

afterEach(() => vi.restoreAllMocks());

describe("rateLimiter", () => {
  it("counts in memory, without touching Redis, when Redis is not in use", async () => {
    redisEnabled.mockReturnValue(false);
    expect(await statuses(limited(), 4)).toEqual([200, 200, 200, 429]);
    expect(evalScript).not.toHaveBeenCalled();
  });

  it("adds up what every process counted", async () => {
    const first = limited();
    await replica();
    const second = limited();
    expect(await statuses(first, 2)).toEqual([200, 200]);
    expect(await statuses(second, 2)).toEqual([200, 429]);
    expect(await statuses(first, 1)).toEqual([429]);
  });

  it("starts again in the next window", async () => {
    const get = limited();
    expect(await statuses(get, 4)).toEqual([200, 200, 200, 429]);
    now += WINDOW_MS;
    expect(await statuses(get, 1)).toEqual([200]);
  });

  it("keeps limiting in this process while Redis is unreachable", async () => {
    down();
    expect(await statuses(limited(), 4)).toEqual([200, 200, 200, 429]);
    // The queue listeners own the report of an unreachable Redis.
    expect(reportError).not.toHaveBeenCalled();
  });

  it("gives nobody a fresh budget when Redis goes away, or when it returns", async () => {
    const first = limited();
    await statuses(first, 2);
    await replica();
    const second = limited();
    expect((await second()).left).toBe(0);
    // The two hits of the other process are remembered.
    down();
    expect(await statuses(second, 1)).toEqual([429]);

    // What was counted during the outage counts once it is over.
    now += module.RATE_LIMIT_REDIS_RETRY_MS;
    up();
    expect(await statuses(second, 1)).toEqual([429]);
    expect(inRedis()).toBe(5);
  });

  it("tells Redis of an outage's hits although their client does not come back here", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      down();
      const first = limited();
      const other = limited("other", { keyGenerator: () => "somebody else" });
      await statuses(first, 2);
      await other();
      up();
      now += module.RATE_LIMIT_REDIS_RETRY_MS;
      await vi.advanceTimersByTimeAsync(module.RATE_LIMIT_REDIS_RETRY_MS);
      expect(inRedis()).toBe(3);
      await replica();
      expect(await statuses(limited(), 2)).toEqual([200, 429]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives back in Redis a hit taken back during an outage", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const get = limited("test", { skipSuccessfulRequests: true }, down);
      await get();
      await vi.waitFor(() => expect(evalScript).toHaveBeenCalledTimes(2));
      expect(inRedis()).toBe(1);
      up();
      now += module.RATE_LIMIT_REDIS_RETRY_MS;
      await vi.advanceTimersByTimeAsync(module.RATE_LIMIT_REDIS_RETRY_MS);
      expect(inRedis()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives a Redis that is back the outstanding hits before it shuts down", async () => {
    const get = limited();
    down();
    await get();
    await get();
    up();
    expect(inRedis()).toBe(0);
    await module.flushRateLimits();
    expect(inRedis()).toBe(2);
  });

  it("does not hold a shutdown up for a Redis that takes hits slowly", async () => {
    const [one, two] = [limited("one"), limited("two")];
    down();
    await Promise.all([one(), two()]);
    up();
    evalScript.mockClear();
    vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(2_001);
    await module.flushRateLimits();
    expect(evalScript).toHaveBeenCalledTimes(1);
  });

  it("asks a Redis that is still away once when it shuts down", async () => {
    const [one, two] = [limited("one"), limited("two")];
    down();
    await Promise.all([one(), two()]);
    evalScript.mockClear();
    await module.flushRateLimits();
    expect(evalScript).toHaveBeenCalledTimes(1);
  });

  it("forgets no hits when the clock is set back across the start of a window", async () => {
    const get = limited();
    await statuses(get, 3);
    now -= 100;
    expect((await get()).status).toBe(429);
    expect(inRedis()).toBe(4);
  });

  it("keeps the new window's hit when Redis answers for the old one late", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let late = () => {};
      evalScript.mockImplementationOnce(() => new Promise((resolve) => (late = () => resolve(0))));
      const get = limited();
      const old = get();
      await vi.waitFor(() => expect(evalScript).toHaveBeenCalledTimes(1));
      now += WINDOW_MS;
      down();
      await get();
      late();
      await old;
      up();
      now += module.RATE_LIMIT_REDIS_RETRY_MS;
      await vi.advanceTimersByTimeAsync(module.RATE_LIMIT_REDIS_RETRY_MS);
      expect(inRedis()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives a Redis that has gone silent one command per retry, however many requests come", async () => {
    evalScript.mockReturnValue(new Promise(() => {}));
    const get = limited("test", { limit: 100 });
    await get();
    now += module.RATE_LIMIT_REDIS_RETRY_MS;
    const answers = await Promise.all(Array.from({ length: 20 }, () => get()));
    expect(evalScript).toHaveBeenCalledTimes(2);
    expect(Math.min(...answers.map(({ left }) => left))).toBe(79);
  });

  it("counts a hit once although its command reached Redis twice", async () => {
    evalScript.mockImplementation(async (...args: Parameters<typeof answer>) => {
      await answer(...args);
      return answer(...args);
    });
    expect(await statuses(limited(), 4)).toEqual([200, 200, 200, 429]);
    expect(inRedis()).toBe(4);
  });

  it("counts a hit once although Redis took it and the answer was lost", async () => {
    const get = limited();
    evalScript.mockImplementationOnce(async (...args: Parameters<typeof answer>) => {
      await answer(...args);
      throw new Error("Connection is closed.");
    });
    await get();
    now += module.RATE_LIMIT_REDIS_RETRY_MS;
    expect((await get()).left).toBe(1);
    expect(inRedis()).toBe(2);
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
    // Connected, so no queue listener names it.
    expect(reportError).toHaveBeenCalledTimes(1);

    up();
    now += module.RATE_LIMIT_REDIS_RETRY_MS;
    expect((await get()).left).toBe(0);
    expect(inRedis()).toBe(3);
  });

  it("takes a successful request back, and keeps a failed one", async () => {
    const get = limited("test", { skipSuccessfulRequests: true });
    await get("/fail");
    await get();
    await vi.waitFor(() => expect(inRedis()).toBe(1));
  });

  it("takes back only its own hit when Redis returns before the request ends", async () => {
    const other = limited();
    await other();
    await replica();
    down();
    const get = limited("test", { skipSuccessfulRequests: true }, () => {
      up();
      now += module.RATE_LIMIT_REDIS_RETRY_MS;
    });
    await get();
    await vi.waitFor(() => expect(evalScript).toHaveBeenCalledTimes(3));
    expect(inRedis()).toBe(1);
  });

  it("takes a hit back once Redis returns, when it went away before the request ended", async () => {
    let onRequest = down;
    const get = limited("test", { skipSuccessfulRequests: true }, () => onRequest());
    await get();
    onRequest = () => {};
    up();
    now += module.RATE_LIMIT_REDIS_RETRY_MS;
    expect((await get("/fail")).left).toBe(2);
    expect(inRedis()).toBe(1);
  });

  it("does not take an old window's hit off the new one", async () => {
    const get = limited("test", { skipSuccessfulRequests: true }, () => {
      now += WINDOW_MS;
    });
    await get("/fail");
    await get("/fail");
    const before = inRedis();
    await get();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(inRedis()).toBe(before + 1);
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
      kind: "rate_limit.redis_unusable",
      cause: refusal,
    });
  });

  it("sends Redis no client address", async () => {
    await limited("test", { keyGenerator: () => "203.0.113.9" })();
    expect(evalScript).toHaveBeenCalled();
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
      ...routes.join("\n").matchAll(/= rateLimiter\("([^"]+)",/g),
    ].map((match) => match[1]);
    // One name per limiter there is, so one made without a name fails here.
    const limiters =
      app.match(/= makeLimiter\(/g)!.length + routes.join("\n").match(/= rateLimit(?:er)?\(/g)!.length;
    expect(names).toHaveLength(limiters);
    expect(new Set(names).size).toBe(names.length);
  });
});
