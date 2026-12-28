// "A job was just queued" signal from the API to the upload worker.
//
// The worker polls an empty queue slowly (see uploads.claimLoop.ts). Without
// a signal, a file uploaded into an idle system would wait for the next poll
// before processing starts. A BroadcastChannel reaches every thread of this
// process, so it covers both in-process worker modes: "thread" (the default)
// and "inline".
//
// The worker also signals itself, for the time a job it put back in the queue
// (a retry, a parser-busy deferral) becomes claimable again.
//
// A standalone worker process hears no BroadcastChannel of the API's. With
// Redis the API also publishes the signal there, and that worker subscribes.
//
// It is a latency shortcut, never the delivery mechanism. A standalone worker
// polls every second whenever it is not subscribed (see
// startUploadProcessingWorkers); a lost signal costs seconds, not the job.

import { BroadcastChannel } from "node:worker_threads";
import IORedis from "ioredis";
import { redisEnabled } from "../../lib/dbq/driver";
import { log } from "../../lib/log";
import { createPollFailureGate, pollFailureClass } from "../../lib/observability/pollFailureGate";
import {
  getRedisProducerConnection,
  REDIS_URL,
  waitForRedisProducer,
  watchQueueErrors,
  withRedisTimeout,
} from "../../lib/queue/connection";

export const UPLOAD_JOB_QUEUED_CHANNEL = "mike:upload-job-queued";

let sender: BroadcastChannel | null = null;

/** Tell the upload workers, here and in other processes, that a job is ready to claim. */
export function notifyUploadJobQueued(): void {
  wakeThisProcess();
  // Not awaited: the caller is answering a request, and the poll covers a
  // signal that Redis did not take.
  if (redisEnabled()) {
    void publish().then(
      () => publishing.success(),
      (error) => {
        if (publishing.failure(error).report) {
          log.warn("upload-signal", "Redis did not take a signal; uploads may wait for a poll", pollFailureClass(error));
        }
      },
    );
  }
}

const publishing = createPollFailureGate({
  label: "[upload-signal] publish",
  baseDelayMs: 0,
  maxDelayMs: 0,
});

/** How long a signal may wait for this process's connection to be made. */
const CONNECT_TIMEOUT_MS = 5_000;
let connecting: Promise<boolean> | null = null;

async function publish(): Promise<void> {
  // A connection still being made refuses commands, and an API's first upload
  // is what makes it. Signals share the wait: it can be a long outage.
  connecting ??= waitForRedisProducer(CONNECT_TIMEOUT_MS).finally(() => {
    connecting = null;
  });
  if (!(await connecting)) throw new Error("Redis did not accept a connection in time");
  await withRedisTimeout("upload signal", () =>
    getRedisProducerConnection().publish(UPLOAD_JOB_QUEUED_CHANNEL, "queued"),
  );
}

function wakeThisProcess(): void {
  try {
    if (!sender) {
      sender = new BroadcastChannel(UPLOAD_JOB_QUEUED_CHANNEL);
      // Never the reason the process stays alive.
      sender.unref();
    }
    sender.postMessage("queued");
  } catch {
    // The job is in the database either way; the worker's poll finds it.
  }
}

/** Call `listener` whenever a job is queued in this process. Returns a stop function. */
export function onUploadJobQueued(listener: () => void): () => void {
  const channel = new BroadcastChannel(UPLOAD_JOB_QUEUED_CHANNEL);
  channel.onmessage = () => listener();
  channel.unref();
  return () => channel.close();
}

/** How long a refused subscription waits before it is tried again. */
export const SUBSCRIBE_RETRY_MS = 60_000;

export type RemoteUploadSignals = {
  /** True while a signal published now would be heard. */
  readonly listening: boolean;
  stop(): void;
};

/**
 * Hear the jobs that API processes elsewhere queue. `onChange` is called for
 * each one, and whenever `listening` changes: a job may have been queued while
 * nobody listened, and the caller's own polling has to pick up or slow down.
 */
export function listenForRemoteUploadJobs(onChange: () => void): RemoteUploadSignals {
  if (!redisEnabled()) return { listening: false, stop() {} };
  let listening = false;
  let stopped = false;
  const set = (next: boolean) => {
    if (stopped || listening === next) return;
    listening = next;
    onChange();
  };
  // Its own connection: one that is subscribed can send no other command.
  const subscriber = new IORedis(REDIS_URL, {
    maxRetriesPerRequest: null,
    // Subscribed below on every connect, to know when it has taken effect.
    autoResubscribe: false,
    // Or each reconnect would repeat the unanswered ones as well.
    autoResendUnfulfilledCommands: false,
  });
  let retry: ReturnType<typeof setTimeout> | undefined;
  const subscribe = () => {
    clearTimeout(retry);
    subscriber.subscribe(UPLOAD_JOB_QUEUED_CHANNEL).then(
      () => set(true),
      (error) => {
        // A dropped connection subscribes again when it is ready.
        if (stopped || subscriber.status !== "ready") return;
        // Refused: until that is put right, the worker polls every second.
        log.warn("upload-signal", "Redis refused the subscription; polling every second", pollFailureClass(error));
        retry = setTimeout(subscribe, SUBSCRIBE_RETRY_MS);
        retry.unref();
      },
    );
  };
  watchQueueErrors(subscriber, "connection");
  subscriber.on("message", () => {
    if (!stopped) onChange();
  });
  subscriber.on("ready", subscribe);
  subscriber.on("close", () => {
    clearTimeout(retry);
    set(false);
  });
  return {
    get listening() {
      return listening;
    },
    stop() {
      stopped = true;
      listening = false;
      clearTimeout(retry);
      subscriber.disconnect();
    },
  };
}

/** Signal when a job this process requeued becomes claimable, at `dueAtMs`. */
export function notifyUploadJobDueAt(dueAtMs: number): void {
  setTimeout(wakeThisProcess, Math.max(0, dueAtMs - Date.now())).unref();
}
