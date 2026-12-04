// One model request: Pi's stream of events turned into the callbacks the
// tool loop reports, bounded by the same first-chunk and idle deadlines the
// web enforces in providerDeadlines.ts, and retried as the AI SDK retries.
import { randomUUID } from "node:crypto";
import { streamChunkTimeouts } from "../../runtimeConfig";
import { isDeterministicProviderQuota } from "../providerErrors";
import { streamAbortedError, withSseFixups } from "../shared";
import { PiProviderError, piRequestError, recordingFetch, type ExchangeRecord } from "./errors";
import type { LoadedPi, PiAi } from "./load";
import { tolerantSink } from "./localModels";
import type { PiTarget, StepRequest } from "./models";
import { apiOptions } from "./options";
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
  /** This step's own last edit of the request body. */
  patchPayload?: (payload: Record<string, unknown>) => Record<string, unknown>;
};

/**
 * The SDKs' own client metadata (Stainless headers), which the AI SDK does
 * not send either.
 */
const NO_SDK_METADATA: Record<string, null> = {
  "x-stainless-retry-count": null,
  "x-stainless-timeout": null,
  "x-stainless-lang": null,
  "x-stainless-package-version": null,
  "x-stainless-os": null,
  "x-stainless-arch": null,
  "x-stainless-runtime": null,
  "x-stainless-runtime-version": null,
  "anthropic-dangerous-direct-browser-access": null,
};

/**
 * Pi's Anthropic client switches to Claude Code's OAuth mode (a bearer token,
 * Claude Code's system prompt and betas) for any key containing
 * "sk-ant-oat". Whatever the user saved is an API key: Pi is handed this
 * placeholder and the key goes out as x-api-key, which the SDK sends last.
 */
const ANTHROPIC_KEY_PLACEHOLDER = "mike-anthropic-api-key";

// The AI SDK's retry policy: two more attempts, 2 s then 4 s apart, or as
// long as the provider's retry-after asks when that is under a minute.
const MAX_RETRIES = 2;
const FIRST_RETRY_DELAY_MS = 2_000;
const MAX_RETRY_AFTER_MS = 60_000;

/**
 * Finish reasons the AI SDK reports as "content-filter" and ends normally
 * with the text so far, where Pi reports a failure.
 */
const CONTENT_FILTER_REASONS = new Set([
  "content_filter",
  "refusal",
  "SAFETY",
  "IMAGE_SAFETY",
  "RECITATION",
  "BLOCKLIST",
  "PROHIBITED_CONTENT",
  "SPII",
  "content_filtered",
  "guardrail_intervened",
]);

export function isContentFilterStop(message: PiAi.AssistantMessage): boolean {
  return CONTENT_FILTER_REASONS.has(message.rawStopReason ?? "");
}

function retryDelayMs(error: unknown, attempt: number): number {
  const backoff = FIRST_RETRY_DELAY_MS * 2 ** attempt;
  const headers = error instanceof PiProviderError ? error.responseHeaders : undefined;
  let ms: number | undefined;
  const retryAfterMs = Number.parseFloat(headers?.["retry-after-ms"] ?? "");
  if (!Number.isNaN(retryAfterMs)) ms = retryAfterMs;
  const retryAfter = headers?.["retry-after"];
  if (ms === undefined && retryAfter) {
    const seconds = Number.parseFloat(retryAfter);
    ms = Number.isNaN(seconds) ? Date.parse(retryAfter) - Date.now() : seconds * 1_000;
  }
  return ms !== undefined && !Number.isNaN(ms) && ms >= 0 && (ms < MAX_RETRY_AFTER_MS || ms < backoff)
    ? ms
    : backoff;
}

/** A failure the AI SDK retries: a transient HTTP status, or no answer at all. */
function isRetryable(error: Error, exchange: ExchangeRecord): boolean {
  if (isDeterministicProviderQuota(error)) return false;
  if (error instanceof PiProviderError) return error.isRetryable;
  return exchange.fetchError !== undefined && exchange.status === undefined;
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(streamAbortedError());
    const onAbort = () => {
      clearTimeout(timer);
      reject(streamAbortedError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

class StepFailure {
  constructor(
    readonly error: Error,
    readonly retryable: boolean,
  ) {}
}

/**
 * One model request. Resolves with the step's message once the model has
 * finished; rejects with an abort, a stall or the provider's failure. A
 * transient failure before any output reached the handlers is retried.
 */
export async function runStep(
  pi: LoadedPi,
  target: PiTarget,
  step: StepCall,
): Promise<PiAi.AssistantMessage> {
  const retries = target.retries ?? MAX_RETRIES;
  for (let attempt = 0; ; attempt++) {
    if (step.signal?.aborted) throw streamAbortedError();
    try {
      return await attemptStep(pi, target, step);
    } catch (failure) {
      if (!(failure instanceof StepFailure)) throw failure;
      if (!failure.retryable || attempt >= retries || step.signal?.aborted) throw failure.error;
      await sleep(retryDelayMs(failure.error, attempt), step.signal);
    }
  }
}

async function attemptStep(
  { models }: LoadedPi,
  target: PiTarget,
  step: StepCall,
): Promise<PiAi.AssistantMessage> {
  const handlers = handlerSink(step.handlers);
  const sink = target.tolerateTextToolCalls
    ? tolerantSink(handlers, !!step.context.tools?.length)
    : handlers;
  const exchange: ExchangeRecord = {};
  const deadlines = stepDeadlines(step.signal);
  const { options, patchPayload } = apiOptions(target, step.request);
  const announced = new Set<number>();
  const rawArguments = new Map<number, string>();
  let emitted = false;
  let settled = false;
  const anthropic = target.api === "anthropic-messages";
  const send = async (input: RequestInfo | URL, init?: RequestInit) =>
    withSseFixups(await (target.transport ?? globalThis.fetch)(input, init));
  // A compatible server may leave a call's id out; Pi keeps it empty, and
  // two such calls in one step would be answered as one.
  const ensureId = (block: PiAi.ToolCall) => {
    if (!block.id) block.id = `call_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
    return block;
  };
  try {
    const stream = models.stream(target.model, step.context, {
      ...options,
      ...target.requestOptions,
      apiKey: anthropic ? ANTHROPIC_KEY_PLACEHOLDER : target.apiKey,
      headers: {
        ...NO_SDK_METADATA,
        ...target.headers,
        ...(anthropic ? { "x-api-key": target.apiKey } : {}),
      },
      signal: deadlines.signal,
      // runStep retries; Pi's own retries would repeat them.
      maxRetries: 0,
      identity: { userAgent: "short" },
      fetch: recordingFetch(() => send, exchange),
      // Anthropic continuation threads keep the conversation on Anthropic's
      // side between requests; every request here carries it whole.
      disableContinuation: true,
      // Pi reads PI_CACHE_RETENTION otherwise; "long" would ask for 24 h
      // OpenAI retention and 1 h Anthropic cache writes.
      cacheRetention: "short",
      ...(step.sessionId && target.sendSessionId !== false ? { sessionId: step.sessionId } : {}),
      onPayload: (payload: unknown) => {
        let body = payload as Record<string, unknown>;
        if (patchPayload) body = patchPayload(body);
        if (target.patchPayload) body = target.patchPayload(body, { sessionId: step.sessionId, request: step.request });
        if (step.patchPayload) body = step.patchPayload(body);
        return body;
      },
      ...(step.onRawEvent ? { onProviderStreamEvent: step.onRawEvent } : {}),
    } as never);
    for await (const event of stream) {
      switch (event.type) {
        case "text_start":
          sink.reasoningEnd();
          break;
        case "text_delta":
          deadlines.rearm();
          emitted = true;
          sink.activity();
          sink.text(event.delta);
          break;
        case "thinking_start":
          sink.reasoningStart();
          break;
        case "thinking_delta":
          deadlines.rearm();
          emitted = true;
          sink.activity();
          sink.reasoningDelta(event.delta);
          break;
        case "thinking_end":
          sink.reasoningEnd();
          break;
        case "toolcall_start": {
          const block = event.partial.content[event.contentIndex];
          if (block?.type === "toolCall" && block.name) {
            emitted = true;
            announced.add(event.contentIndex);
            sink.toolInputStart({ id: ensureId(block).id, name: block.name });
          }
          break;
        }
        case "toolcall_delta":
          deadlines.rearm();
          rawArguments.set(
            event.contentIndex,
            (rawArguments.get(event.contentIndex) ?? "") + event.delta,
          );
          sink.activity();
          break;
        case "toolcall_end": {
          deadlines.rearm();
          emitted = true;
          sink.activity();
          const call = ensureId(event.toolCall);
          if (!announced.has(event.contentIndex)) {
            sink.toolInputStart({ id: call.id, name: call.name });
          }
          sink.toolCall(markRepair(call, rawArguments.get(event.contentIndex)));
          break;
        }
      }
    }
    const message = await stream.result();
    settled = true;
    if (message.stopReason === "aborted" || message.stopReason === "error") {
      if (step.signal?.aborted) throw streamAbortedError();
      const stalled = deadlines.fired();
      if (stalled) throw stalled;
      if (
        isContentFilterStop(message) &&
        exchange.fetchError === undefined &&
        (exchange.status ?? 200) < 400
      ) {
        message.stopReason = "stop";
        delete message.errorMessage;
        return sink.finish(message);
      }
      const error = piRequestError(message, exchange, [target.apiKey, ...(target.secrets ?? [])]);
      throw new StepFailure(error, !emitted && isRetryable(error, exchange));
    }
    return sink.finish(message);
  } finally {
    if (!settled) deadlines.cancel();
    deadlines.dispose();
  }
}

/** The arguments text of a call Pi had to repair before it parsed; see loop.ts. */
export const REPAIRED_ARGUMENTS = Symbol("repairedArguments");

export type MaybeRepairedCall = PiAi.ToolCall & { [REPAIRED_ARGUMENTS]?: string };

/**
 * Pi parses a call's arguments after escaping raw control characters and
 * stray backslashes inside strings, where the AI SDK reports the call as
 * invalid. The text the model sent is kept on the call for the loop to judge.
 */
function markRepair(call: PiAi.ToolCall, raw: string | undefined): PiAi.ToolCall {
  if (!raw?.trim() || call.argumentsError !== undefined) return call;
  try {
    JSON.parse(raw);
  } catch {
    Object.defineProperty(call, REPAIRED_ARGUMENTS, {
      value: raw,
      enumerable: false,
      configurable: true,
    });
  }
  return call;
}
