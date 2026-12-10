/**
 * The desktop model layer's handling of provider quirks, against a provider
 * on 127.0.0.1: calls without ids, content filters, stalls in one-shot
 * completions, repaired arguments, tabular prefix caching, the Anthropic
 * OAuth trigger and what is redacted from provider errors.
 */
import type { ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";

import { UserFacingError } from "../../userFacingError";
import {
  anthropicAnswer,
  completionsAnswer,
  completionsChunk,
  sseHead,
  startLoopbackProvider,
  type LoopbackProvider,
  type LoopbackRequest,
} from "../__tests__/loopbackProvider";
import { resetModelRegistryCache } from "../registry";
import type { NormalizedToolCall, OpenAIToolSchema, StreamChatParams } from "../types";
import { redactSecrets } from "./errors";
import { completePiText, streamPi } from "./index";

const servers: LoopbackProvider[] = [];

async function provider(
  answer: (request: LoopbackRequest, res: ServerResponse) => void | Promise<void>,
): Promise<LoopbackProvider> {
  const server = await startLoopbackProvider(answer);
  servers.push(server);
  return server;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  resetModelRegistryCache();
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

function declare(server: LoopbackProvider) {
  vi.stubEnv(
    "MIKE_MODEL_CONFIG_JSON",
    JSON.stringify({
      models: [
        { id: "model", provider: "openai-compatible", location: "cloud", baseUrl: `${server.url}/v1`, apiKey: "endpoint-key-123456" },
      ],
    }),
  );
  resetModelRegistryCache();
}

const READ: OpenAIToolSchema[] = [
  {
    type: "function",
    function: {
      name: "read_document",
      description: "Read a document",
      parameters: {
        type: "object",
        properties: { doc_id: { type: "string" } },
        required: ["doc_id"],
        additionalProperties: false,
      },
    },
  },
];

const turn = (overrides: Partial<StreamChatParams>): StreamChatParams => ({
  model: "model",
  systemPrompt: "S",
  messages: [{ role: "user", content: "go" }],
  ...overrides,
});

const chunk = (delta: Record<string, unknown>, finish: string | null = null, extra = {}) => ({
  id: "c",
  object: "chat.completion.chunk",
  model: "m",
  choices: [{ index: 0, delta, finish_reason: finish }],
  ...extra,
});
const USAGE = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };

/** One step of tool calls written as raw argument texts, then an answer. */
function callsThenAnswer(calls: Array<{ id?: string; arguments: string }>) {
  let step = 0;
  return (_request: LoopbackRequest, res: ServerResponse) => {
    if (step++ > 0) return completionsAnswer(res, "done");
    sseHead(res);
    calls.forEach((call, index) =>
      completionsChunk(
        res,
        chunk({
          tool_calls: [
            {
              index,
              ...(call.id ? { id: call.id } : {}),
              type: "function",
              function: { name: "read_document", arguments: call.arguments },
            },
          ],
        }),
      ),
    );
    completionsChunk(res, chunk({}, "tool_calls", { usage: USAGE }));
    completionsChunk(res, "[DONE]");
    res.end();
  };
}

type WireMessage = { role: string; tool_call_id?: string; content?: unknown; tool_calls?: Array<{ id: string }> };

describe("tool calls", () => {
  it("each get their own id when the server sends none, and their own result", async () => {
    const server = await provider(
      callsThenAnswer([{ arguments: '{"doc_id":"A"}' }, { arguments: '{"doc_id":"B"}' }]),
    );
    declare(server);
    const batches: NormalizedToolCall[][] = [];

    await streamPi(
      turn({
        tools: READ,
        runTools: async (calls) => {
          batches.push(calls);
          return calls.map((call) => ({ tool_use_id: call.id, content: `text of ${String(call.input.doc_id)}` }));
        },
      }),
    );

    const ids = batches[0].map((call) => call.id);
    expect(new Set(ids).size).toBe(2);
    expect(ids.every((id) => id.length > 0)).toBe(true);
    const replay = server.requests[1].body.messages as WireMessage[];
    expect(replay.find((m) => m.tool_calls)?.tool_calls?.map((c) => c.id)).toEqual(ids);
    expect(replay.filter((m) => m.role === "tool").map((m) => [m.tool_call_id, m.content])).toEqual([
      [ids[0], "text of A"],
      [ids[1], "text of B"],
    ]);
  });

  it("run with arguments Pi repaired only when they then match the tool's schema", async () => {
    // A raw newline inside a string: not JSON, which Pi repairs.
    const server = await provider(
      callsThenAnswer([
        { id: "ok", arguments: '{"doc_id":"line\none"}' },
        { id: "bad", arguments: '{"doc_id":"x\n","extra":1}' },
      ]),
    );
    declare(server);
    const ran: NormalizedToolCall[] = [];

    await streamPi(
      turn({
        tools: READ,
        runTools: async (calls) => {
          ran.push(...calls);
          return calls.map((call) => ({ tool_use_id: call.id, content: "ran" }));
        },
      }),
    );

    expect(ran.map((call) => [call.id, call.input])).toEqual([["ok", { doc_id: "line\none" }]]);
    const results = (server.requests[1].body.messages as WireMessage[]).filter((m) => m.role === "tool");
    expect(results.find((m) => m.tool_call_id === "bad")?.content).toMatch(
      /^Invalid input for tool read_document: JSON parsing failed/,
    );
  });

  it("never start once the user has stopped the turn, even when the stop came as the step ended", async () => {
    const server = await provider((_request, res) => {
      sseHead(res);
      completionsChunk(res, chunk({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read_document", arguments: '{"doc_id":"d"}' } }] }));
      completionsChunk(res, chunk({}, "tool_calls", { usage: USAGE }));
      completionsChunk(res, "[DONE]");
      res.end();
    });
    declare(server);
    const controller = new AbortController();
    const runTools = vi.fn(async (calls: NormalizedToolCall[]) =>
      calls.map((call) => ({ tool_use_id: call.id, content: "edited" })),
    );

    await expect(
      streamPi(
        turn({
          tools: READ,
          runTools,
          abortSignal: controller.signal,
          callbacks: { onToolCallStart: () => controller.abort() },
        }),
      ),
    ).rejects.toThrow("Stream aborted.");

    expect(runTools).not.toHaveBeenCalled();
    expect(server.requests).toHaveLength(1);
  });

  it("never run when the stream closes partway through their arguments", async () => {
    const server = await provider((_request, res) => {
      sseHead(res);
      completionsChunk(res, chunk({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "read_document", arguments: '{"doc_id":"A' } }] }));
      res.end();
    });
    declare(server);
    const runTools = vi.fn(async () => []);

    await expect(streamPi(turn({ tools: READ, runTools }))).rejects.toThrow();

    expect(runTools).not.toHaveBeenCalled();
  });
});

describe("a step whose tools did not answer", () => {
  const call = [{ id: "call_1", arguments: '{"doc_id":"doc-0"}' }];
  const ok = async (calls: NormalizedToolCall[]) =>
    calls.map((c) => ({ tool_use_id: c.id, content: "{}" }));

  it("reports its tokens once when the batch pauses for the user, and keeps the pause", async () => {
    const server = await provider(callsThenAnswer(call));
    declare(server);
    class AssistantStreamAskInputsPause extends Error {}
    const pause = new AssistantStreamAskInputsPause("Waiting for user input.");
    const usages: Array<[unknown, string]> = [];

    await expect(
      streamPi(
        turn({
          tools: READ,
          runTools: async () => {
            throw pause;
          },
          callbacks: { onUsage: (usage, finish) => usages.push([usage, finish]) },
        }),
      ),
    ).rejects.toBe(pause);

    // One request was made and is billed; no step follows it.
    expect(server.requests).toHaveLength(1);
    expect(usages).toEqual([
      [expect.objectContaining({ inputTokens: 10, outputTokens: 5 }), "interrupted"],
    ]);
  });

  it("reports its tokens once when the batch fails", async () => {
    const server = await provider(callsThenAnswer(call));
    declare(server);
    const finishes: string[] = [];

    await expect(
      streamPi(
        turn({
          tools: READ,
          runTools: async () => {
            throw new Error("The document store is down.");
          },
          callbacks: { onUsage: (_usage, finish) => finishes.push(finish) },
        }),
      ),
    ).rejects.toThrow("The document store is down.");

    expect(finishes).toEqual(["interrupted"]);
  });

  it("reports a step whose tools answered as before, once", async () => {
    const server = await provider(callsThenAnswer(call));
    declare(server);
    const finishes: string[] = [];

    await streamPi(
      turn({
        tools: READ,
        runTools: ok,
        callbacks: { onUsage: (_usage, finish) => finishes.push(finish) },
      }),
    );

    expect(finishes).toEqual(["tool-calls", "stop"]);
  });
});

describe("a content filter", () => {
  it("ends the turn normally with the text so far, reported as the AI SDK reports it", async () => {
    const server = await provider((_request, res) => {
      sseHead(res);
      completionsChunk(res, chunk({ content: "Part of the answer" }));
      completionsChunk(res, chunk({}, "content_filter", { usage: USAGE }));
      completionsChunk(res, "[DONE]");
      res.end();
    });
    declare(server);
    const finishes: string[] = [];

    const result = await streamPi(
      turn({ callbacks: { onUsage: (_usage, finish) => finishes.push(finish ?? "") } }),
    );

    expect(result.fullText).toBe("Part of the answer");
    expect(finishes).toEqual(["content-filter"]);
  });
});

describe("a one-shot completion", () => {
  it("that stalls fails with the same stall error a streamed turn gets", async () => {
    vi.stubEnv("STREAM_CHUNK_TIMEOUT_MS", "300");
    vi.stubEnv("STREAM_FIRST_CHUNK_TIMEOUT_MS", "300");
    const server = await provider(async (_request, res) => {
      sseHead(res);
      completionsChunk(res, chunk({ content: "partial" }));
      await new Promise<void>((resolve) => res.on("close", resolve));
    });
    declare(server);

    const streamed = await streamPi(turn({})).catch((e: unknown) => e);
    const oneShot = await completePiText({ model: "model", user: "hi" }).catch((e: unknown) => e);

    expect(oneShot).toBeInstanceOf(UserFacingError);
    expect((oneShot as Error).message).toBe((streamed as Error).message);
    expect((oneShot as Error).message).toMatch(/stopped responding/);
  });
});

describe("Anthropic requests", () => {
  async function anthropic() {
    const server = await provider((request, res) => anthropicAnswer(res, "ok", String(request.body.model)));
    vi.stubEnv("ANTHROPIC_BASE_URL", `${server.url}/v1`);
    return server;
  }

  it("send a saved key as an API key even when it looks like a Claude Code OAuth token", async () => {
    const server = await anthropic();

    await streamPi(turn({ model: "claude-sonnet-5-5", apiKeys: { claude: "sk-ant-oat01-user-saved-this" } }));

    const [request] = server.requests;
    expect(request.headers["x-api-key"]).toBe("sk-ant-oat01-user-saved-this");
    expect(request.headers.authorization).toBeUndefined();
    expect(request.headers["user-agent"]).toBe("pi");
    expect(request.headers["x-app"]).toBeUndefined();
    expect(String(request.headers["anthropic-beta"] ?? "")).not.toMatch(/claude-code|oauth/);
    expect(JSON.stringify(request.body.system ?? "")).not.toMatch(/Claude Code/);
  });

  it("carry no SDK metadata headers", async () => {
    const server = await anthropic();

    await streamPi(turn({ model: "claude-sonnet-5-5", apiKeys: { claude: "sk-ant-user" } }));

    const names = Object.keys(server.requests[0].headers);
    expect(names.filter((name) => name.startsWith("x-stainless"))).toEqual([]);
    expect(names).not.toContain("anthropic-dangerous-direct-browser-access");
  });

  it("put a tabular row's cache breakpoint after the document, not after the row", async () => {
    const server = await anthropic();
    const document = "DOCUMENT ".repeat(50);

    for (const row of ["Row one?", "Row two?"]) {
      await streamPi(
        turn({
          model: "claude-sonnet-5-5",
          apiKeys: { claude: "sk-ant-user" },
          messages: [{ role: "user", content: document + row }],
          sourcePrefixLength: document.length,
        }),
      );
    }

    for (const [index, row] of ["Row one?", "Row two?"].entries()) {
      const [message] = server.requests[index].body.messages as Array<{ content: Array<Record<string, unknown>> }>;
      expect(message.content).toEqual([
        { type: "text", text: document, cache_control: { type: "ephemeral" } },
        { type: "text", text: row },
      ]);
    }
  });
});

describe("provider errors", () => {
  it("leave the word Bearer alone where no token follows it", () => {
    expect(redactSecrets("Authorization header must be a Bearer token, got Basic.", "sk-user-0123456789")).toBe(
      "Authorization header must be a Bearer token, got Basic.",
    );
  });

  it("redact the key whole, in part, short, and any key-shaped token", () => {
    const key = "sk-proj-abcdefghijklmnopqrstuvwxyz0123456789";
    expect(redactSecrets(`Incorrect API key provided: ${key}.`, key)).toBe("Incorrect API key provided: [redacted].");
    expect(redactSecrets("key sk-proj-abcdefghij*****6789 refused", key)).toBe("key [redacted]*****6789 refused");
    expect(redactSecrets("bad key: k7Qz!", "k7Qz")).toBe("bad key: [redacted]!");
    expect(redactSecrets("the k7Qzx word", "k7Qz")).toBe("the k7Qzx word");
    expect(redactSecrets("other key sk-ant-api03-ZZZZZZZZZZZZZZZZ leaked", undefined)).toBe("other key [redacted] leaked");
    expect(redactSecrets("Authorization: Bearer ya29.a0AfB_byC3dEfGhIjK", undefined)).toBe("Authorization: Bearer [redacted]");
  });

  it("from a provider that echoes part of the key do not carry it", async () => {
    const key = "endpoint-key-123456";
    const server = await provider((_request, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `Invalid key ${key.slice(0, 12)}... for this endpoint` } }));
    });
    declare(server);

    const error = (await streamPi(turn({})).catch((e: unknown) => e)) as Error;

    expect(JSON.stringify({ message: error.message, cause: String(error.cause) })).not.toContain(key.slice(0, 12));
  });
});
