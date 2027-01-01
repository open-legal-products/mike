// The upload worker's claim loop: ONE poller feeding up to `concurrency`
// jobs, instead of one poller per job slot.
//
// Each slot used to poll on its own, once a second, whether or not anything
// was queued. With the default eight slots that was eight claim RPCs a second
// around the clock: about 690,000 requests a day against an idle database,
// each one an API log line and a response to pay egress for.
//
// Here the number of claims follows the work, not the slot count:
//   - a claimed job starts in a free slot and the loop claims again at once,
//     so a backlog still fills every slot as fast as the database answers;
//   - with every slot busy nothing is claimed at all; a job that finishes
//     asks for the next one itself;
//   - an empty queue is polled at an interval that doubles up to a ceiling,
//     and returns to the base interval as soon as a job turns up;
//   - wake() claims immediately, for a caller that knows a job was queued.
//
// The idle poll remains the backstop for jobs nothing announces: a lease
// that expired, a job another replica queued while its own slots were full.
// A caller with no source of wakes sets the ceiling equal to the base
// interval and gets a plain fixed-rate poll.

import type { PollFailureGate, PollFailureVerdict } from "../../lib/observability/pollFailureGate";

export type ClaimLoopOptions<Claim = string> = {
  /** Jobs allowed to run at once. */
  concurrency: number;
  /** Claim the next job, or null when none is ready. */
  claim: () => Promise<Claim | null>;
  /** Process one claimed job. */
  run: (claim: Claim) => Promise<void>;
  /** First interval between claims of an empty queue. */
  idleDelayMs: number;
  /**
   * Ceiling the idle interval doubles up to. A function is asked before each
   * wait, for a caller whose source of wakes can come and go.
   */
  maxIdleDelayMs: number | (() => number);
  failures: PollFailureGate;
  /** A claim or a job's wrapper threw; the gate has already been told. */
  onFailure: (error: unknown, verdict: PollFailureVerdict) => void;
};

export type ClaimLoop = {
  /** Claim now: a job is known to have been queued. */
  wake(): void;
  /** Stop claiming. Jobs already running finish on their own. */
  stop(): void;
};

export function startClaimLoop<Claim>(options: ClaimLoopOptions<Claim>): ClaimLoop {
  const concurrency = Math.max(1, Math.floor(options.concurrency));
  const baseIdleDelayMs = Math.max(1, options.idleDelayMs);
  const { maxIdleDelayMs } = options;
  const idleCeilingMs = () =>
    Math.max(
      baseIdleDelayMs,
      typeof maxIdleDelayMs === "function" ? maxIdleDelayMs() : maxIdleDelayMs,
    );
  const { failures } = options;

  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  let running = 0;
  let claiming = false;
  // Set when a wake or a finished job arrives while a claim is in flight:
  // that claim may have looked before the new work existed, so an empty
  // answer is not trusted and the loop asks once more.
  let recheck = false;
  let idleDelayMs = baseIdleDelayMs;

  const schedule = (delayMs: number) => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void fill();
    }, delayMs);
    timer.unref();
  };

  const settle = (failure?: { error: unknown }) => {
    running -= 1;
    let delayMs = 0;
    if (failure) {
      const verdict = failures.failure(failure.error);
      options.onFailure(failure.error, verdict);
      delayMs = verdict.delayMs;
    } else {
      failures.success();
    }
    if (claiming) recheck = true;
    else schedule(delayMs);
  };

  // Claims never overlap: one pass tops up the free slots, then decides when
  // the next pass is due. `null` means no timer: every slot is busy, and the
  // next job to finish starts the next pass.
  const fill = async () => {
    if (stopped || claiming) return;
    claiming = true;
    let nextDelayMs: number | null = null;
    try {
      while (!stopped && running < concurrency) {
        recheck = false;
        const claim = await options.claim();
        failures.success();
        if (stopped) break;
        if (claim === null) {
          if (recheck) continue;
          const ceilingMs = idleCeilingMs();
          nextDelayMs = Math.min(idleDelayMs, ceilingMs);
          idleDelayMs = Math.min(idleDelayMs * 2, ceilingMs);
          break;
        }
        idleDelayMs = baseIdleDelayMs;
        running += 1;
        void options.run(claim).then(
          () => settle(),
          (error: unknown) => settle({ error }),
        );
      }
    } catch (error) {
      const verdict = failures.failure(error);
      options.onFailure(error, verdict);
      nextDelayMs = verdict.delayMs;
    } finally {
      claiming = false;
    }
    if (nextDelayMs !== null) schedule(nextDelayMs);
  };

  schedule(0);
  return {
    wake() {
      if (stopped) return;
      idleDelayMs = baseIdleDelayMs;
      if (claiming) recheck = true;
      // While a failing claim is backed off, a wake must not turn into a
      // retry per upload against the broken dependency.
      else if (running < concurrency && !failures.failing) schedule(0);
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}
