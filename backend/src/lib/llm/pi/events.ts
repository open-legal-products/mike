// One model request: Pi's stream of events turned into the callbacks the
// tool loop reports, bounded by the same first-chunk and idle deadlines the
// web enforces in providerDeadlines.ts, and retried as the AI SDK retries.
import { randomUUID } from "node:crypto";
import { streamChunkTimeouts } from "../../runtimeConfig";
import { isDeterministicProviderQuota, isNetworkFailureChain } from "../providerErrors";
import { streamAbortedError, withSseFixups } from "../shared";
import type { ProviderWebSearchEvent } from "../types";
import {
  PiProviderError,
  piRequestError,
  recordBedrockAnswer,
  recordingFetch,
  type ExchangeRecord,
} from "./errors";
import type { LoadedPi, PiAi } from "./load";
import { tolerantSink } from "./localModels";
import { targetSecrets, type PiTarget, type StepRequest } from "./models";
import { apiOptions } from "./options";
import { handlerSink, type StepHandlers } from "./sink";
import type { StepSearch } from "./webSearch";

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
  /** A fresh reader of the provider's own search, for each attempt; see webSearch.ts. */
  search?: () => StepSearch;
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
  "incomplete.content_filter",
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

/** Steps FilterSignals found filtered, where Pi's own stop reason does not say so. */
const filteredSteps = new WeakSet<PiAi.AssistantMessage>();

export function isContentFilterStop(message: PiAi.AssistantMessage): boolean {
  return filteredSteps.has(message) || CONTENT_FILTER_REASONS.has(message.rawStopReason ?? "");
}

/**
 * Content filters Pi does not report as one, read off the provider's events
 * as the AI SDK reads them: an OpenAI Responses refusal, which Pi streams as
 * an ordinary answer, and a Gemini prompt block, which Pi reports as a
 * failure where the AI SDK ends the step with no answer.
 */
class FilterSignals {
  private refused = false;
  private blockReason: string | undefined;

  constructor(private readonly api: PiTarget["api"]) {}

  observe(event: unknown): void {
    if (!event || typeof event !== "object") return;
    const raw = event as {
      type?: unknown;
      item?: { type?: unknown; content?: unknown };
      promptFeedback?: { blockReason?: unknown };
    };
    if (this.api === "openai-responses" || this.api === "azure-openai-responses") {
      if (raw.type === "response.refusal.delta" || raw.type === "response.refusal.done") {
        this.refused = true;
      }
      // A refusal handed over whole when its message ends, never streamed.
      if (
        raw.type === "response.output_item.done" &&
        raw.item?.type === "message" &&
        Array.isArray(raw.item.content) &&
        raw.item.content.some((part: { type?: unknown } | null) => part?.type === "refusal")
      ) {
        this.refused = true;
      }
    }
    if (this.api === "google-generative-ai" || this.api === "google-vertex") {
      const reason = raw.promptFeedback?.blockReason;
      if (
        this.blockReason === undefined &&
        typeof reason === "string" &&
        reason &&
        reason !== "BLOCK_REASON_UNSPECIFIED" &&
        reason !== "BLOCKED_REASON_UNSPECIFIED"
      ) {
        this.blockReason = reason;
      }
    }
  }

  /** Whether the step ended in a filter Pi reported as something else. */
  filtered(message: PiAi.AssistantMessage): boolean {
    // A refusal next to a tool call leaves the call to run, as on the web.
    return this.blockReason !== undefined || (this.refused && message.stopReason === "stop");
  }

  /** The step as the AI SDK ends it: normally, with what was written. */
  asFiltered(message: PiAi.AssistantMessage): PiAi.AssistantMessage {
    message.stopReason = "stop";
    delete message.errorMessage;
    if (this.blockReason !== undefined) message.rawStopReason = this.blockReason;
    filteredSteps.add(message);
    return message;
  }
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

/**
 * A failure the AI SDK retries: a transient HTTP status, or a network
 * failure before any answer. Mike's own refusals on the way out (the custom
 * endpoint's egress guard, a Vertex token that cannot be minted) fail the
 * same way every time.
 */
function isRetryable(error: Error, exchange: ExchangeRecord): boolean {
  if (isDeterministicProviderQuota(error)) return false;
  if (error instanceof PiProviderError) return error.isRetryable;
  return exchange.status === undefined && isNetworkFailureChain(exchange.fetchError);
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
  const filters = new FilterSignals(target.api);
  const announced = new Set<number>();
  const rawArguments = new Map<number, string>();
  const streamed = new StreamedBlocks();
  let emitted = false;
  let settled = false;
  const search = step.search?.();
  // Search events go out in their place among the blocks Pi streams.
  const reportSearch = (events: readonly ProviderWebSearchEvent[]) => {
    for (const event of events) {
      emitted = true;
      step.handlers.onWebSearch?.(event);
    }
  };
  const finished = (message: PiAi.AssistantMessage) => {
    if (search) reportSearch(search.finish(message));
    return message;
  };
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
      // Cache breakpoints only within a conversation, as the web marks them:
      // a one-shot call (a title, an extraction) would pay for cache writes
      // nothing reads. Pi reads PI_CACHE_RETENTION otherwise; "long" would
      // ask for 24 h OpenAI retention and 1 h Anthropic cache writes. A
      // tabular row's breakpoint is loop.ts's own.
      cacheRetention: step.sessionId ? "short" : "none",
      ...(step.sessionId && target.sendSessionId ? { sessionId: step.sessionId } : {}),
      onPayload: (payload: unknown) => {
        let body = payload as Record<string, unknown>;
        if (patchPayload) body = patchPayload(body);
        if (target.patchPayload) body = target.patchPayload(body, { sessionId: step.sessionId, request: step.request });
        if (step.patchPayload) body = step.patchPayload(body);
        return body;
      },
      onProviderStreamEvent: (event: unknown) => {
        filters.observe(event);
        // A provider-run search is the model's activity, as a provider-run
        // tool call is on the web: it holds off the chunk deadline.
        if (search?.observe(event)) {
          deadlines.rearm();
          sink.activity();
        }
        step.onRawEvent?.(event);
      },
    } as never);
    for await (const event of stream) {
      if (search && "contentIndex" in event) reportSearch(search.take(event.contentIndex));
      switch (event.type) {
        case "text_start":
          sink.reasoningEnd();
          break;
        case "text_delta":
          deadlines.rearm();
          emitted = true;
          sink.activity();
          streamed.append(event.contentIndex, event.delta);
          sink.text(event.delta);
          break;
        case "text_end": {
          const rest = streamed.unsent(event.contentIndex, event.content);
          if (rest) {
            emitted = true;
            sink.text(rest);
          }
          break;
        }
        case "thinking_start":
          sink.reasoningStart();
          break;
        case "thinking_delta":
          deadlines.rearm();
          emitted = true;
          sink.activity();
          streamed.append(event.contentIndex, event.delta);
          sink.reasoningDelta(event.delta);
          break;
        case "thinking_end": {
          const rest = streamed.unsent(event.contentIndex, event.content);
          const block = event.partial.content[event.contentIndex];
          if (rest && block?.type === "thinking" && !block.redacted) {
            emitted = true;
            sink.reasoningDelta(rest);
          }
          sink.reasoningEnd();
          break;
        }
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
        (isContentFilterStop(message) || filters.filtered(message)) &&
        exchange.fetchError === undefined &&
        (exchange.status ?? 200) < 400
      ) {
        return finished(filters.asFiltered(sink.finish(message)));
      }
      if (target.api === "bedrock-converse-stream") recordBedrockAnswer(message, exchange);
      const error = piRequestError(message, exchange, targetSecrets(target));
      throw new StepFailure(error, !emitted && isRetryable(error, exchange));
    }
    const ended = sink.finish(message);
    return finished(filters.filtered(ended) ? filters.asFiltered(ended) : ended);
  } finally {
    if (!settled) deadlines.cancel();
    deadlines.dispose();
  }
}

/**
 * The text each block has streamed so far. OpenAI Responses can hand over a
 * block's final text at output_item.done without having streamed all of it
 * (or any) as deltas; Pi then replaces the block's text, so the rest is sent
 * at the block's end or it would be in the conversation but never shown.
 */
class StreamedBlocks {
  private readonly sent = new Map<number, string>();

  append(index: number, delta: string): void {
    this.sent.set(index, (this.sent.get(index) ?? "") + delta);
  }

  /** What the block's final text adds to what has streamed, if it extends it. */
  unsent(index: number, content: string): string {
    const prefix = this.sent.get(index) ?? "";
    this.sent.delete(index);
    return content.length > prefix.length && content.startsWith(prefix)
      ? content.slice(prefix.length)
      : "";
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
