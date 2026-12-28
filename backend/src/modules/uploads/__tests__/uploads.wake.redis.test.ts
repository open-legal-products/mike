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
vi.mock("../../../lib/dbq/driver", () => ({ redisEnabled: () => true }));

import { listenForRemoteUploadJobs, SUBSCRIBE_RETRY_MS } from "../uploads.wake";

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
