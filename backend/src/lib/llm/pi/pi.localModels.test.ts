/**
 * A local model declared tolerant (localModels.ts): think tags become
 * reasoning, tool markup is never shown, and tool calls written as prose run.
 */
import type { ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  completionsChunk,
  sseHead,
  startLoopbackProvider,
  type LoopbackProvider,
} from "../__tests__/loopbackProvider";
import { resetModelRegistryCache } from "../registry";
import type { NormalizedToolCall, StreamChatParams } from "../types";
import { streamPi } from "./index";

const servers: LoopbackProvider[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  resetModelRegistryCache();
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

/** A local endpoint that writes each step's text in small pieces, as prose only. */
async function localModel(steps: string[], finishReason = "stop") {
  const server = await startLoopbackProvider((_request, res: ServerResponse) => {
    const text = steps[server.requests.length - 1] ?? "";
    sseHead(res);
    for (const piece of text.match(/[\s\S]{1,7}/g) ?? []) {
      completionsChunk(res, { id: "c", choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] });
    }
    completionsChunk(res, {
      id: "c",
      choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    });
    completionsChunk(res, "[DONE]");
    res.end();
  });
  servers.push(server);
  vi.stubEnv(
    "MIKE_MODEL_CONFIG_JSON",
    JSON.stringify({
      models: [{ id: "local-qwen", provider: "openai-compatible", location: "local", baseUrl: `${server.url}/v1` }],
    }),
  );
  resetModelRegistryCache();
  return server;
}

function recorder() {
  const events: Array<[string, unknown]> = [];
  return {
    events,
    callbacks: {
      onContentDelta: (text: string) => events.push(["text", text]),
      onReasoningDelta: (text: string) => events.push(["reasoning", text]),
      onReasoningBlockEnd: () => events.push(["reasoningEnd", null]),
      onToolCallStart: (call: NormalizedToolCall) => events.push(["call", call]),
      onUsage: (_usage: unknown, finish: string) => events.push(["usage", finish]),
    } satisfies StreamChatParams["callbacks"],
    of: (kind: string) => events.filter(([k]) => k === kind).map(([, v]) => v),
  };
}

const READ = {
  type: "function" as const,
  function: {
    name: "read_document",
    description: "Read a document.",
    parameters: { type: "object", properties: { doc_id: { type: "string" } } },
  },
};

describe("a tolerant local model", () => {
  it.each([true, false])("keeps the output limit without running a partial call (tools declared: %s)", async (hasTools) => {
    const server = await localModel([
      'Checking. <tool_call>{"name":"read_document","arguments":{"doc_id":"d1',
    ], "length");
    const r = recorder();
    const runTools = vi.fn(async () => []);
    const result = await streamPi({
      model: "local-qwen",
      systemPrompt: "S",
      messages: [{ role: "user", content: "Read d123" }],
      tools: hasTools ? [READ] : undefined,
      callbacks: r.callbacks,
      runTools,
    });

    expect(runTools).not.toHaveBeenCalled();
    expect(r.of("call")).toEqual([]);
    expect(r.of("usage")).toEqual(["length"]);
    expect(server.requests).toHaveLength(1);
    expect(result.fullText).toContain("Checking. ");
    expect(result.fullText).toContain("output limit");
    expect(result.fullText).not.toContain("tool_call");
  });

  it("runs a tool call it wrote as prose, showing neither the markup nor the thinking", async () => {
    const server = await localModel([
      '<think>Which document?</think>Let me look.\n<tool_call>{"name":"read_document","arguments":{"doc_id":"d1"}}</tool_call>',
      "It says hello.",
    ]);
    const r = recorder();
    const batches: NormalizedToolCall[][] = [];

    const result = await streamPi({
      model: "local-qwen",
      systemPrompt: "S",
      messages: [{ role: "user", content: "Read d1" }],
      tools: [READ],
      callbacks: r.callbacks,
      runTools: async (calls) => {
        batches.push(calls);
        return calls.map((call) => ({ tool_use_id: call.id, content: "hello" }));
      },
    });

    expect(result.fullText).toBe("Let me look.\nIt says hello.");
    expect(r.of("reasoning").join("")).toBe("Which document?");
    expect(batches).toHaveLength(1);
    expect(batches[0]).toMatchObject([{ name: "read_document", input: { doc_id: "d1" } }]);
    expect(r.of("usage")).toEqual(["tool-calls", "stop"]);
    // The next step sends the call back as a structured one, with its result.
    const sent = server.requests[1].body.messages as Array<Record<string, unknown>>;
    expect(sent.at(-2)).toMatchObject({
      role: "assistant",
      content: "Let me look.\n",
      tool_calls: [{ function: { name: "read_document", arguments: '{"doc_id":"d1"}' } }],
    });
    expect(sent.at(-1)).toMatchObject({ role: "tool", content: "hello" });
  });

  it("streams an answer without tools as it arrives, thinking routed to reasoning", async () => {
    await localModel(["<think>weighing it</think>The answer."]);
    const r = recorder();

    const result = await streamPi({
      model: "local-qwen",
      systemPrompt: "S",
      messages: [{ role: "user", content: "q" }],
      callbacks: r.callbacks,
    });

    expect(result.fullText).toBe("The answer.");
    expect(r.of("reasoning").join("")).toBe("weighing it");
    expect(r.events.findIndex(([k]) => k === "reasoningEnd")).toBeLessThan(
      r.events.findIndex(([k]) => k === "text"),
    );
    // More than one text delta: the answer was not held back.
    expect(r.of("text").length).toBeGreaterThan(1);
  });
});
