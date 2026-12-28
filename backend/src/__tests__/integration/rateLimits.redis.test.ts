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
import type express from "express";
import type { Options, Store } from "express-rate-limit";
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
  return { url, auth: { resetPasswordForEmail: vi.fn() } };
});

vi.mock("../../lib/authSession", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createRequestSupabase: () => ({ auth }),
}));

const closers: (() => Promise<void>)[] = [];

/** A process of its own as far as counting goes: fresh modules, fresh connection. */
async function replica() {
  vi.resetModules();
  const connection = await import("../../lib/queue/connection.js");
  closers.push(connection.closeRedisConnection);
  const { rateLimitStore } = await import("../../lib/rateLimitStore.js");
  await new Promise<void>((resolve) => {
    const client = connection.getRedisProducerConnection();
    if (client.status === "ready") resolve();
    else client.once("ready", () => resolve());
  });
  return (name: string, windowMs = 60_000): Store => {
    const store = rateLimitStore(name);
    void store.init?.({ windowMs } as Options);
    return store;
  };
}

const hits = async (store: Store, key: string) => (await store.increment(key)).totalHits;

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
    expect(await hits(first(name("shared")), "a")).toBe(1);
    expect(await hits(second(name("shared")), "a")).toBe(2);
    expect(await hits(second(name("shared")), "b")).toBe(1);
    expect(await hits(second(name("other")), "a")).toBe(1);
  });

  it("loses no hit when replicas count at the same time", async () => {
    const stores = [(await replica())(name("race")), (await replica())(name("race"))];
    const counted = await Promise.all(
      Array.from({ length: 100 }, (_, i) => hits(stores[i % 2], "a")),
    );
    expect(counted.sort((a, b) => a - b)).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
  });

  it("starts the window at the first hit and does not extend it", async () => {
    const store = (await replica())(name("window"), 400);
    const { resetTime } = await store.increment("a");
    await new Promise((resolve) => setTimeout(resolve, 200));
    const second = await store.increment("a");
    expect(second.totalHits).toBe(2);
    expect(Math.abs(second.resetTime!.getTime() - resetTime!.getTime())).toBeLessThan(100);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await hits(store, "a")).toBe(1);
  });

  it("takes a hit back, and leaves nothing behind for a window that is over", async () => {
    const store = (await replica())(name("decrement"));
    await store.increment("a");
    await store.increment("a");
    await store.decrement("a");
    expect(await hits(store, "a")).toBe(2);
    await store.resetKey("a");
    await store.decrement("a");
    expect(await redis.keys(`mike:ratelimit:${name("decrement")}:*`)).toEqual([]);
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
