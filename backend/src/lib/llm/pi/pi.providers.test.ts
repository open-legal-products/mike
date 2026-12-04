/**
 * What the desktop model layer sends to each hosted provider, read by a
 * provider on 127.0.0.1: the provider's own URL (requests are redirected
 * to the loopback and their original URL recorded), credentials, model,
 * reasoning, retention and caching fields, one streamed answer and one tool
 * call in the provider's own wire format, and nothing sent without a key.
 */
import type { ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  anthropicAnswer,
  anthropicToolCall,
  completionsAnswer,
  completionsToolCall,
  googleAnswer,
  googleToolCall,
  responsesAnswer,
  responsesToolCall,
  startLoopbackProvider,
  type LoopbackProvider,
  type LoopbackRequest,
} from "../__tests__/loopbackProvider";
import { resetModelRegistryCache } from "../registry";
import type { OpenAIToolSchema, StreamChatParams, UserApiKeys } from "../types";
import { completePiText, streamPi } from "./index";

const servers: LoopbackProvider[] = [];
const realFetch = globalThis.fetch;
let originals: string[] = [];

/** A loopback provider every request is sent to, whatever its URL. */
async function provider(
  answer: (request: LoopbackRequest, res: ServerResponse) => void | Promise<void>,
): Promise<LoopbackProvider> {
  const server = await startLoopbackProvider(answer);
  servers.push(server);
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    originals.push(url.href);
    return realFetch(`${server.url}${url.pathname}${url.search}`, init);
  });
  return server;
}

beforeEach(() => {
  originals = [];
  // A deployment's own keys must never stand in for the user's here.
  for (const name of [
    "GEMINI_API_KEY",
    "MISTRAL_API_KEY",
    "XAI_API_KEY",
    "OPENROUTER_API_KEY",
    "AI_GATEWAY_API_KEY",
    "VERCEL_AI_GATEWAY_API_KEY",
    "OPENCODE_API_KEY",
    "AZURE_API_KEY",
    "AZURE_OPENAI_ENDPOINT",
    "AZURE_RESOURCE_NAME",
    "AZURE_FOUNDRY_API_KEY",
    "AZURE_FOUNDRY_ENDPOINT",
  ]) {
    vi.stubEnv(name, "");
  }
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetModelRegistryCache();
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

const READ: OpenAIToolSchema[] = [
  {
    type: "function",
    function: {
      name: "read_document",
      description: "Read a document",
      parameters: { type: "object", properties: { doc_id: { type: "string" } }, required: ["doc_id"] },
    },
  },
];

const turn = (model: string, apiKeys: UserApiKeys, overrides: Partial<StreamChatParams> = {}): StreamChatParams => ({
  model,
  systemPrompt: "S",
  messages: [{ role: "user", content: "hi" }],
  apiKeys,
  ...overrides,
});

type Wire = "google" | "completions" | "responses" | "anthropic";

const answers: Record<Wire, (res: ServerResponse, text: string) => void> = {
  google: (res, text) => googleAnswer(res, text),
  completions: (res, text) => completionsAnswer(res, text),
  responses: (res, text) => responsesAnswer(res, text),
  anthropic: (res, text) => anthropicAnswer(res, text),
};

const toolCalls: Record<Wire, (res: ServerResponse) => void> = {
  google: (res) => googleToolCall(res, "read_document", { doc_id: "doc-1" }),
  completions: (res) => completionsToolCall(res, { id: "call_1", name: "read_document", arguments: '{"doc_id":"doc-1"}' }),
  responses: (res) => responsesToolCall(res, { id: "call_1", name: "read_document", arguments: '{"doc_id":"doc-1"}' }),
  anthropic: (res) => anthropicToolCall(res, { id: "toolu_1", name: "read_document", input: { doc_id: "doc-1" } }),
};

/** One streamed answer, then one tool call answered and a final answer. */
async function answerAndToolCall(wire: Wire, params: StreamChatParams) {
  let step = 0;
  const server = await provider((_request, res) => {
    const index = step++;
    if (index === 1) return toolCalls[wire](res);
    return answers[wire](res, index === 0 ? "Hello there" : "Read it");
  });
  const first = await streamPi(params);
  const ran: unknown[] = [];
  const second = await streamPi({
    ...params,
    tools: READ,
    runTools: async (calls) => {
      ran.push(...calls.map((call) => call.input));
      return calls.map((call) => ({ tool_use_id: call.id, content: "the document" }));
    },
  });
  return { server, first, second, ran };
}

const AZURE = { azure: "az-key-123456", providerSettings: { azure: { endpoint: "contoso" } } };
const FOUNDRY = {
  "azure-foundry": "af-key-123456",
  providerSettings: { "azure-foundry": { endpoint: "https://res.services.ai.azure.com" } },
};

const CASES: Array<{
  name: string;
  model: string;
  apiKeys: UserApiKeys;
  wire: Wire;
  url: string;
  auth: [string, string];
  missingKey: string;
}> = [
  {
    name: "Gemini",
    model: "gemini-3.8-flash",
    apiKeys: { gemini: "g-key-123456" },
    wire: "google",
    url: "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse",
    auth: ["x-goog-api-key", "g-key-123456"],
    missingKey: "The Gemini API key is not configured.",
  },
  {
    name: "Mistral",
    model: "mistral-small-2603",
    apiKeys: { mistral: "m-key-123456" },
    wire: "completions",
    url: "https://api.mistral.ai/v1/chat/completions",
    auth: ["authorization", "Bearer m-key-123456"],
    missingKey: "The Mistral API key is not configured.",
  },
  {
    name: "xAI",
    model: "xai/grok-4.3",
    apiKeys: { xai: "x-key-123456" },
    wire: "responses",
    url: "https://api.x.ai/v1/responses",
    auth: ["authorization", "Bearer x-key-123456"],
    missingKey: "The xAI API key is not configured.",
  },
  {
    name: "OpenRouter",
    model: "openrouter/openai/gpt-6.1-sol",
    apiKeys: { openrouter: "or-key-123456" },
    wire: "completions",
    url: "https://openrouter.ai/api/v1/chat/completions",
    auth: ["authorization", "Bearer or-key-123456"],
    missingKey: "The OpenRouter API key is not configured.",
  },
  {
    name: "Vercel AI Gateway",
    model: "vercel/anthropic/claude-sonnet-5-5",
    apiKeys: { vercel: "v-key-123456" },
    wire: "completions",
    url: "https://ai-gateway.vercel.sh/v1/chat/completions",
    auth: ["authorization", "Bearer v-key-123456"],
    missingKey: "The Vercel AI Gateway API key is not configured.",
  },
  {
    name: "OpenCode Go (Chat Completions)",
    model: "opencode-go/glm-5.2",
    apiKeys: { "opencode-go": "oc-key-123456" },
    wire: "completions",
    url: "https://opencode.ai/zen/go/v1/chat/completions",
    auth: ["authorization", "Bearer oc-key-123456"],
    missingKey: "The OpenCode Go API key is not configured.",
  },
  {
    name: "OpenCode Go (Messages)",
    model: "opencode-go/minimax-m3",
    apiKeys: { "opencode-go": "oc-key-123456" },
    wire: "anthropic",
    url: "https://opencode.ai/zen/go/v1/messages",
    auth: ["x-api-key", "oc-key-123456"],
    missingKey: "The OpenCode Go API key is not configured.",
  },
  {
    name: "Azure OpenAI",
    model: "azure/gpt-6.1-sol",
    apiKeys: AZURE,
    wire: "responses",
    url: "https://contoso.openai.azure.com/openai/v1/responses?api-version=v1",
    auth: ["api-key", "az-key-123456"],
    missingKey: "The Azure OpenAI API key is not configured.",
  },
  {
    name: "Azure AI Foundry (Claude)",
    model: "azure-foundry/claude-opus-5-5",
    apiKeys: FOUNDRY,
    wire: "anthropic",
    url: "https://res.services.ai.azure.com/anthropic/v1/messages",
    auth: ["x-api-key", "af-key-123456"],
    missingKey: "The Azure AI Foundry API key is not configured.",
  },
  {
    name: "Azure AI Foundry (Chat Completions)",
    model: "azure-foundry/llama-4",
    apiKeys: FOUNDRY,
    wire: "completions",
    url: "https://res.services.ai.azure.com/openai/v1/chat/completions",
    auth: ["api-key", "af-key-123456"],
    missingKey: "The Azure AI Foundry API key is not configured.",
  },
];

describe.each(CASES)("$name", ({ model, apiKeys, wire, url, auth, missingKey }) => {
  it("streams an answer and runs a tool call, on the provider's own URL and key", async () => {
    const { server, first, second, ran } = await answerAndToolCall(wire, turn(model, apiKeys));

    expect(first.fullText).toBe("Hello there");
    expect(ran).toEqual([{ doc_id: "doc-1" }]);
    expect(second.fullText).toBe("Read it");
    expect(originals).toEqual(Array(3).fill(url));
    for (const request of server.requests) {
      expect(request.headers[auth[0]]).toBe(auth[1]);
      expect(request.headers["user-agent"]).toBe("pi");
      expect(Object.keys(request.headers).filter((name) => name.startsWith("x-stainless"))).toEqual([]);
    }
    expect(JSON.stringify(server.requests[2].body)).toContain("the document");
  });

  it("sends nothing and names the missing key when none is configured", async () => {
    const server = await provider((_request, res) => answers[wire](res, "never"));

    await expect(streamPi(turn(model, {}))).rejects.toThrow(missingKey);
    await expect(completePiText({ model, user: "u", apiKeys: {} })).rejects.toThrow(missingKey);
    expect(server.requests).toHaveLength(0);
  });
});

async function firstRequest(wire: Wire, params: StreamChatParams) {
  const server = await provider((_request, res) => answers[wire](res, "ok"));
  await streamPi(params);
  return server.requests[0];
}

describe("Gemini requests", () => {
  it.each([
    ["gemini-3.8-flash", "none", { thinkingLevel: "low" }],
    ["gemini-3.8-flash", "high", { thinkingLevel: "high" }],
    ["gemini-3.5-flash-lite", "none", { thinkingLevel: "minimal" }],
    ["gemini-2.5-pro", "medium", { thinkingBudget: 19_661 }],
    ["gemini-2.5-flash", "none", { thinkingBudget: 0 }],
  ] as const)("send %s reasoning %s as @ai-sdk/google does, without thought summaries", async (model, reasoning, thinkingConfig) => {
    const request = await firstRequest("google", turn(model, { gemini: "g-key-123456" }, { reasoning }));

    expect((request.body.generationConfig as Record<string, unknown>).thinkingConfig).toEqual(thinkingConfig);
  });

  it("parse a final event a proxy sent without its closing blank line", async () => {
    await provider((_request, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "Hel" }] } }] })}\n\n`);
      res.end(`data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "lo" }] }, finishReason: "STOP" }] })}`);
    });

    const result = await streamPi(turn("gemini-3.8-flash", { gemini: "g-key-123456" }));

    expect(result.fullText).toBe("Hello");
  });
});

describe("Gemini deadlines", () => {
  // Pi's Google client takes no request timeout; the step's own deadlines
  // abort it through the signal.
  it("end a stream that stops partway through as a stall", async () => {
    vi.stubEnv("STREAM_CHUNK_TIMEOUT_MS", "300");
    vi.stubEnv("STREAM_FIRST_CHUNK_TIMEOUT_MS", "300");
    await provider(async (_request, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "Hel" }] } }] })}\n\n`);
      await new Promise<void>((resolve) => res.on("close", resolve));
    });

    await expect(streamPi(turn("gemini-3.8-flash", { gemini: "g-key-123456" }))).rejects.toThrow(/stopped responding/);
  }, 15_000);
});

describe("Mistral requests", () => {
  it.each([
    ["mistral-large-4", "none", "low"],
    ["mistral-medium-3-5", "high", "high"],
    ["mistral-small-2603", "none", "none"],
  ] as const)("send %s reasoning %s as reasoning_effort %s, and no cache key", async (model, reasoning, effort) => {
    const request = await firstRequest("completions", turn(model, { mistral: "m-key-123456" }, { reasoning, conversationId: "conv-1" }));

    expect(request.body.reasoning_effort).toBe(effort);
    expect(request.body.prompt_cache_key).toBeUndefined();
    expect(request.headers["x-affinity"]).toBeUndefined();
  });
});

describe("xAI requests", () => {
  const XAI = { xai: "x-key-123456" };

  it.each([
    ["xai/grok-4.3", "none", { effort: "none" }],
    ["xai/grok-4.6", "xhigh", { effort: "xhigh" }],
    ["xai/grok-4.5", "none", { effort: "low" }],
    ["xai/grok-4.20-reasoning", "high", undefined],
  ] as const)("send %s reasoning %s as @ai-sdk/xai does", async (model, reasoning, expected) => {
    const request = await firstRequest("responses", turn(model, XAI, { reasoning, conversationId: "conv-1" }));

    expect(request.body.reasoning).toEqual(expected);
    expect(request.body.prompt_cache_key).toBeUndefined();
    expect((request.body.input as Array<{ role: string }>)[0].role).toBe("system");
  });

  it("keep nothing on xAI's side, and leave storage to xAI's default when retention is allowed", async () => {
    const denied = await firstRequest("responses", turn("xai/grok-4.3", XAI));
    vi.stubEnv("LLM_PROVIDER_DATA_RETENTION", "allow");
    const allowed = await firstRequest("responses", turn("xai/grok-4.3", XAI));

    expect(denied.body).toMatchObject({ store: false, include: ["reasoning.encrypted_content"] });
    expect(allowed.body).not.toHaveProperty("store");
    expect(allowed.body).not.toHaveProperty("include");
  });
});

describe("OpenRouter requests", () => {
  const OR = { openrouter: "or-key-123456" };

  it("ask for upstreams that collect no data, the level as reasoning.effort, and cache the last message", async () => {
    const request = await firstRequest("completions", turn("openrouter/openai/gpt-6.1-sol", OR, { reasoning: "high", conversationId: "conv-1" }));

    expect(request.headers["x-openrouter-title"]).toBe("Mike");
    expect(request.headers["x-session-id"]).toBeUndefined();
    expect(request.body).toMatchObject({
      model: "openai/gpt-6.1-sol",
      reasoning: { effort: "high" },
      provider: { data_collection: "deny" },
      stream_options: { include_usage: true },
    });
    expect((request.body.messages as Array<{ content: unknown }>).at(-1)?.content).toEqual([
      { type: "text", text: "hi", cache_control: { type: "ephemeral" } },
    ]);
  });

  it("send reasoning none when no level is set, and no routing restriction when retention is allowed", async () => {
    vi.stubEnv("LLM_PROVIDER_DATA_RETENTION", "allow");
    vi.stubEnv("FRONTEND_URL", "https://mike.example");

    const request = await firstRequest("completions", turn("openrouter/anthropic/claude-sonnet-5-5", OR));

    expect(request.body.reasoning).toEqual({ effort: "none" });
    expect(request.body).not.toHaveProperty("provider");
    expect(request.headers["http-referer"]).toBe("https://mike.example");
  });
});

describe("Vercel AI Gateway requests", () => {
  const VERCEL = { vercel: "v-key-123456" };

  it("ask for providers that do not train on prompts, unless retention is allowed", async () => {
    const denied = await firstRequest("completions", turn("vercel/openai/gpt-6.1-sol", VERCEL, { reasoning: "medium" }));
    vi.stubEnv("LLM_PROVIDER_DATA_RETENTION", "allow");
    const allowed = await firstRequest("completions", turn("vercel/openai/gpt-6.1-sol", VERCEL));

    expect(denied.body).toMatchObject({
      model: "openai/gpt-6.1-sol",
      reasoning: { effort: "medium" },
      providerOptions: { gateway: { disallowPromptTraining: true } },
    });
    expect(allowed.body).not.toHaveProperty("providerOptions");
  });

  it("cache an Anthropic model's last message only", async () => {
    const claude = await firstRequest("completions", turn("vercel/anthropic/claude-sonnet-5-5", VERCEL, { conversationId: "c" }));
    const gpt = await firstRequest("completions", turn("vercel/openai/gpt-6.1-sol", VERCEL, { conversationId: "c" }));

    expect(JSON.stringify(claude.body.messages)).toContain("cache_control");
    expect(JSON.stringify(gpt.body.messages)).not.toContain("cache_control");
  });

  it.each([
    ["https://gateway.example/v4/ai", "https://gateway.example/v1/chat/completions"],
    ["https://proxy.example/vercel/v3/ai/", "https://proxy.example/vercel/v1/chat/completions"],
  ])("use the configured gateway %s, and any path in front of its version", async (configured, sent) => {
    vi.stubEnv("VERCEL_AI_GATEWAY_BASE_URL", configured);

    await firstRequest("completions", turn("vercel/openai/gpt-6.1-sol", VERCEL));

    expect(originals[0]).toBe(sent);
  });
});

describe("OpenCode Go requests", () => {
  const GO = { "opencode-go": "oc-key-123456" };

  it("refuse a model whose protocol Mike does not speak, before anything is sent", async () => {
    const server = await provider((_request, res) => completionsAnswer(res, "never"));

    await expect(streamPi(turn("opencode-go/new-model", GO))).rejects.toThrow(
      "OpenCode Go model new-model requires a protocol Mike does not support yet.",
    );
    expect(server.requests).toHaveLength(0);
  });

  it("send no reasoning controls and the web's 16,384-token ceiling", async () => {
    const chat = await firstRequest("completions", turn("opencode-go/glm-5.2", GO, { reasoning: "high", conversationId: "c" }));
    const messages = await firstRequest("anthropic", turn("opencode-go/minimax-m3", GO, { reasoning: "high", conversationId: "c" }));

    expect(chat.body).toMatchObject({ max_tokens: 16_384 });
    expect(chat.body).not.toHaveProperty("reasoning_effort");
    expect(messages.body).toMatchObject({ max_tokens: 16_384 });
    expect(messages.body).not.toHaveProperty("thinking");
    expect(messages.headers["anthropic-beta"]).toBeUndefined();
    expect(messages.headers["x-opencode-session"]).toBeUndefined();
  });
});

describe("Azure OpenAI requests", () => {
  it("keep nothing on Azure's side, key the cache by conversation, and reason as the deployment name says", async () => {
    const reasoning = await firstRequest("responses", turn("azure/gpt-6.1-sol", AZURE, { reasoning: "high", conversationId: "conv-1" }));
    const plain = await firstRequest("responses", turn("azure/my-deploy", AZURE, { reasoning: "high", conversationId: "conv-1" }));

    expect(reasoning.body).toMatchObject({
      model: "gpt-6.1-sol",
      store: false,
      prompt_cache_key: "conv-1",
      reasoning: { effort: "high", summary: "detailed" },
      include: ["reasoning.encrypted_content"],
    });
    expect((reasoning.body.input as Array<{ role: string }>)[0].role).toBe("developer");
    expect(reasoning.headers["session-id"]).toBeUndefined();
    expect(plain.body).toMatchObject({ model: "my-deploy", store: false, prompt_cache_key: "conv-1" });
    expect(plain.body).not.toHaveProperty("reasoning");
    expect((plain.body.input as Array<{ role: string }>)[0].role).toBe("system");
  });

  it("leave storage to Azure's default when retention is allowed", async () => {
    vi.stubEnv("LLM_PROVIDER_DATA_RETENTION", "allow");

    const request = await firstRequest("responses", turn("azure/gpt-6.1-sol", AZURE));

    expect(request.body).not.toHaveProperty("store");
  });

  it("never take the endpoint, version or deployment from AZURE_OPENAI_* settings", async () => {
    vi.stubEnv("AZURE_OPENAI_BASE_URL", "https://elsewhere.openai.azure.com/openai/v1");
    vi.stubEnv("AZURE_OPENAI_API_VERSION", "2024-01-01");
    vi.stubEnv("AZURE_OPENAI_DEPLOYMENT_NAME_MAP", "gpt-6.1-sol=other");

    const request = await firstRequest("responses", turn("azure/gpt-6.1-sol", AZURE));

    expect(originals[0]).toBe("https://contoso.openai.azure.com/openai/v1/responses?api-version=v1");
    expect(request.body.model).toBe("gpt-6.1-sol");
  });
});

describe("Azure AI Foundry requests", () => {
  it("send Claude's reasoning as on Anthropic, with no Pi-only tools or query", async () => {
    const request = await firstRequest("anthropic", turn("azure-foundry/claude-opus-5-5", FOUNDRY, { reasoning: "high", tools: READ }));

    expect(request.body).toMatchObject({
      model: "claude-opus-5-5",
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: "high" },
      max_tokens: 128_000,
    });
    expect((request.body.tools as Array<{ name: string }>).map((tool) => tool.name)).toEqual(["read_document"]);
    expect(originals[0]).not.toContain("beta=true");
  });

  it("send other models without reasoning controls, the key both ways", async () => {
    const request = await firstRequest("completions", turn("azure-foundry/llama-4", FOUNDRY, { reasoning: "high" }));

    expect(request.headers.authorization).toBe("Bearer af-key-123456");
    expect(request.body).not.toHaveProperty("reasoning_effort");
    expect(request.body).not.toHaveProperty("store");
  });
});
