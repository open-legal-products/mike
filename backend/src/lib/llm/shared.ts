// Behaviour both model layers (aiSdk.ts for the web, pi/ for the desktop app)
// must share exactly. Nothing here may import a model SDK.
import { logEvent } from "../log";
import { safeError } from "../safeError";
import { normalizeReasoningLevelForModel } from "./models";
import { streamErrorMessage } from "./providerErrors";
import type { NormalizedToolCall, Provider, ReasoningLevel } from "./types";

/**
 * Per-step output limit, or undefined to leave it to the provider.
 *
 * Unset by default: each provider applies its own model-aware ceiling
 * (`@ai-sdk/anthropic` fills in the model's maximum for the required
 * `max_tokens`), which a single shared number cannot track. Operators who want
 * a backstop set `LLM_MAX_OUTPUT_TOKENS`; an unusable value is ignored rather
 * than sent upstream.
 *
 * OpenCode Go keeps the previous 16,384: its Messages models (MiniMax, Qwen)
 * go through the Anthropic adapter, which does not recognise them and would
 * otherwise fall back to 4,096.
 *
 * `adapterDefault` is an adapter's own model-aware ceiling for SDKs that do
 * not fill one in (Bedrock sends no maxTokens unless given one, so Bedrock's
 * small server default would apply); see AiSdkAdapterConfig.
 */
export function maxOutputTokensFor(
  provider: Provider,
  adapterDefault?: number,
): number | undefined {
  const value = Number(process.env.LLM_MAX_OUTPUT_TOKENS);
  if (Number.isSafeInteger(value) && value > 0) return value;
  return provider === "opencode-go" ? 16_384 : adapterDefault;
}

/**
 * Tool-call rounds allowed per turn before `stopWhen` halts the run.
 *
 * 16, matching what the Word pane already passes. Document-heavy turns spend
 * several rounds just reading before any real work starts, and when this cap
 * fires the run simply ends — no error, no partial answer — so a value that is
 * merely "usually enough" fails invisibly. Callers may still override it.
 */
export const DEFAULT_MAX_ITERATIONS = 16;

/**
 * User-facing explanation for a turn that ended without finishing, or "" when
 * it ended normally.
 *
 * Exported for tests: the conditions are easy to get subtly wrong, and wrong
 * here means either a spurious warning under every good answer or silence
 * under every bad one.
 */
export function stopNotice(
  iterations: number,
  maxIterations: number,
  finishReason: string | undefined,
  rawFinishReason?: string,
): string {
  // Anthropic pauses a turn whose server-side tools (web search) ran long and
  // reports it as an ordinary "stop".
  if (rawFinishReason === "pause_turn") {
    return "\n\n_Stopped early: the web search for this response ran long. Ask a narrower question to get an answer._";
  }
  if (finishReason === "length") {
    return "\n\n_Stopped early: this response reached the model's output limit. Asking for one part at a time will get the rest._";
  }
  // Reaching the last round while still asking for tools means the model was
  // mid-work when stopWhen cut it off. Reaching it on "stop" means it had
  // finished and the round count is a coincidence, so say nothing.
  if (iterations >= maxIterations && finishReason !== "stop") {
    return `\n\n_Stopped after ${maxIterations} tool-call rounds without finishing. This is a step limit, not a length limit — narrowing the request, or pointing at fewer documents, usually resolves it._`;
  }
  return "";
}

/**
 * The finish reason onUsage reports for the follow-up step: its tool call
 * records what the finished answer left out and is not a step of the
 * answer's tool loop, so a step budget must not treat it as one.
 */
export const FOLLOW_UP_FINISH_REASON = "follow-up";

/**
 * The finish reason onUsage reports for a step the model finished but whose
 * turn ended before the step did: its tools failed, paused for the user or
 * were stopped. The provider bills those tokens all the same, so they are
 * still reported, once; no step follows, so a step budget must not read it
 * as a step about to run more tools.
 */
export const INTERRUPTED_FINISH_REASON = "interrupted";

/**
 * Only an answer the model finished on its own is checked for a follow-up:
 * one cut off or halted is already explained by its notice. A run whose last
 * step had to be tool-free has no step left for one.
 */
export function followUpAllowed(run: {
  notice: string;
  lastFinishReason: string | undefined;
  finishWithoutToolsOnLastStep?: boolean;
  iterations: number;
  maxIterations: number;
}): boolean {
  return (
    !run.notice &&
    run.lastFinishReason === "stop" &&
    !(run.finishWithoutToolsOnLastStep && run.iterations >= run.maxIterations)
  );
}

/** A failed follow-up step leaves the finished answer as it is. */
export function logFollowUpFailure(provider: Provider, error: unknown): void {
  logEvent("warn", "llm/follow-up", "follow-up step failed; answer kept", {
    provider,
    category: safeError(error).category,
  });
}

const COURTLISTENER_CITATION_REMINDER_TOOL_NAMES = new Set([
  "courtlistener_find_in_case",
  "courtlistener_read_case",
]);

const COURTLISTENER_CITATION_REMINDER = `COURTLISTENER CITATION REMINDER:
If your final answer relies on any CourtListener case, every such case reference must have BOTH a clickable markdown case link and an inline [N] marker.
Include the clickable case link only the first time you cite that case; later references to the same case should reuse the existing inline [N] marker without repeating the link unless clarity requires it.
Assign new refs in first-use order as much as possible: [1], then [2], then [3]. Reuse an existing ref when citing the same case/passage again, even if that means a later sentence cites [3] and then [1] again.
Before writing the answer, record one case entry per [N] marker with cite_sources:
{"ref": N, "cluster_id": 123, "opinion_id": 456, "quote": "exact verbatim opinion text"}. One entry holds one quote; give each further passage its own ref and marker.
Do not use doc_id, page, case_name, or citation fields for CourtListener case entries.`;

export function isCourtlistenerCitationTool(toolName: string): boolean {
  return COURTLISTENER_CITATION_REMINDER_TOOL_NAMES.has(toolName);
}

/** The system prompt for a step after a CourtListener case tool has run. */
export function withCourtlistenerCitationReminder(systemPrompt: string): string {
  return `${systemPrompt}\n\n${COURTLISTENER_CITATION_REMINDER}`;
}

/**
 * Extra output allowance for one-shot completions on models that always
 * reason (Opus 5.5, Fable 5.1, GPT-6 Astra/Sol 6.1 — directly, or through
 * Bedrock, Vertex, Foundry, Azure or a router). 4,096 matches what
 * @ai-sdk/amazon-bedrock adds on top of a thinking budget for the answer.
 */
export const COMPLETION_REASONING_HEADROOM_TOKENS = 4_096;

/** A one-shot completion's reasoning level: as little as the model allows. */
export function completionReasoningLevel(
  modelId: string,
  supportsReasoning: boolean | undefined,
): ReasoningLevel | undefined {
  return supportsReasoning === false
    ? undefined
    : normalizeReasoningLevelForModel(modelId, "none");
}

/**
 * A one-shot completion's output limit. Some models cannot turn thinking off
 * ("none" is normalized to the lowest level they accept), and thinking is
 * output too. Without headroom a short call — a 64-token title — can spend its
 * whole allowance thinking and return no text. The cap is only a ceiling, so
 * the headroom costs nothing unless the model actually uses it.
 */
export function completionMaxOutputTokens(
  requested: number | undefined,
  reasoning: ReasoningLevel | undefined,
): number {
  const tokens = requested ?? 512;
  return reasoning && reasoning !== "none"
    ? tokens + COMPLETION_REASONING_HEADROOM_TOKENS
    : tokens;
}

export function normalizeToolInput(input: unknown): Record<string, unknown> {
  return input && typeof input === "object" && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : {};
}

/** runTools answered a batch without a result for one of its calls. */
export function missingToolResultError(call: NormalizedToolCall): Error {
  return new Error(
    `Tool ${call.name} returned no result for call ${call.id}.`,
  );
}

/**
 * The ORIGINAL Error instance of a failure. Re-wrapping it discards error
 * identity, including control-flow and user-facing error types thrown inside
 * runTools.
 */
export function rethrowable(error: unknown, label: string): Error {
  return error instanceof Error ? error : new Error(streamErrorMessage(error, label));
}

/**
 * An exception that merely LOOKS like an abort (name "AbortError" or
 * isAbortError's exact message) must not take streaming.ts's silent
 * user-cancel path unless the caller's signal really is aborted.
 */
export function guardAbortShaped(e: Error, signal: AbortSignal | undefined): Error {
  return signal?.aborted ||
    (e.name !== "AbortError" && e.message !== "Stream aborted.")
    ? e
    : new Error(
        e.message === "Stream aborted."
          ? "Stream aborted. (no abort was requested; treated as an error)"
          : e.message,
        { cause: e },
      );
}

/** The error a stopped turn ends with: streaming.ts reads it as a user cancel. */
export function streamAbortedError(reason?: string): Error {
  const error = new Error(reason || "Stream aborted.");
  error.name = "AbortError";
  return error;
}

/**
 * Two fix-ups for a provider's SSE response, shared by both model layers:
 *
 * - A proxy that closes the stream right after the last event, without its
 *   blank line, leaves that event unparsed; a blank line is appended.
 * - A Chat Completions stream that just closes while a tool call's arguments
 *   are partial or malformed (no [DONE], no finish_reason "tool_calls")
 *   errors instead of ending, so a truncated call never runs.
 */
export function withSseFixups(response: Response): Response {
  if (
    !response.body ||
    !response.headers.get("content-type")?.includes("text/event-stream")
  ) {
    return response;
  }

  const decoder = new TextDecoder();
  let buffer = "";
  const partials = new Map<number, { name: string; arguments: string }>();

  const validateToolCalls = (endedCleanly: boolean) => {
    for (const partial of partials.values()) {
      if (!partial.arguments) {
        if (!endedCleanly) {
          throw new Error(
            `LLM stream ended before any arguments arrived for tool "${partial.name}".`,
          );
        }
        continue;
      }
      try {
        JSON.parse(partial.arguments);
      } catch {
        // A clean terminal event proves that the transport delivered the
        // complete provider response. Preserve malformed arguments exactly as
        // sent so AI SDK can emit its recoverable dynamic tool-error instead
        // of preempting its tool-validation path. A stream that just closes is
        // still unsafe: its partial arguments must fail before any tool could
        // run.
        if (!endedCleanly) {
          throw new Error(
            `LLM stream ended with malformed JSON arguments for tool "${partial.name}".`,
          );
        }
      }
      if (!endedCleanly) {
        throw new Error(
          `LLM stream ended before a clean terminal event for tool "${partial.name}".`,
        );
      }
    }
    partials.clear();
  };

  const inspectLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (data === "[DONE]") {
      validateToolCalls(true);
      return;
    }
    if (!data) return;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(data) as Record<string, unknown>;
    } catch {
      return;
    }
    const choice = (
      event.choices as
        | Array<{
            delta?: { tool_calls?: Array<Record<string, unknown>> };
            finish_reason?: unknown;
          }>
        | undefined
    )?.[0];
    for (const toolCall of choice?.delta?.tool_calls ?? []) {
      const index = typeof toolCall.index === "number" ? toolCall.index : 0;
      const current = partials.get(index) ?? { name: "tool", arguments: "" };
      const fn = toolCall.function as Record<string, unknown> | undefined;
      if (typeof fn?.name === "string") current.name = fn.name;
      if (typeof fn?.arguments === "string") {
        current.arguments += fn.arguments;
      }
      partials.set(index, current);
    }
    if (choice?.finish_reason === "tool_calls") validateToolCalls(true);
  };

  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        buffer += decoder.decode(chunk, { stream: true });
        let newline: number;
        while ((newline = buffer.indexOf("\n")) !== -1) {
          inspectLine(buffer.slice(0, newline));
          buffer = buffer.slice(newline + 1);
        }
        controller.enqueue(chunk);
      },
      flush(controller) {
        buffer += decoder.decode();
        if (buffer.trim()) inspectLine(buffer);
        if (partials.size) validateToolCalls(false);
        controller.enqueue(new Uint8Array([10, 10]));
      },
    }),
  );
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
