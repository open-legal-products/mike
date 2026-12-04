/**
 * The contract driver for the desktop app's Pi layer: the script is played
 * by a Chat Completions server on 127.0.0.1, declared as a configured model,
 * and every call goes through streamPi and completePiText over real HTTP.
 *
 * What a request carried is read off the wire, except two things Chat
 * Completions does not send: a tool result's tool name (taken from the call
 * it answers) and whether it reports an error (taken from the context the
 * layer handed Pi for that request).
 */
import { onTestFinished, vi } from "vitest";

import { completePiText, streamPi } from "../../pi";
import { loadPi, type PiAi } from "../../pi/load";
import { resetModelRegistryCache } from "../../registry";
import {
  completionsChunk,
  sseHead,
  startLoopbackProvider,
  type LoopbackRequest,
} from "../loopbackProvider";
import {
  DEFAULT_USAGE,
  type MakeDriver,
  type RecordedMessage,
  type RecordedRequest,
  type ScriptPart,
  type ScriptStep,
} from "./driver";

const MODEL = "contract-model";

type WireMessage = {
  role: string;
  content?: unknown;
  reasoning_content?: string;
  tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
};

const FINISH = { stop: "stop", "tool-calls": "tool_calls", length: "length" } as const;

const chunk = (delta: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  id: "chatcmpl-contract",
  object: "chat.completion.chunk",
  model: MODEL,
  choices: [{ index: 0, delta, finish_reason: null }],
  ...extra,
});

function partChunks(parts: ScriptPart[]) {
  let callIndex = 0;
  return parts.map((part) => {
    switch (part.type) {
      case "text":
        return chunk({ content: part.text });
      case "reasoning":
        return chunk({ reasoning_content: part.text });
      case "tool-call":
        return chunk({
          tool_calls: [
            {
              index: callIndex++,
              id: part.id,
              type: "function",
              function: {
                name: part.name,
                arguments: typeof part.input === "string" ? part.input : JSON.stringify(part.input),
              },
            },
          ],
        });
    }
  });
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part?.text === "string" ? (part.text as string) : ""))
      .join("");
  }
  return "";
}

function record(request: LoopbackRequest, context: PiAi.Context | undefined): RecordedRequest {
  const wire = (request.body.messages ?? []) as WireMessage[];
  const errored = new Set(
    (context?.messages ?? [])
      .filter((m): m is PiAi.ToolResultMessage => m.role === "toolResult" && m.isError)
      .map((m) => m.toolCallId),
  );
  const callNames = new Map<string, string>();
  let system: string | undefined;
  const messages: RecordedMessage[] = [];
  for (const message of wire) {
    if (message.role === "system" || message.role === "developer") {
      system = textOf(message.content);
    } else if (message.role === "user") {
      messages.push({ role: "user", text: textOf(message.content) });
    } else if (message.role === "assistant") {
      const toolCalls = (message.tool_calls ?? []).map((call) => {
        callNames.set(call.id, call.function.name);
        return { id: call.id, name: call.function.name, input: JSON.parse(call.function.arguments) };
      });
      messages.push({
        role: "assistant",
        text: textOf(message.content),
        ...(message.reasoning_content ? { reasoning: message.reasoning_content } : {}),
        toolCalls,
      });
    } else if (message.role === "tool") {
      const id = message.tool_call_id ?? "";
      messages.push({
        role: "tool",
        id,
        name: callNames.get(id) ?? "",
        output: textOf(message.content),
        isError: errored.has(id),
      });
    }
  }
  const tools = ((request.body.tools ?? []) as Array<{ function: { name: string } }>).map(
    (tool) => tool.function.name,
  );
  const maxTokens = request.body.max_tokens;
  return {
    ...(system !== undefined ? { system } : {}),
    messages,
    tools,
    toolsAllowed: tools.length > 0 && request.body.tool_choice !== "none",
    ...(typeof maxTokens === "number" ? { maxOutputTokens: maxTokens } : {}),
  };
}

/** The context each Pi request was handed, by the base URL it went to. */
let sentContexts: Array<{ baseUrl: string; context: PiAi.Context }> | null = null;

async function captureContexts() {
  if (sentContexts) return sentContexts;
  const captured: Array<{ baseUrl: string; context: PiAi.Context }> = [];
  sentContexts = captured;
  const { models } = await loadPi();
  const realStream = models.stream.bind(models);
  const spy = vi.spyOn(models, "stream").mockImplementation((model, context, streamOptions) => {
    captured.push({ baseUrl: model.baseUrl, context });
    return realStream(model, context, streamOptions);
  });
  onTestFinished(() => {
    spy.mockRestore();
    sentContexts = null;
  });
  return captured;
}

export const makePiDriver: MakeDriver = async (script: ScriptStep[], options = {}) => {
  const captured = await captureContexts();
  // A provider answers a retried request as it answered the first: a
  // failed step stays current, and asks for its retry at once.
  let next = 0;
  const server = await startLoopbackProvider(async (_request, res) => {
    const step = script[next];
    if (!(step?.kind === "fail" && step.error.status !== undefined && !step.once)) next += 1;
    if (!step) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "the script has no step for this request" } }));
      return;
    }
    if (step.kind === "fail" && step.error.status !== undefined) {
      res.writeHead(step.error.status, { "content-type": "application/json", "retry-after-ms": "0" });
      res.end(step.error.body ?? JSON.stringify({ error: { message: step.error.message } }));
      return;
    }
    sseHead(res);
    const parts = step.kind === "respond" ? step.parts : (step.partsBefore ?? []);
    for (const part of partChunks(parts)) completionsChunk(res, part);
    if (step.kind === "stall") {
      await new Promise<void>((resolve) => res.on("close", resolve));
      return;
    }
    if (step.kind === "fail") {
      completionsChunk(res, { error: { message: step.error.message } });
      res.end();
      return;
    }
    const usage = step.usage ?? DEFAULT_USAGE;
    completionsChunk(res, {
      ...chunk({}),
      choices: [{ index: 0, delta: {}, finish_reason: FINISH[step.finish] }],
      usage: {
        prompt_tokens: usage.inputTokens,
        completion_tokens: usage.outputTokens,
        total_tokens: usage.inputTokens + usage.outputTokens,
        prompt_tokens_details: {
          cached_tokens: usage.cacheReadTokens ?? 0,
          cache_write_tokens: usage.cacheWriteTokens ?? 0,
        },
      },
    });
    completionsChunk(res, "[DONE]");
    res.end();
  });
  onTestFinished(() => server.close());

  // Declared on each call: a test may hold two drivers with different
  // declarations, and the registry is read when a call starts.
  const declare = () => {
    vi.stubEnv(
      "MIKE_MODEL_CONFIG_JSON",
      JSON.stringify({
        models: [
          {
            id: MODEL,
            provider: "openai-compatible",
            location: "cloud",
            baseUrl: `${server.url}/v1`,
            apiKey: "contract-key",
            ...(options.replayReasoning ? { replayReasoning: true } : {}),
          },
        ],
      }),
    );
    resetModelRegistryCache();
  };

  const contexts = () =>
    captured.filter((entry) => entry.baseUrl === `${server.url}/v1`).map((entry) => entry.context);
  return {
    stream(params) {
      declare();
      return streamPi({ ...params, model: MODEL });
    },
    complete(params) {
      declare();
      return completePiText({ ...params, model: MODEL });
    },
    get requests() {
      const sent = contexts();
      return server.requests.map((request, i) => record(request, sent[i]));
    },
  };
};
