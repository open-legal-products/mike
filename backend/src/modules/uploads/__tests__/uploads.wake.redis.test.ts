import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { clients } = vi.hoisted(() => ({
  clients: [] as { options: Record<string, unknown>; status: string; subscribe: ReturnType<typeof vi.fn>; emit(event: string): boolean }[],
}));
vi.mock("ioredis", () => ({
  default: class extends EventEmitter {
    status = "ready";
    subscribe = vi.fn();
    disconnect = vi.fn();
    constructor(_url: string, readonly options: Record<string, unknown>) {
      super();
      clients.push(this);
    }
  },
}));
const { waitForRedisProducer } = vi.hoisted(() => ({ waitForRedisProducer: vi.fn() }));
vi.mock("../../../lib/queue/connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../lib/queue/connection")>()),
  waitForRedisProducer,
}));
vi.mock("../../../lib/dbq/driver", () => ({ redisEnabled: () => true }));

import { listenForRemoteUploadJobs, notifyUploadJobQueued, SUBSCRIBE_RETRY_MS } from "../uploads.wake";

const refusal = new Error("NOPERM this user has no permissions to access one of the channels");

beforeEach(() => {
  clients.length = 0;
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("listenForRemoteUploadJobs", () => {
  it("tries a refused subscription again, without a new connection", async () => {
    const remote = listenForRemoteUploadJobs(() => {});
    const [client] = clients;
    client.subscribe.mockRejectedValueOnce(refusal).mockResolvedValue(1);
    client.emit("ready");
    await vi.advanceTimersByTimeAsync(0);
    expect(remote.listening).toBe(false);
    expect(console.warn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(SUBSCRIBE_RETRY_MS);
    expect(remote.listening).toBe(true);
    remote.stop();
  });

  it("stops trying once stopped, or once the connection is gone", async () => {
    const remote = listenForRemoteUploadJobs(() => {});
    const [client] = clients;
    client.subscribe.mockRejectedValue(refusal);
    client.emit("ready");
    await vi.advanceTimersByTimeAsync(0);
    client.emit("close");
    await vi.advanceTimersByTimeAsync(SUBSCRIBE_RETRY_MS * 3);
    expect(client.subscribe).toHaveBeenCalledTimes(1);
    client.emit("ready");
    await vi.advanceTimersByTimeAsync(0);
    remote.stop();
    await vi.advanceTimersByTimeAsync(SUBSCRIBE_RETRY_MS * 3);
    expect(client.subscribe).toHaveBeenCalledTimes(2);
  });

  it("does not let unanswered subscriptions pile up over reconnects", () => {
    listenForRemoteUploadJobs(() => {}).stop();
    expect(clients[0].options).toMatchObject({
      autoResubscribe: false,
      autoResendUnfulfilledCommands: false,
    });
  });
});

describe("notifyUploadJobQueued", () => {
  it("does not print the Redis URL, which can hold a password", async () => {
    const error = Object.assign(new TypeError("Invalid URL"), { input: "redis://:hunter2@bad host" });
    waitForRedisProducer.mockRejectedValue(error);
    notifyUploadJobQueued();
    await vi.advanceTimersByTimeAsync(0);
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(vi.mocked(console.warn).mock.calls.flat().some((part) => part === error)).toBe(false);
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain("hunter2");
  });

  it("logs an outage once, and no recovery while there is no connection", async () => {
    const recovered = vi.spyOn(console, "log").mockImplementation(() => {});
    waitForRedisProducer.mockResolvedValue(false);
    for (let i = 0; i < 3; i++) {
      notifyUploadJobQueued();
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(recovered).not.toHaveBeenCalled();
  });
});
