// "An upload was queued", from an API process to a standalone worker, through
// a real Redis. Skipped without REDIS_TEST_URL; CI's backend job sets it.
import { afterEach, describe, expect, it, vi } from "vitest";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";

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
    // Through a relay, so that only this worker's connection can be cut.
    const { hostname, port } = new URL(url!);
    const sockets = new Set<Socket>();
    const relay = createServer((near) => {
      const far = connect(Number(port || 6379), hostname);
      for (const [from, to] of [[near, far], [far, near]]) {
        sockets.add(from);
        from.on("error", () => {}).on("close", () => to.destroy()).pipe(to);
      }
    });
    await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => relay.close());
    const relayed = new URL(url!);
    relayed.host = `127.0.0.1:${(relay.address() as AddressInfo).port}`;
    process.env.REDIS_URL = relayed.href;
    cleanups.push(() => (process.env.REDIS_URL = url));
    const { remote, changed } = await worker();
    const seen: boolean[] = [];
    changed.mockReset().mockImplementation(() => seen.push(remote.listening));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    sockets.forEach((socket) => socket.destroy());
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
