// "An upload was queued", from an API process to a standalone worker, through
// a real Redis. Skipped without REDIS_TEST_URL; CI's backend job sets it.
import { afterEach, describe, expect, it, vi } from "vitest";
import IORedis from "ioredis";

const url = vi.hoisted(() => {
  const url = process.env.REDIS_TEST_URL;
  if (url) {
    process.env.REDIS_URL = url;
    process.env.QUEUE_DRIVER = "redis";
  }
  return url;
});

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Fresh modules and connections: another process, as far as Redis can tell. */
async function anotherProcess() {
  vi.resetModules();
  const connection = await import("../../lib/queue/connection.js");
  cleanups.push(connection.closeRedisConnection);
  return import("../../modules/uploads/uploads.wake.js");
}

async function worker() {
  const { listenForRemoteUploadJobs } = await anotherProcess();
  const changed = vi.fn();
  const remote = listenForRemoteUploadJobs(changed);
  cleanups.push(() => remote.stop());
  await vi.waitFor(() => expect(remote.listening).toBe(true));
  return { remote, changed };
}

describe.skipIf(!url)("upload signals through Redis", () => {
  it("wakes every listening worker when an API queues a job", async () => {
    const workers = [await worker(), await worker()];
    const api = await anotherProcess();
    workers.forEach(({ changed }) => changed.mockClear());
    api.notifyUploadJobQueued();
    for (const { changed } of workers) await vi.waitFor(() => expect(changed).toHaveBeenCalled());
  });

  it("says so when the connection drops, and subscribes again by itself", async () => {
    const admin = new IORedis(url!);
    cleanups.push(() => admin.quit());
    const subscribers = async () =>
      [...String(await admin.client("LIST", "TYPE", "PUBSUB")).matchAll(/^id=(\d+)/gm)].map(([, id]) => id);
    const before = new Set(await subscribers());
    const { remote, changed } = await worker();
    const seen: boolean[] = [];
    changed.mockReset().mockImplementation(() => seen.push(remote.listening));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    // This worker's connection only: the server may have other subscribers.
    const [own] = (await subscribers()).filter((id) => !before.has(id));
    await admin.client("KILL", "ID", own);
    await vi.waitFor(() => expect(seen).toEqual([false, true]), { timeout: 5_000 });

    const api = await anotherProcess();
    seen.length = 0;
    api.notifyUploadJobQueued();
    await vi.waitFor(() => expect(seen).toEqual([true]));
  });

  it("hears nothing once stopped", async () => {
    const [stopped, other] = [await worker(), await worker()];
    stopped.remote.stop();
    stopped.changed.mockClear();
    other.changed.mockClear();
    (await anotherProcess()).notifyUploadJobQueued();
    await vi.waitFor(() => expect(other.changed).toHaveBeenCalled());
    expect(stopped.changed).not.toHaveBeenCalled();
  });
});
