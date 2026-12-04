// The tool loop, one Pi request per step: the semantics streamAiSdk gets from
// streamText's step loop, written out.
import { createRawLlmStreamRecorder, logRawLlmStream } from "../rawStreamLog";
import { toProviderStreamError } from "../providerErrors";
import {
  DEFAULT_MAX_ITERATIONS,
  FOLLOW_UP_FINISH_REASON,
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
import { runStep } from "./events";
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
  ids: () => CallIds,
) {
  const names = tools.map((tool) => tool.function.name);
  const checks = new Map(
    tools.map((tool) => [
      tool.function.name,
      checker?.(tool.function.name, tool.function.parameters),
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
): Promise<PiAi.ToolResultMessage[] | null> {
  const valid = classified.filter((entry) => !entry.call.invalid);
  const outputs = new Map<string, string>();
  if (valid.length) {
    if (!runTools) return null;
    let results;
    try {
      results = await runTools(valid.map((entry) => entry.call));
    } catch (error) {
      throw new RunToolsFailure(error);
    }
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

export async function runPiTurn(
  pi: LoadedPi,
  target: PiTarget,
  params: StreamChatParams,
): Promise<StreamChatResult> {
  const callbacks = params.callbacks;
  const signal = params.abortSignal ?? undefined;
  const maxIterations = params.maxIterations ?? DEFAULT_MAX_ITERATIONS;
  const toolSchemas = params.tools ?? [];
  const checker = toolSchemas.length ? await loadToolInputChecker() : undefined;
  let ids = new CallIds();
  const classify = callClassifier(toolSchemas, checker, () => ids);
  const tools = toPiTools(toolSchemas);
  const messages: PiAi.Message[] = toPiMessages(params.messages, target);
  const reasoning = params.reasoning ?? "none";
  const maxTokens = maxOutputTokensFor(target.provider);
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
  const step = (
    iteration: number,
    system: string,
    toolsForbidden: boolean,
    stepMessages: PiAi.Message[],
    handlers: StepHandlers,
  ) =>
    runStep(pi, target, {
      context: {
        systemPrompt: system,
        messages: stepMessages,
        ...(tools.length ? { tools } : {}),
      },
      request: { reasoning, maxTokens, toolsForbidden },
      sessionId: params.conversationId ?? undefined,
      signal,
      handlers,
      onRawEvent: rawEvents(iteration),
    });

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
      const message = await step(
        iteration - 1,
        target.courtlistenerCitationReminder && courtlistenerUsed
          ? withCourtlistenerCitationReminder(params.systemPrompt)
          : params.systemPrompt,
        // Withdrawing the tools instead would break providers that reject a
        // history of calls to a tool the request no longer defines.
        !!params.finishWithoutToolsOnLastStep && iteration === maxIterations,
        messages,
        {
          onActivity: callbacks?.onActivity,
          onText: (delta) => {
            fullText += delta;
            callbacks?.onContentDelta?.(delta);
          },
          onReasoningDelta: callbacks?.onReasoningDelta,
          onReasoningEnd: callbacks?.onReasoningBlockEnd,
          onToolInputStart: (call) =>
            callbacks?.onToolInputStart?.({ id: ids.expose(call.id), name: call.name }),
          onToolCall: (piCall) => {
            const entry = classify(piCall);
            reported.set(piCall.id, entry);
            callbacks?.onToolCallStart?.(entry.call);
          },
        },
      );
      messages.push(message);
      lastFinishReason = finishReason(message);
      lastRawFinishReason = message.rawStopReason;
      forwardUsage(message.usage, lastFinishReason);

      const calls = messageToolCalls(message);
      if (!calls.length) break;
      if (calls.some((call) => isCourtlistenerCitationTool(call.name))) courtlistenerUsed = true;
      const answered = await answerCalls(
        calls.map((call) => reported.get(call.id) ?? classify(call)),
        params.runTools,
      );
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
    );
    forwardUsage(message.usage, FOLLOW_UP_FINISH_REASON);
    try {
      await answerCalls(own, params.runTools);
    } catch (error) {
      throw error instanceof RunToolsFailure ? error.error : error;
    }
    if (signal?.aborted) throw streamAbortedError();
  }
}
