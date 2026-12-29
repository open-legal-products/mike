import type { Readable } from "node:stream";

/** Tear a flowing body down when `signal` aborts, so no socket is left half-read. */
export function releaseOnAbort(body: Readable, signal?: AbortSignal): void {
  if (!signal) return;
  const stop = () => body.destroy(signal.reason);
  if (signal.aborted) return void stop();
  signal.addEventListener("abort", stop, { once: true });
  body.once("close", () => signal.removeEventListener("abort", stop));
}

/** Read a whole body into a buffer of its own, giving up when `signal` aborts. */
export async function collectBody(body: Readable, signal: AbortSignal): Promise<ArrayBuffer> {
  releaseOnAbort(body, signal);
  const chunks: Uint8Array[] = [];
  for await (const chunk of body) chunks.push(chunk as Uint8Array);
  // Buffer.concat may return a view of Node's shared pool; copy it out.
  return new Uint8Array(Buffer.concat(chunks)).buffer;
}
