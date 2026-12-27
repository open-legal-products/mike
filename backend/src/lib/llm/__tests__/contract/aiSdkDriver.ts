/**
 * The contract driver for the AI SDK layer: a MockLanguageModelV3 plays the
 * script through streamAiSdk and completeAiSdkText.
 */
import type {
  LanguageModelV3CallOptions,
  LanguageModelV3Content,
  LanguageModelV3StreamPart,
  LanguageModelV3Usage,
} from "@ai-sdk/provider" with { "resolution-mode": "import" };

import { completeAiSdkText, streamAiSdk } from "../../aiSdk";
import { config } from "../mockLanguageModel";
import {
  DEFAULT_USAGE,
  type MakeDriver,
  type RecordedMessage,
  type RecordedRequest,
  type ScriptError,
  type ScriptPart,
  type ScriptStep,
  type ScriptUsage,
} from "./driver";

const inputText = (input: Record<string, unknown> | string) =>
  typeof input === "string" ? input : JSON.stringify(input);

const toUsage = (usage: ScriptUsage): LanguageModelV3Usage => {
  const cacheRead = usage.cacheReadTokens;
  const cacheWrite = usage.cacheWriteTokens;
  return {
    inputTokens: {
      total: usage.inputTokens,
      noCache: usage.inputTokens - (cacheRead ?? 0) - (cacheWrite ?? 0),
      cacheRead,
      cacheWrite,
    },
    outputTokens: { total: usage.outputTokens, text: usage.outputTokens, reasoning: 0 },
  };
};

/** Shaped like the SDK's APICallError, which is what providerErrors.ts reads. */
const providerError = ({ message, status, body }: ScriptError) =>
  Object.assign(
    new Error(message),
    status === undefined ? {} : { statusCode: status, responseBody: body ?? "" },
  );

/** A part as a provider streams it: text and reasoning blocks, tool input then the call. */
function streamParts(parts: ScriptPart[]): LanguageModelV3StreamPart[] {
  return parts.flatMap((part, i): LanguageModelV3StreamPart[] => {
    const id = `p${i}`;
    switch (part.type) {
      case "text":
        return [
          { type: "text-start", id },
          { type: "text-delta", id, delta: part.text },
          { type: "text-end", id },
        ];
      case "reasoning":
        return [
          { type: "reasoning-start", id },
          { type: "reasoning-delta", id, delta: part.text },
          { type: "reasoning-end", id },
        ];
      case "tool-call":
        return [
          { type: "tool-input-start", id: part.id, toolName: part.name },
          { type: "tool-input-delta", id: part.id, delta: inputText(part.input) },
          { type: "tool-input-end", id: part.id },
          {
            type: "tool-call",
            toolCallId: part.id,
            toolName: part.name,
            input: inputText(part.input),
          },
        ];
    }
  });
}

function stepStream(
  step: ScriptStep,
  abortSignal: AbortSignal | undefined,
): ReadableStream<LanguageModelV3StreamPart> {
  const parts = step.kind === "respond" ? step.parts : (step.partsBefore ?? []);
  return new ReadableStream({
    start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      controller.enqueue({ type: "response-metadata", id: "resp", modelId: "mock" });
      for (const part of streamParts(parts)) controller.enqueue(part);
      switch (step.kind) {
        case "respond":
          controller.enqueue({
            type: "finish",
            finishReason: { unified: step.finish, raw: step.finish },
            usage: toUsage(step.usage ?? DEFAULT_USAGE),
          });
          controller.close();
          return;
        case "fail":
          controller.enqueue({ type: "error", error: providerError(step.error) });
          controller.close();
          return;
        case "stall":
          if (abortSignal?.aborted) controller.error(abortSignal.reason);
          abortSignal?.addEventListener("abort", () => controller.error(abortSignal.reason));
          return;
      }
    },
  });
}

function generateContent(parts: ScriptPart[]): LanguageModelV3Content[] {
  return parts.map((part): LanguageModelV3Content => {
    switch (part.type) {
      case "text":
        return { type: "text", text: part.text };
      case "reasoning":
        return { type: "reasoning", text: part.text };
      case "tool-call":
        return {
          type: "tool-call",
          toolCallId: part.id,
          toolName: part.name,
          input: inputText(part.input),
        };
    }
  });
}

const outputText = (output: { type: string; value?: unknown; reason?: string }) =>
  typeof output.value === "string" ? output.value : JSON.stringify(output.value ?? output.reason ?? "");

function recordRequest(options: LanguageModelV3CallOptions): RecordedRequest {
  let system: string | undefined;
  const messages: RecordedMessage[] = [];
  for (const message of options.prompt) {
    switch (message.role) {
      case "system":
        system = system === undefined ? message.content : `${system}\n${message.content}`;
        break;
      case "user":
        messages.push({
          role: "user",
          text: message.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
        });
        break;
      case "assistant": {
        let text = "";
        let reasoning: string | undefined;
        const toolCalls: Array<{ id: string; name: string; input: unknown }> = [];
        for (const part of message.content) {
          if (part.type === "text") text += part.text;
          else if (part.type === "reasoning") reasoning = (reasoning ?? "") + part.text;
          else if (part.type === "tool-call") {
            toolCalls.push({ id: part.toolCallId, name: part.toolName, input: part.input });
          }
        }
        messages.push({
          role: "assistant",
          text,
          ...(reasoning !== undefined ? { reasoning } : {}),
          toolCalls,
        });
        break;
      }
      case "tool":
        for (const part of message.content) {
          if (part.type !== "tool-result") continue;
          messages.push({
            role: "tool",
            id: part.toolCallId,
            name: part.toolName,
            output: outputText(part.output),
            isError: part.output.type === "error-text" || part.output.type === "error-json",
          });
        }
        break;
    }
  }
  const tools = (options.tools ?? []).map((tool) => tool.name);
  return {
    ...(system !== undefined ? { system } : {}),
    messages,
    tools,
    toolsAllowed: tools.length > 0 && options.toolChoice?.type !== "none",
    ...(options.maxOutputTokens !== undefined
      ? { maxOutputTokens: options.maxOutputTokens }
      : {}),
  };
}

export const makeAiSdkDriver: MakeDriver = async (script, options = {}) => {
  const [{ MockLanguageModelV3 }, { APICallError }] = await Promise.all([
    import("ai/test"),
    import("@ai-sdk/provider"),
  ]);
  // The SDK's own error, which streamText retries, at once as its header asks.
  const transientError = ({ message, status, body }: ScriptError) =>
    new APICallError({
      message,
      url: "https://contract.test/v1",
      requestBodyValues: {},
      statusCode: status,
      responseHeaders: { "retry-after-ms": "0" },
      responseBody: body ?? "",
      isRetryable: true,
    });
  const steps = [...script];
  const requests: RecordedRequest[] = [];
  const nextStep = (callOptions: LanguageModelV3CallOptions) => {
    requests.push(recordRequest(callOptions));
    const step = steps.shift();
    if (!step) throw new Error("contract driver: no more scripted steps");
    return step;
  };
  const model = new MockLanguageModelV3({
    doStream: async (callOptions) => {
      const step = nextStep(callOptions);
      if (step.kind === "fail" && step.once) throw transientError(step.error);
      if (step.kind === "fail" && !step.partsBefore?.length) {
        throw providerError(step.error);
      }
      return { stream: stepStream(step, callOptions.abortSignal) };
    },
    doGenerate: async (callOptions) => {
      const step = nextStep(callOptions);
      if (step.kind === "fail") throw providerError(step.error);
      if (step.kind === "stall") {
        throw new Error("contract driver: a one-shot completion cannot stall");
      }
      return {
        content: generateContent(step.parts),
        finishReason: { unified: step.finish, raw: step.finish },
        usage: toUsage(step.usage ?? DEFAULT_USAGE),
        warnings: [],
      };
    },
  });
  const adapter = { ...config(model), replayReasoning: options.replayReasoning };
  return {
    requests,
    stream: (params) => streamAiSdk(params, adapter),
    complete: (params) => completeAiSdkText(params, adapter),
  };
};
