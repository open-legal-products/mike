// One model request: Pi's stream of events turned into the callbacks the
// tool loop reports, bounded by the same first-chunk and idle deadlines the
// web enforces in providerDeadlines.ts.
import { streamChunkTimeouts } from "../../runtimeConfig";
import { streamAbortedError } from "../shared";
import { piRequestError, recordingFetch, type ExchangeRecord } from "./errors";
import type { LoadedPi, PiAi } from "./load";
import { tolerantSink } from "./localModels";
import type { PiTarget } from "./models";
import { apiOptions, type StepRequest } from "./options";
import { handlerSink, type StepHandlers } from "./sink";

/**
 * The step's deadlines: the first chunk within firstChunkMs (headers
 * included), then no gap longer than chunkMs between chunks. A deadline
 * aborts the request with the same TimeoutError text the web's does, which
 * providerErrors.ts reads as a stall.
 */
function stepDeadlines(caller: AbortSignal | undefined) {
  const limits = streamChunkTimeouts();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let fired: DOMException | undefined;
  const arm = (label: string, ms: number) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      fired = new DOMException(`${label} timeout of ${ms}ms exceeded`, "TimeoutError");
      controller.abort(fired);
    }, ms);
    timer.unref?.();
  };
  arm("First chunk", limits.firstChunkMs);
  return {
    signal: caller ? AbortSignal.any([caller, controller.signal]) : controller.signal,
    rearm: () => arm("Chunk", limits.chunkMs),
    fired: () => fired,
    cancel: () => controller.abort(),
    dispose: () => clearTimeout(timer),
  };
}

export type StepCall = {
  context: PiAi.Context;
  request: StepRequest;
  /** The conversation's id, for the provider's prompt cache. */
  sessionId?: string;
  signal?: AbortSignal;
  handlers: StepHandlers;
  /** Every provider event, for the development-only raw stream log. */
  onRawEvent?: (data: unknown) => void;
};

/**
 * One model request. Resolves with the step's message once the model has
 * finished; rejects with an abort, a stall or the provider's failure.
 */
export async function runStep(
  { models }: LoadedPi,
  target: PiTarget,
  step: StepCall,
): Promise<PiAi.AssistantMessage> {
  if (step.signal?.aborted) throw streamAbortedError();
  const handlers = handlerSink(step.handlers);
  const sink = target.tolerateTextToolCalls
    ? tolerantSink(handlers, !!step.context.tools?.length)
    : handlers;
  const exchange: ExchangeRecord = {};
  const deadlines = stepDeadlines(step.signal);
  const { options, patchPayload } = apiOptions(target, step.request);
  const announced = new Set<number>();
  let settled = false;
  try {
    const stream = models.stream(target.model, step.context, {
      ...options,
      apiKey: target.apiKey,
      headers: target.headers,
      signal: deadlines.signal,
      // Mike retries in providers.ts; Pi's own retries would repeat them.
      maxRetries: 0,
      identity: { userAgent: "short" },
      fetch: recordingFetch(() => target.transport ?? globalThis.fetch, exchange),
      // Anthropic continuation threads keep the conversation on Anthropic's
      // side between requests; every request here carries it whole.
      disableContinuation: true,
      ...(step.sessionId ? { sessionId: step.sessionId } : {}),
      ...(patchPayload ? { onPayload: (payload: unknown) => patchPayload(payload as Record<string, unknown>) } : {}),
      ...(step.onRawEvent ? { onProviderStreamEvent: step.onRawEvent } : {}),
    } as never);
    for await (const event of stream) {
      switch (event.type) {
        case "text_start":
          sink.reasoningEnd();
          break;
        case "text_delta":
          deadlines.rearm();
          sink.activity();
          sink.text(event.delta);
          break;
        case "thinking_start":
          sink.reasoningStart();
          break;
        case "thinking_delta":
          deadlines.rearm();
          sink.activity();
          sink.reasoningDelta(event.delta);
          break;
        case "thinking_end":
          sink.reasoningEnd();
          break;
        case "toolcall_start": {
          const block = event.partial.content[event.contentIndex];
          if (block?.type === "toolCall" && block.id && block.name) {
            announced.add(event.contentIndex);
            sink.toolInputStart({ id: block.id, name: block.name });
          }
          break;
        }
        case "toolcall_delta":
          deadlines.rearm();
          sink.activity();
          break;
        case "toolcall_end":
          deadlines.rearm();
          sink.activity();
          if (!announced.has(event.contentIndex)) {
            sink.toolInputStart({ id: event.toolCall.id, name: event.toolCall.name });
          }
          sink.toolCall(event.toolCall);
          break;
      }
    }
    const message = await stream.result();
    settled = true;
    if (message.stopReason === "aborted" || message.stopReason === "error") {
      if (step.signal?.aborted) throw streamAbortedError();
      const stalled = deadlines.fired();
      if (stalled) throw stalled;
      throw piRequestError(message, exchange, target.apiKey);
    }
    return sink.finish(message);
  } finally {
    if (!settled) deadlines.cancel();
    deadlines.dispose();
  }
}
