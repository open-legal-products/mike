import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPollFailureGate } from "../../../lib/observability/pollFailureGate";
import { startClaimLoop, type ClaimLoop } from "../uploads.claimLoop";
import {
  notifyUploadJobDueAt,
  notifyUploadJobQueued,
  onUploadJobQueued,
  UPLOAD_JOB_QUEUED_CHANNEL,
} from "../uploads.wake";

type Deferred = { resolve: () => void; reject: (error: unknown) => void };

function harness(options: { concurrency: number; queued?: number }) {
  let queued = options.queued ?? 0;
  let claimError: unknown = null;
  let claimed = 0;
  const jobs = new Map<string, Deferred>();
  const quiet = { warn: () => {}, log: () => {} };
  const failures = createPollFailureGate({
    label: "[test] claim",
    baseDelayMs: 1_000,
    maxDelayMs: 30_000,
    log: quiet,
  });
  const claim = vi.fn(async () => {
    if (claimError) throw claimError;
    if (queued === 0) return null;
    queued -= 1;
    claimed += 1;
    return `job-${claimed}`;
  });
  const run = vi.fn(
    (jobId: string) =>
      new Promise<void>((resolve, reject) => {
        jobs.set(jobId, { resolve, reject });
      }),
  );
  const onFailure = vi.fn();
  const loop: ClaimLoop = startClaimLoop({
    concurrency: options.concurrency,
    claim,
    run,
    idleDelayMs: 1_000,
    maxIdleDelayMs: 15_000,
    failures,
    onFailure,
  });
  return {
    loop,
    claim,
    run,
    onFailure,
    enqueue: (count: number) => {
      queued += count;
    },
    failClaims: (error: unknown) => {
      claimError = error;
    },
    finish: (jobId: string) => jobs.get(jobId)!.resolve(),
    fail: (jobId: string, error: unknown) => jobs.get(jobId)!.reject(error),
  };
}

describe("upload claim loop", () => {
  let loop: ClaimLoop | null = null;
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    loop?.stop();
    loop = null;
    vi.useRealTimers();
  });

  it("polls an empty queue once per interval, doubling to the ceiling, whatever the concurrency", async () => {
    const h = harness({ concurrency: 8 });
    loop = h.loop;

    // Claims at 0, 1, 3, 7 and 15 s, then every 15 s.
    await vi.advanceTimersByTimeAsync(0);
    expect(h.claim).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(h.claim).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.claim).toHaveBeenCalledTimes(9);

    // An hour of nothing to do: 4 claims a minute, not 8 a second.
    h.claim.mockClear();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(h.claim).toHaveBeenCalledTimes(240);
  });

  it("fills every slot from a backlog without waiting, then stops claiming until one frees", async () => {
    const h = harness({ concurrency: 4, queued: 10 });
    loop = h.loop;

    await vi.advanceTimersByTimeAsync(0);
    expect(h.run.mock.calls.map(([jobId]) => jobId)).toEqual([
      "job-1",
      "job-2",
      "job-3",
      "job-4",
    ]);

    // Every slot is busy: no polling at all, however long the jobs take.
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.claim).toHaveBeenCalledTimes(4);
    expect(h.run).toHaveBeenCalledTimes(4);

    // A finished job claims its replacement at once.
    h.finish("job-2");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.run).toHaveBeenCalledTimes(5);
    expect(h.run).toHaveBeenLastCalledWith("job-5");
    expect(h.claim).toHaveBeenCalledTimes(5);
  });

  it("returns to the base interval once a job turns up", async () => {
    const h = harness({ concurrency: 2 });
    loop = h.loop;
    await vi.advanceTimersByTimeAsync(60_000);
    h.claim.mockClear();

    h.enqueue(1);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(h.run).toHaveBeenCalledTimes(1);
    // The claim that found the job is followed by one for the free slot,
    // which finds nothing and waits the base interval again, not 15 s.
    h.claim.mockClear();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.claim).toHaveBeenCalledTimes(1);
  });

  it("claims at once when woken, instead of waiting out the idle interval", async () => {
    const h = harness({ concurrency: 2 });
    loop = h.loop;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(h.run).not.toHaveBeenCalled();

    h.enqueue(1);
    h.loop.wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.run).toHaveBeenCalledWith("job-1");
  });

  it("asks again when woken during a claim that then finds nothing", async () => {
    const h = harness({ concurrency: 2 });
    loop = h.loop;
    await vi.advanceTimersByTimeAsync(60_000);

    // The claim is in flight (it looked before the job existed) when the
    // wake arrives.
    let release!: (value: null) => void;
    h.claim.mockImplementationOnce(
      () => new Promise<null>((resolve) => { release = resolve; }),
    );
    await vi.advanceTimersByTimeAsync(15_000);
    h.enqueue(1);
    h.loop.wake();
    release(null);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.run).toHaveBeenCalledWith("job-1");
  });

  it("does not claim when woken with every slot busy", async () => {
    const h = harness({ concurrency: 1, queued: 2 });
    loop = h.loop;
    await vi.advanceTimersByTimeAsync(0);
    expect(h.claim).toHaveBeenCalledTimes(1);

    h.loop.wake();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.claim).toHaveBeenCalledTimes(1);
  });

  it("backs a failing claim off through the gate, and a wake does not retry it early", async () => {
    const h = harness({ concurrency: 4 });
    loop = h.loop;
    const broken = Object.assign(new Error("rpc missing"), { code: "PGRST202" });
    h.failClaims(broken);

    await vi.advanceTimersByTimeAsync(0);
    expect(h.onFailure).toHaveBeenCalledTimes(1);
    expect(h.onFailure.mock.calls[0][0]).toBe(broken);
    expect(h.onFailure.mock.calls[0][1]).toMatchObject({ report: true, delayMs: 1_000 });

    // 1, 2, 4, 8, 16, then 30 s apart: ten minutes is about 25 attempts.
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    const attempts = h.claim.mock.calls.length;
    expect(attempts).toBeGreaterThan(15);
    expect(attempts).toBeLessThan(30);
    expect(h.onFailure.mock.calls.filter(([, verdict]) => verdict.report)).toHaveLength(1);

    h.loop.wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.claim).toHaveBeenCalledTimes(attempts);

    // Recovery: the next due attempt succeeds and normal polling resumes.
    h.failClaims(null);
    h.enqueue(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.run).toHaveBeenCalledWith("job-1");
  });

  it("reports a job whose wrapper throws and frees its slot", async () => {
    const h = harness({ concurrency: 1, queued: 2 });
    loop = h.loop;
    await vi.advanceTimersByTimeAsync(0);
    const lost = new Error("lease lost");

    h.fail("job-1", lost);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.onFailure).toHaveBeenCalledWith(lost, expect.objectContaining({ report: true }));
    // The slot is free again after the gate's delay.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.run).toHaveBeenLastCalledWith("job-2");
  });

  it("claims nothing after stop, even when a running job finishes", async () => {
    const h = harness({ concurrency: 1, queued: 2 });
    loop = h.loop;
    await vi.advanceTimersByTimeAsync(0);

    h.loop.stop();
    h.finish("job-1");
    h.loop.wake();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.claim).toHaveBeenCalledTimes(1);
  });
});

describe("upload job queued signal", () => {
  it("reaches a listener on the same thread", async () => {
    const listener = vi.fn();
    const stop = onUploadJobQueued(listener);
    try {
      notifyUploadJobQueued();
      await vi.waitFor(() => expect(listener).toHaveBeenCalled());
    } finally {
      stop();
    }
  });

  it("reaches a listener from another thread, as the API reaches the uploads worker thread", async () => {
    const listener = vi.fn();
    const stop = onUploadJobQueued(listener);
    const thread = new Worker(
      `const { BroadcastChannel, workerData } = require("node:worker_threads");
       const channel = new BroadcastChannel(workerData);
       channel.postMessage("queued");
       channel.close();`,
      { eval: true, workerData: UPLOAD_JOB_QUEUED_CHANNEL },
    );
    try {
      await vi.waitFor(() => expect(listener).toHaveBeenCalled(), { timeout: 5_000 });
    } finally {
      stop();
      await thread.terminate();
    }
  });

  it("signals when a requeued job comes due, not before", async () => {
    vi.useFakeTimers();
    const listener = vi.fn();
    const stop = onUploadJobQueued(listener);
    const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
    try {
      notifyUploadJobDueAt(Date.now() + 30_000);
      vi.advanceTimersByTime(29_999);
      vi.useRealTimers();
      for (let turn = 0; turn < 5; turn++) await settle();
      expect(listener).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      stop();
    }
  });

  it("signals a requeued job once its time has come", async () => {
    vi.useFakeTimers();
    const listener = vi.fn();
    const stop = onUploadJobQueued(listener);
    try {
      notifyUploadJobDueAt(Date.now() + 30_000);
      vi.advanceTimersByTime(30_000);
      vi.useRealTimers();
      await vi.waitFor(() => expect(listener).toHaveBeenCalledOnce());
    } finally {
      vi.useRealTimers();
      stop();
    }
  });

  it("stops delivering once the listener is removed", async () => {
    const listener = vi.fn();
    const heard = vi.fn();
    const stopHeard = onUploadJobQueued(heard);
    onUploadJobQueued(listener)();
    try {
      notifyUploadJobQueued();
      await vi.waitFor(() => expect(heard).toHaveBeenCalled());
      expect(listener).not.toHaveBeenCalled();
    } finally {
      stopHeard();
    }
  });
});
