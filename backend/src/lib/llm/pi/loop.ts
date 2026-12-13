// The tool loop, one Pi request per step: the semantics streamAiSdk gets from
// streamText's step loop, written out.
import { createRawLlmStreamRecorder, logRawLlmStream } from "../rawStreamLog";
import { toProviderStreamError } from "../providerErrors";
import {
  DEFAULT_MAX_ITERATIONS,
  FOLLOW_UP_FINISH_REASON,
  INTERRUPTED_FINISH_REASON,
  followUpAllowed,
  guardAbortShaped,
  isCourtlistenerCitationTool,
  logFollowUpFailure,
  maxOutputTokensFor,
  missingToolResultError,
  normalizeToolInput,
  rethrowable,
  stopNotice,
  streamAbortedError,
  withCourtlistenerCitationReminder,
} from "../shared";
import { loadToolInputChecker, type ToolInputCheck } from "../toolInputValidation";
import type {
  NormalizedToolCall,
  StreamChatParams,
  StreamChatResult,
  StreamFollowUp,
  TokenUsage,
} from "../types";
import { isContentFilterStop, REPAIRED_ARGUMENTS, runStep, type MaybeRepairedCall } from "./events";
import type { LoadedPi, PiAi } from "./load";
import {
  messageToolCalls,
  toolResultMessage,
  toPiMessages,
  toPiTools,
  userMessage,
} from "./messages";
import type { PiTarget } from "./models";
import type { StepHandlers } from "./sink";
import { TurnSearch } from "./webSearch";
import { providerDataRetentionAllowed } from "../../runtimeConfig";

/** Pi's usage as Mike reports it: input counts the cached prompt too. */
export function tokenUsage(usage: PiAi.Usage): TokenUsage | null {
  if (!usage.input && !usage.output && !usage.cacheRead && !usage.cacheWrite) return null;
  return {
    inputTokens: usage.input + usage.cacheRead + usage.cacheWrite,
    outputTokens: usage.output,
    cacheReadTokens: usage.cacheRead,
    cacheWriteTokens: usage.cacheWrite,
  };
}

function finishReason(message: PiAi.AssistantMessage): string {
  if (isContentFilterStop(message)) return "content-filter";
  if (message.stopReason === "toolUse") return "tool-calls";
  if (message.stopReason === "length") return "length";
  return "stop";
}

/**
 * The id a call is reported and answered under. OpenAI Responses ids are
 * "call_id|item_id"; callers see the call_id, as the AI SDK reports it,
 * unless two calls of a step share one.
 */
class CallIds {
  private readonly exposedByPi = new Map<string, string>();
  private readonly taken = new Set<string>();

  expose(piId: string): string {
    const known = this.exposedByPi.get(piId);
    if (known) return known;
    const separator = piId.indexOf("|");
    const short = separator > 0 ? piId.slice(0, separator) : piId;
    const exposed = this.taken.has(short) ? piId : short;
    this.taken.add(exposed);
    this.exposedByPi.set(piId, exposed);
    return exposed;
  }
}

type ClassifiedCall = {
  piCall: PiAi.ToolCall;
  call: NormalizedToolCall;
  /** What the model is told instead of running an invalid call. */
  refusal?: string;
};

/**
 * Sorts each call into one that runs and one the model is told about, with
 * the AI SDK's wording: an unknown tool, arguments that are not JSON, or
 * (TOOL_INPUT_VALIDATION=enforce) arguments that do not match the schema.
 */
function callClassifier(
  tools: readonly { function: { name: string; parameters: unknown } }[],
  checker: ((name: string, parameters: unknown) => ToolInputCheck | undefined) | undefined,
  strictChecker: ((name: string, parameters: unknown) => ToolInputCheck | undefined) | undefined,
  ids: () => CallIds,
) {
  const names = tools.map((tool) => tool.function.name);
  const checks = new Map(
    tools.map((tool) => [
      tool.function.name,
      checker?.(tool.function.name, tool.function.parameters),
    ]),
  );
  const strictChecks = new Map(
    tools.map((tool) => [
      tool.function.name,
      strictChecker?.(tool.function.name, tool.function.parameters),
    ]),
  );
  return (piCall: PiAi.ToolCall): ClassifiedCall => {
    const base = { id: ids().expose(piCall.id), name: piCall.name };
    if (!names.includes(piCall.name)) {
      return {
        piCall,
        call: { ...base, input: normalizeToolInput(piCall.arguments), invalid: true },
        refusal: `Model tried to call unavailable tool '${piCall.name}'. ${
          names.length ? `Available tools: ${names.join(", ")}.` : "No tools are available."
        }`,
      };
    }
    if (piCall.argumentsError !== undefined) {
      return {
        piCall,
        call: { ...base, input: {}, invalid: true },
        refusal: `Invalid input for tool ${piCall.name}: ${piCall.argumentsError}`,
      };
    }
    // Pi repaired arguments that were not JSON (raw control characters or
    // stray backslashes in a string). The repair runs only when the result
    // then matches the tool's schema; otherwise the model is told, as the
    // AI SDK tells it about any arguments that are not JSON.
    const repaired = (piCall as MaybeRepairedCall)[REPAIRED_ARGUMENTS];
    if (repaired !== undefined) {
      const strict = strictChecks.get(piCall.name)?.(piCall.arguments);
      if (!strict?.success) {
        return {
          piCall,
          call: { ...base, input: {}, invalid: true },
          refusal: `Invalid input for tool ${piCall.name}: JSON parsing failed: Text: ${repaired}.`,
        };
      }
    }
    const check = checks.get(piCall.name)?.(piCall.arguments);
    if (check && !check.success) {
      return {
        piCall,
        call: { ...base, input: normalizeToolInput(piCall.arguments), invalid: true },
        refusal: `Invalid input for tool ${piCall.name}: ${check.error.message}`,
      };
    }
    return {
      piCall,
      call: { ...base, input: normalizeToolInput(check ? check.value : piCall.arguments) },
    };
  };
}

/** The AI SDK's ToolChoiceViolationError message, which callers see as the turn's failure. */
const TOOL_CHOICE_VIOLATION = "Model response contained a tool call even though tool choice was none.";

class RunToolsFailure {
  constructor(readonly error: unknown) {}
}

/**
 * Runs a step's valid calls as one batch and answers every call, in call
 * order. Returns null when calls are left unanswered because nothing runs
 * them (no runTools): the turn ends there, as streamText's does.
 */
async function answerCalls(
  classified: readonly ClassifiedCall[],
  runTools: StreamChatParams["runTools"],
  signal: AbortSignal | undefined,
): Promise<PiAi.ToolResultMessage[] | null> {
  const valid = classified.filter((entry) => !entry.call.invalid);
  const outputs = new Map<string, string>();
  if (valid.length) {
    if (!runTools) return null;
    // A stop pressed while the step ended still stops its tools from
    // starting (the web's step loop starts them regardless).
    if (signal?.aborted) throw streamAbortedError();
    let results;
    // A stop ends the turn at once, as streamText's does: the batch is left
    // to finish on its own (streaming.ts records what it ran).
    const batch = runTools(valid.map((entry) => entry.call)).catch((error: unknown) => {
      throw new RunToolsFailure(error);
    });
    results = await untilAborted(batch, signal);
    const byId = new Map(results.map((result) => [result.tool_use_id, result.content]));
    for (const entry of valid) {
      const content = byId.get(entry.call.id);
      if (content === undefined) throw new RunToolsFailure(missingToolResultError(entry.call));
      outputs.set(entry.piCall.id, content);
    }
  }
  return classified.map((entry) =>
    entry.refusal !== undefined
      ? toolResultMessage(entry.piCall, entry.refusal, true)
      : toolResultMessage(entry.piCall, outputs.get(entry.piCall.id)!, false),
  );
}

function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    // A batch that fails as the stop arrives (a tool that stops the turn
    // itself, then throws) reports its own failure, as streamText's does:
    // the stop waits for the batch's settled rejection to land first.
    const onAbort = () => {
      work.catch(() => {});
      setTimeout(() => reject(streamAbortedError()), 0);
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export async function runPiTurn(
  pi: LoadedPi,
  target: PiTarget,
  params: StreamChatParams,
): Promise<StreamChatResult> {
  const callbacks = params.callbacks;
  const signal = params.abortSignal ?? undefined;
  const maxIterations = params.maxIterations ?? DEFAULT_MAX_ITERATIONS;
  const toolSchemas = params.tools ?? [];
  const [checker, strictChecker] = toolSchemas.length
    ? await Promise.all([loadToolInputChecker(), loadToolInputChecker("enforce")])
    : [undefined, undefined];
  let ids = new CallIds();
  const classify = callClassifier(toolSchemas, checker, strictChecker, () => ids);
  const tools = toPiTools(toolSchemas);
  const source = sourceSplit(params, target);
  const messages: PiAi.Message[] = source?.messages ?? toPiMessages(params.messages, target);
  const reasoning = params.reasoning ?? "none";
  const maxTokens = maxOutputTokensFor(target.provider, target.defaultMaxTokens?.(reasoning));
  const context = {
    label: target.label,
    modelId: target.modelId,
    keySource: target.keySource,
    provider: target.provider,
  };
  const recorder = createRawLlmStreamRecorder({
    provider: target.provider,
    model: target.modelId,
  });
  const rawEvents = (iteration: number) => (payload: unknown) => {
    logRawLlmStream({
      provider: target.provider,
      model: target.modelId,
      iteration,
      label: "pi_raw",
      payload,
    });
    recorder?.record({ iteration, label: "pi_raw", payload });
  };
  const forwardUsage = (usage: PiAi.Usage, finish: string) => {
    const tokens = tokenUsage(usage);
    if (tokens) callbacks?.onUsage?.(tokens, finish);
  };
  const search =
    params.providerWebSearch && target.webSearch
      ? new TurnSearch({
          kind: target.webSearch,
          maxSearches: params.providerWebSearch.maxSearches,
          // OpenAI keeps responses where retention is allowed (no store:false).
          stored: target.webSearch === "openai" && providerDataRetentionAllowed(),
          allowedDomains: params.providerWebSearch.allowedDomains,
        })
      : null;
  const step = (
    iteration: number,
    system: string,
    toolsForbidden: boolean,
    stepMessages: PiAi.Message[],
    handlers: StepHandlers,
    /** The follow-up step defines the search tool only once the turn has searched. */
    followUp = false,
  ) => {
    const defineSearch = !!search && (!followUp || search.searched);
    const patchPayload =
      source || search
        ? (payload: Record<string, unknown>) => {
            const body = source ? source.patchPayload(payload) : payload;
            return search ? search.patch(body, defineSearch) : body;
          }
        : undefined;
    return runStep(pi, target, {
      context: {
        systemPrompt: system,
        messages: stepMessages,
        ...(tools.length ? { tools } : {}),
      },
      request: { reasoning, maxTokens, toolsForbidden },
      sessionId: params.conversationId ?? undefined,
      signal,
      ...(patchPayload ? { patchPayload } : {}),
      // The follow-up's search is not reported, as on the web.
      ...(search && !followUp ? { search: () => search.step() } : {}),
      handlers,
      onRawEvent: rawEvents(iteration),
    });
  };

  let fullText = "";
  let iteration = 0;
  let lastFinishReason: string | undefined;
  let lastRawFinishReason: string | undefined;
  let courtlistenerUsed = false;

  try {
    while (iteration < maxIterations) {
      iteration += 1;
      ids = new CallIds();
      const reported = new Map<string, ClassifiedCall>();
      // Withdrawing the tools instead would break providers that reject a
      // history of calls to a tool the request no longer defines.
      const toolsForbidden = !!params.finishWithoutToolsOnLastStep && iteration === maxIterations;
      const message = await step(
        iteration - 1,
        target.courtlistenerCitationReminder && courtlistenerUsed
          ? withCourtlistenerCitationReminder(params.systemPrompt)
          : params.systemPrompt,
        toolsForbidden,
        messages,
        {
          onActivity: callbacks?.onActivity,
          onText: (delta) => {
            fullText += delta;
            callbacks?.onContentDelta?.(delta);
          },
          onReasoningDelta: callbacks?.onReasoningDelta,
          onReasoningEnd: callbacks?.onReasoningBlockEnd,
          onWebSearch: callbacks?.onWebSearch,
          // A call on a step that forbids them is never announced; see below.
          ...(toolsForbidden
            ? {}
            : {
                onToolInputStart: (call: { id: string; name: string }) =>
                  callbacks?.onToolInputStart?.({ id: ids.expose(call.id), name: call.name }),
                onToolCall: (piCall: PiAi.ToolCall) => {
                  const entry = classify(piCall);
                  reported.set(piCall.id, entry);
                  callbacks?.onToolCallStart?.(entry.call);
                },
              }),
        },
      );
      const calls = messageToolCalls(message);
      // streamText fails the step with its ToolChoiceViolationError, and
      // runs none of the calls.
      if (toolsForbidden && calls.length) {
        forwardUsage(message.usage, INTERRUPTED_FINISH_REASON);
        throw new Error(TOOL_CHOICE_VIOLATION);
      }
      messages.push(message);
      lastFinishReason = finishReason(message);
      lastRawFinishReason = message.rawStopReason;

      if (!calls.length) {
        forwardUsage(message.usage, lastFinishReason);
        break;
      }
      if (calls.some((call) => isCourtlistenerCitationTool(call.name))) courtlistenerUsed = true;
      let answered;
      try {
        answered = await answerCalls(
          calls.map((call) => reported.get(call.id) ?? classify(call)),
          params.runTools,
          signal,
        );
      } catch (error) {
        // A batch that failed, paused for the user or was stopped ends the
        // turn, but the step's tokens were spent: reported once, as a step
        // with none to follow.
        forwardUsage(message.usage, INTERRUPTED_FINISH_REASON);
        throw error;
      }
      // After the step's tools, as streamText reports a step's usage.
      forwardUsage(message.usage, lastFinishReason);
      if (!answered) break;
      messages.push(...answered);
      if (signal?.aborted) throw streamAbortedError();
    }

    // A run halted by the step limit, or cut off at the output ceiling,
    // otherwise ends exactly like a finished one. Name it instead.
    const notice = stopNotice(iteration, maxIterations, lastFinishReason, lastRawFinishReason);
    if (notice) {
      fullText += notice;
      if (callbacks?.onStopNotice) callbacks.onStopNotice(notice);
      else callbacks?.onContentDelta?.(notice);
    }

    const followUp = followUpAllowed({
      notice,
      lastFinishReason,
      finishWithoutToolsOnLastStep: params.finishWithoutToolsOnLastStep,
      iterations: iteration,
      maxIterations,
    })
      ? params.followUp?.(fullText)
      : null;
    if (followUp && toolSchemas.some((tool) => tool.function.name === followUp.tool)) {
      try {
        await runFollowUp(followUp, iteration);
      } catch (error) {
        // A stop the user asked for still ends the turn. Any other failure
        // leaves the finished answer as it is.
        if (signal?.aborted) throw error;
        logFollowUpFailure(target.provider, error);
      }
    }
    await recorder?.flush("completed");
    return { fullText };
  } catch (error) {
    // Only model-provider failures are eligible for API-key/quota guidance.
    // Tool failures (including pauses) retain their original identity.
    const fatal =
      error instanceof RunToolsFailure
        ? guardAbortShaped(rethrowable(error.error, target.label), signal)
        : guardAbortShaped(toProviderStreamError(error, context), signal);
    await recorder?.flush("error", fatal);
    throw fatal;
  }

  /**
   * One more step after the finished answer: its instruction continues the
   * conversation and only its tool runs, once. Its text and reasoning come
   * after the answer and are not part of it, and its results are not sent
   * back for another step.
   */
  async function runFollowUp(followUp: StreamFollowUp, iteration: number) {
    ids = new CallIds();
    const own: ClassifiedCall[] = [];
    const message = await step(
      iteration,
      params.systemPrompt,
      false,
      [...messages, userMessage(followUp.instruction)],
      {
        onActivity: callbacks?.onActivity,
        onToolInputStart: (call) => {
          if (call.name === followUp.tool) {
            callbacks?.onToolInputStart?.({ id: ids.expose(call.id), name: call.name });
          }
        },
        onToolCall: (piCall) => {
          if (piCall.name !== followUp.tool) return;
          const entry = classify(piCall);
          own.push(entry);
          callbacks?.onToolCallStart?.(entry.call);
        },
      },
      true,
    );
    try {
      await answerCalls(own, params.runTools, signal);
    } catch (error) {
      throw error instanceof RunToolsFailure ? error.error : error;
    } finally {
      // The step's model call was made, whatever became of its tool.
      forwardUsage(message.usage, FOLLOW_UP_FINISH_REASON);
    }
    if (signal?.aborted) throw streamAbortedError();
  }
}

/**
 * A single source message (a tabular row: the document, then the row's
 * instructions) split at sourcePrefixLength, with the provider's cache
 * breakpoint on the document alone, so each row reads the document from the
 * cache, as withPrefixCacheHints does for the web.
 */
function sourceSplit(
  params: StreamChatParams,
  target: PiTarget,
): { messages: PiAi.Message[]; patchPayload: (payload: Record<string, unknown>) => Record<string, unknown> } | null {
  const end = params.sourcePrefixLength;
  const [source] = params.messages;
  if (
    !target.sourceCachePoint ||
    !end ||
    !Number.isSafeInteger(end) ||
    params.messages.length !== 1 ||
    source.role !== "user" ||
    end <= 0 ||
    end >= source.content.length
  ) {
    return null;
  }
  const prefix = source.content.slice(0, end);
  const messages: PiAi.Message[] = [
    {
      role: "user",
      content: [
        { type: "text", text: prefix },
        { type: "text", text: source.content.slice(end) },
      ],
      timestamp: Date.now(),
    },
  ];
  return {
    messages,
    patchPayload:
      target.sourceCachePoint === "bedrock" ? bedrockSourceCachePoint : anthropicSourceCachePoint,
  };
}

type Block = Record<string, unknown>;

function anthropicSourceCachePoint(payload: Record<string, unknown>): Record<string, unknown> {
  const messages = payload.messages as Array<{ role: string; content: unknown }> | undefined;
  const first = messages?.[0];
  if (!first || first.role !== "user" || !Array.isArray(first.content)) return payload;
  const content = (first.content as Block[]).map((block, index) => {
    const { cache_control: _cache, ...rest } = block;
    return index === 0 ? { ...rest, cache_control: { type: "ephemeral" } } : rest;
  });
  return { ...payload, messages: [{ ...first, content }, ...messages!.slice(1)] };
}

function bedrockSourceCachePoint(payload: Record<string, unknown>): Record<string, unknown> {
  const messages = payload.messages as Array<{ role: string; content: unknown }> | undefined;
  const first = messages?.[0];
  if (!first || first.role !== "user" || !Array.isArray(first.content)) return payload;
  const blocks = (first.content as Block[]).filter((block) => !("cachePoint" in block));
  const content = [blocks[0], { cachePoint: { type: "default" } }, ...blocks.slice(1)];
  return { ...payload, messages: [{ ...first, content }, ...messages!.slice(1)] };
}
