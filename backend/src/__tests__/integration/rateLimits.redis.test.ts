// The rate limits against a real Redis: what replicas share, and what a
// restart must not reset. Skipped without REDIS_TEST_URL; CI's backend job
// starts a Redis and sets it. Locally:
//
//   docker run --rm -d -p 127.0.0.1:6390:6379 redis:7-alpine
//   REDIS_TEST_URL=redis://127.0.0.1:6390 npx vitest run \
//     src/__tests__/integration/rateLimits.redis.test.ts
//
// Every name, address and mailbox is this run's own, so it can share a Redis.
import { randomUUID } from "node:crypto";
import express from "express";
import type { Options } from "express-rate-limit";
import IORedis from "ioredis";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const { auth, url } = vi.hoisted(() => {
  const url = process.env.REDIS_TEST_URL;
  if (url) {
    process.env.REDIS_URL = url;
    process.env.QUEUE_DRIVER = "redis";
  }
  process.env.FRONTEND_URL = "https://app.example.test";
  process.env.SUPABASE_URL = "http://supabase.test.local";
  process.env.SUPABASE_PUBLISHABLE_KEY = "test-publishable-key";
  process.env.SUPABASE_SECRET_KEY = "test-service-key";
  process.env.RATE_LIMIT_AUTH_MAIL_RECIPIENT_MAX_PER_HOUR = "2";
  // By client address, which every run against this Redis shares.
  process.env.RATE_LIMIT_AUTH_EMAIL_MAX = "1000000";
  return { url, auth: { resetPasswordForEmail: vi.fn() } };
});

vi.mock("../../lib/authSession", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createRequestSupabase: () => ({ auth }),
}));

const LIMIT = 1_000;
const closers: (() => Promise<void>)[] = [];

/** A process of its own as far as counting goes: fresh modules, fresh connection. */
async function replica() {
  vi.resetModules();
  const connection = await import("../../lib/queue/connection.js");
  closers.push(connection.closeRedisConnection);
  const { rateLimiter } = await import("../../lib/rateLimiter.js");
  expect(await connection.waitForRedisProducer(5_000)).toBe(true);
  /** The hits counted for `client`, this request's included. */
  return (name: string, options: Partial<Options> = {}) => {
    const app = express();
    app.use(rateLimiter(name, {
      // Long, so that no test crosses into the next window by chance.
      windowMs: 24 * 60 * 60_000,
      limit: LIMIT,
      keyGenerator: (req) => String(req.query.client),
      ...options,
    }));
    app.use((req, res) => void res.status(req.path === "/fail" ? 400 : 200).end());
    return async (client: string, path = "/") => {
      const response = await request(app).get(path).query({ client });
      return LIMIT - Number(response.headers["x-ratelimit-remaining"]);
    };
  };
}

describe.skipIf(!url)("rate limits in Redis", () => {
  let redis: IORedis;
  const run = randomUUID();
  const name = (suffix: string) => `test-${run}-${suffix}`;

  beforeAll(() => {
    redis = new IORedis(url!);
  });
  afterEach(async () => {
    await Promise.all(closers.splice(0).map((close) => close()));
  });
  afterAll(async () => {
    const keys = await redis.keys(`mike:ratelimit:test-${run}-*`);
    if (keys.length) await redis.del(...keys);
    await redis.quit();
  });

  it("gives replicas one count, and each limiter its own", async () => {
    const [first, second] = [await replica(), await replica()];
    expect(await first(name("shared"))("a")).toBe(1);
    expect(await second(name("shared"))("a")).toBe(2);
    expect(await second(name("shared"))("b")).toBe(1);
    expect(await second(name("other"))("a")).toBe(1);
  });

  it("loses no hit when replicas count at the same time", async () => {
    const hits = [(await replica())(name("race")), (await replica())(name("race"))];
    const counted = await Promise.all(Array.from({ length: 60 }, (_, i) => hits[i % 2]("a")));
    expect(counted.sort((a, b) => a - b)).toEqual(Array.from({ length: 60 }, (_, i) => i + 1));
  });

  it("starts again for every replica when the window ends", async () => {
    const windowMs = 1_500;
    const [first, second] = [await replica(), await replica()].map((of) => of(name("window"), { windowMs }));
    const nextWindow = () =>
      new Promise((resolve) => setTimeout(resolve, windowMs - (Date.now() % windowMs) + 20));
    await nextWindow();
    expect(await first("a")).toBe(1);
    expect(await second("a")).toBe(2);
    await nextWindow();
    expect(await second("a")).toBe(1);
    expect(await first("a")).toBe(2);
  });

  it("takes a successful request back, and leaves no count without an expiry", async () => {
    const hits = (await replica())(name("refund"), { skipSuccessfulRequests: true });
    await hits("a", "/fail");
    await hits("a");
    const [key] = await redis.keys(`mike:ratelimit:${name("refund")}:*`);
    await vi.waitFor(async () => expect(await redis.hvals(key)).toEqual(["1"]));
    expect(await redis.pttl(key)).toBeGreaterThan(0);
  });

  it("keeps a mailbox's budget spent across a restart of the API", async () => {
    auth.resetPasswordForEmail.mockResolvedValue({ data: {}, error: null });
    const email = `${run}@firm.example`;
    const reset = (app: express.Express) =>
      request(app)
        .post("/auth/password-reset")
        .set("Origin", "https://app.example.test")
        .send({ email });

    await replica();
    const before = (await import("../../app.js")).app;
    await reset(before).expect(204);
    await reset(before).expect(204);
    expect(auth.resetPasswordForEmail).toHaveBeenCalledTimes(2);

    await replica();
    const after = (await import("../../app.js")).app;
    expect(after).not.toBe(before);
    await reset(after).expect(204);
    expect(auth.resetPasswordForEmail).toHaveBeenCalledTimes(2);
  });
});
