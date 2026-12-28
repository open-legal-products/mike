// Search pacing shared through a real Redis. Skipped without REDIS_TEST_URL;
// CI's backend job starts a Redis and sets it. Every key is this run's own.
import { randomUUID } from "node:crypto";
import IORedis from "ioredis";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const url = vi.hoisted(() => {
  const url = process.env.REDIS_TEST_URL;
  if (url) {
    process.env.REDIS_URL = url;
    process.env.QUEUE_DRIVER = "redis";
  }
  return url;
});

const closers: (() => Promise<void>)[] = [];

/** Fresh modules and a fresh connection: a process of its own, for pacing. */
async function replica() {
  vi.resetModules();
  const connection = await import("../../lib/queue/connection.js");
  closers.push(connection.closeRedisConnection);
  const client = connection.getRedisProducerConnection();
  if (client.status !== "ready") {
    await new Promise<void>((resolve) => client.once("ready", () => resolve()));
  }
  return (await import("../../lib/webSearch/sharedSlots.js")).reserveSharedSlot;
}

describe.skipIf(!url)("search turns in Redis", () => {
  let redis: IORedis;
  beforeAll(() => {
    redis = new IORedis(url!);
  });
  afterEach(async () => {
    await Promise.all(closers.splice(0).map((close) => close()));
  });
  afterAll(() => redis.quit());

  it("spaces the searches of every replica that uses one key", async () => {
    const replicas = [await replica(), await replica()];
    const key = `key-${randomUUID()}`;
    const waits = await Promise.all(
      Array.from({ length: 8 }, (_, i) => replicas[i % 2](key, 1_000, 10_000)),
    );
    const sorted = (waits as number[]).sort((a, b) => a - b);
    sorted.forEach((wait, i) => {
      expect(wait).toBeLessThanOrEqual(i * 1_000);
      expect(wait).toBeGreaterThan(i * 1_000 - 500);
    });
    // Another key has a pace of its own.
    expect(await replicas[0](`key-${randomUUID()}`, 1_000, 10_000)).toBe(0);
  });

  it("refuses a turn that is too far away, without taking it", async () => {
    const reserve = await replica();
    const key = `key-${randomUUID()}`;
    expect(await reserve(key, 1_000, 1_500)).toBe(0);
    expect(await reserve(key, 1_000, 1_500)).toBeGreaterThan(500);
    for (let i = 0; i < 3; i++) expect(await reserve(key, 1_000, 1_500)).toBe("full");
    // Had the refused ones been booked, the next turn would be 5 s away.
    expect(await reserve(key, 1_000, 10_000)).toBeLessThanOrEqual(2_000);
  });

  it("forgets a key once it is free again, and never stores the key itself", async () => {
    const reserve = await replica();
    const secret = `secret-${randomUUID()}`;
    const before = new Set(await redis.keys("mike:search-slot:*"));
    await reserve(secret, 300, 1_000);
    const added = (await redis.keys("mike:search-slot:*")).filter((key) => !before.has(key));
    expect(added).toHaveLength(1);
    expect(added[0]).not.toContain(secret);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(await redis.exists(added[0])).toBe(0);
  });
});
