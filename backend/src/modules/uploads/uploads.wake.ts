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
// It is a latency shortcut, never the delivery mechanism. A standalone worker
// process hears no API, so it keeps polling every second instead (see
// startUploadProcessingWorkers); a lost signal costs seconds, not the job.

import { BroadcastChannel } from "node:worker_threads";

export const UPLOAD_JOB_QUEUED_CHANNEL = "mike:upload-job-queued";

let sender: BroadcastChannel | null = null;

/** Tell this process's upload worker that a job is ready to claim. */
export function notifyUploadJobQueued(): void {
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

/** Signal when a job this process requeued becomes claimable, at `dueAtMs`. */
export function notifyUploadJobDueAt(dueAtMs: number): void {
  setTimeout(notifyUploadJobQueued, Math.max(0, dueAtMs - Date.now())).unref();
}
