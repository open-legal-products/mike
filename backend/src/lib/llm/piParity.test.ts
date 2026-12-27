/**
 * The desktop model layer (Pi) against the web's (the AI SDK), request for
 * request: the same turn goes through both to a provider on 127.0.0.1, and
 * the fields that carry a promise or a behaviour must match: where the
 * request goes and with which key, the model, reasoning, and what the
 * provider may keep. Fields either layer adds for its own SDK are not
 * compared.
 */
import type { ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./vertexAuth", () => ({
  vertexAuthClient: vi.fn(async () => ({
    getAccessToken: async () => ({ token: "ya29.service-account-token" }),
    getRequestHeaders: async () => new Headers({ authorization: "Bearer ya29.service-account-token" }),
  })),
}));

// The custom endpoint's egress guard resolves the host itself; here every
// request goes to the loopback through the stubbed fetch.
vi.mock("../mcp/client", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  guardedFetch: (input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init),
}));

import {
  anthropicAnswer,
  completionsAnswer,
  googleAnswer,
  responsesAnswer,
  startLoopbackProvider,
  type LoopbackProvider,
  type LoopbackRequest,
} from "./__tests__/loopbackProvider";
import { completePiText, streamPi } from "./pi/index";
import { normalizeReasoningLevelForModel } from "./models";
import { completeWithProvider, streamWithProvider } from "./providers";
import { resetModelRegistryCache } from "./registry";
import type { ReasoningLevel, StreamChatParams, UserApiKeys } from "./types";

const servers: LoopbackProvider[] = [];
const realFetch = globalThis.fetch;

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetModelRegistryCache();
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

type Seen = { url: string; request: LoopbackRequest };

/**
 * Every request, whatever its URL, answered by the loopback in the wire
 * format its path asks for. Only the requests are compared: an answer one
 * layer's parser rejects does not matter here.
 */
async function provider(): Promise<Seen[]> {
  const server = await startLoopbackProvider((request, res: ServerResponse) => {
    if (request.url.includes("GenerateContent")) return googleAnswer(res, "ok");
    if (request.url.includes("/responses")) return responsesAnswer(res, "ok");
    if (request.url.includes("/messages") || request.url.includes("RawPredict")) return anthropicAnswer(res, "ok");
    return completionsAnswer(res, "ok");
  });
  servers.push(server);
  const urls: string[] = [];
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    urls.push(url.href);
    return realFetch(`${server.url}${url.pathname}${url.search}`, init);
  });
  return new Proxy([] as Seen[], {
    get: (_target, key) => {
      const seen = server.requests.map((request, index) => ({ url: urls[index], request }));
      return Reflect.get(seen, key);
    },
  });
}

/**
 * Headers either layer's HTTP client sets for itself, which promise nothing
 * to the provider: the transport's own, and each SDK's user agent.
 */
const TRANSPORT_HEADERS = new Set([
  "accept",
  "accept-encoding",
  "accept-language",
  "connection",
  "content-length",
  "content-type",
  "host",
  "sec-fetch-mode",
  "user-agent",
]);

/**
 * The fields both layers must agree on. With retention allowed the web sends
 * no include while Pi still asks for encrypted reasoning, which keeps its
 * reasoning replay self-contained and promises nothing more.
 */
function promises({ url, request }: Seen, retentionAllowed = false) {
  const body = request.body;
  const config = body.generationConfig as Record<string, unknown> | undefined;
  const input = body.input as Array<{ role?: string }> | undefined;
  return {
    // Pi streams one-shot completions too, where the web asks for the
    // whole answer; which of a provider's two endpoints is not compared.
    url: url
      .replace(/[?&]beta=true/, "")
      .replace(/:streamGenerateContent\?alt=sse$/, ":generateContent")
      .replace(/:streamRawPredict$/, ":rawPredict"),
    headers: Object.fromEntries(
      Object.entries(request.headers).filter(([name]) => !TRANSPORT_HEADERS.has(name)),
    ),
    model: body.model,
    // Gemini
    thinkingConfig: config?.thinkingConfig,
    // Chat Completions
    reasoning_effort: body.reasoning_effort,
    reasoning: body.reasoning,
    provider: body.provider,
    // Output ceilings, per API
    max_tokens: body.max_tokens,
    max_completion_tokens: body.max_completion_tokens,
    max_output_tokens: body.max_output_tokens,
    maxOutputTokens: config?.maxOutputTokens,
    // Responses
    store: body.store,
    include: retentionAllowed ? undefined : body.include,
    prompt_cache_key: body.prompt_cache_key,
    instructionsRole: input?.[0]?.role,
    // Anthropic Messages
    thinkingType: (body.thinking as { type?: string } | undefined)?.type,
    output_config: body.output_config,
    anthropic_version: body.anthropic_version,
  };
}

const SERVICE_ACCOUNT = JSON.stringify({
  type: "service_account",
  project_id: "my-project",
  client_email: "mike@my-project.iam.gserviceaccount.com",
  private_key: "-----BEGIN PRIVATE KEY-----\nnot-a-real-key\n-----END PRIVATE KEY-----\n",
});

const AZURE = { azure: "az-key-123456", providerSettings: { azure: { endpoint: "contoso" } } };
const FOUNDRY = {
  "azure-foundry": "af-key-123456",
  providerSettings: { "azure-foundry": { endpoint: "https://res.services.ai.azure.com" } },
};
const VERTEX = { vertex: SERVICE_ACCOUNT, providerSettings: { vertex: { location: "europe-west4" } } };

const CUSTOM = { custom: "ck-123456789", providerSettings: { custom: { baseUrl: "https://llm.example.com/v1" } } };

/** Every provider the desktop app offers. */
const CASES: Array<[string, UserApiKeys, ReasoningLevel]> = [
  ["gpt-6.1-sol", { openai: "sk-openai-123456" }, "medium"],
  ["claude-opus-5-5", { claude: "sk-ant-123456" }, "high"],
  ["claude-sonnet-5-5", { claude: "sk-ant-123456" }, "none"],
  ["gemini-3.8-flash", { gemini: "g-key-123456" }, "low"],
  ["gemini-3.8-flash", { gemini: "g-key-123456" }, "high"],
  ["gemini-2.5-pro", { gemini: "g-key-123456" }, "medium"],
  ["mistral-large-4", { mistral: "m-key-123456" }, "medium"],
  ["mistral-medium-3-5", { mistral: "m-key-123456" }, "high"],
  ["mistral-small-2603", { mistral: "m-key-123456" }, "none"],
  ["xai/grok-4.3", { xai: "x-key-123456" }, "none"],
  ["xai/grok-4.3", { xai: "x-key-123456" }, "high"],
  ["xai/grok-4.20-reasoning", { xai: "x-key-123456" }, "high"],
  ["openrouter/openai/gpt-6.1-sol", { openrouter: "or-key-123456" }, "high"],
  ["openrouter/anthropic/claude-sonnet-5-5", { openrouter: "or-key-123456" }, "none"],
  ["opencode-go/glm-5.2", { "opencode-go": "oc-key-123456" }, "high"],
  ["opencode-go/minimax-m3", { "opencode-go": "oc-key-123456" }, "high"],
  ["azure/gpt-6.1-sol", AZURE, "high"],
  ["azure/my-deploy", AZURE, "high"],
  ["azure-foundry/claude-opus-5-5", FOUNDRY, "high"],
  ["azure-foundry/llama-4", FOUNDRY, "high"],
  ["vertex/gemini-3.8-flash", VERTEX, "high"],
  ["vertex/claude-sonnet-5-5@20260101", VERTEX, "high"],
  ["vertex/meta/llama-4-maverick-17b-128e-instruct-maas", VERTEX, "none"],
  ["custom/my-model", CUSTOM, "none"],
  ["declared-model", {}, "none"],
  ["ollama/llama4", {}, "none"],
];

beforeEach(() => {
  vi.stubEnv(
    "MIKE_MODEL_CONFIG_JSON",
    JSON.stringify({
      models: [
        {
          id: "declared-model",
          provider: "openai-compatible",
          location: "cloud",
          baseUrl: "https://llm.example.com/v1",
          apiKey: "declared-key-123456",
        },
      ],
    }),
  );
  resetModelRegistryCache();
});

const turn = (model: string, apiKeys: UserApiKeys, reasoning: ReasoningLevel): StreamChatParams => ({
  model,
  systemPrompt: "S",
  messages: [{ role: "user", content: "hi" }],
  apiKeys,
  reasoning,
  conversationId: "conv-1",
});

describe.each([
  ["provider data retention denied", undefined],
  ["provider data retention allowed", "allow"],
])("with %s", (_name, retention) => {
  it.each(CASES)("%s at %s sends what the web sends", async (model, apiKeys, reasoning) => {
    if (retention) vi.stubEnv("LLM_PROVIDER_DATA_RETENTION", retention);
    const seen = await provider();

    await streamWithProvider(turn(model, apiKeys, reasoning)).catch(() => undefined);
    // streamWithProvider fits the level to the model for either layer.
    const fitted = normalizeReasoningLevelForModel(model, reasoning);
    await streamPi(turn(model, apiKeys, fitted ?? reasoning)).catch(() => undefined);

    expect(seen).toHaveLength(2);
    expect(promises(seen[1], Boolean(retention))).toEqual(promises(seen[0], Boolean(retention)));
  });
});

it.each(CASES.filter(([model], index) => CASES.findIndex(([other]) => other === model) === index))(
  "%s: a one-shot completion sends what the web sends",
  async (model, apiKeys) => {
    const seen = await provider();

    const params = { model, systemPrompt: "S", user: "u", maxTokens: 64, apiKeys };
    await completeWithProvider(params).catch(() => undefined);
    await completePiText(params).catch(() => undefined);

    expect(seen).toHaveLength(2);
    expect(promises(seen[1])).toEqual(promises(seen[0]));
    // Nothing reads a one-shot call's cache, so neither layer pays to write one.
    expect(cacheMarks(seen[1].request.body)).toEqual([]);
    expect(cacheMarks(seen[0].request.body)).toEqual([]);
  },
);

/** Where a request body asks for a prompt-cache write. */
function cacheMarks(value: unknown, path = ""): string[] {
  if (Array.isArray(value)) return value.flatMap((item, index) => cacheMarks(item, `${path}[${index}]`));
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, item]) =>
    key === "cache_control" || key === "cachePoint" ? [`${path}.${key}`] : cacheMarks(item, `${path}.${key}`),
  );
}

const CONVERSATION = "conv-private-0f3a9c";

/** Endpoints whose host Pi's clients key session headers and cache keys on. */
const SESSION_CASES: Array<[string, string, UserApiKeys, Record<string, string>?]> = [
  ["OpenAI", "gpt-6.1-sol", { openai: "sk-openai-123456" }],
  ["Azure OpenAI", "azure/gpt-6.1-sol", AZURE],
  ["Claude", "claude-sonnet-5-5", { claude: "sk-ant-123456" }],
  ["Claude through ANTHROPIC_BASE_URL at OpenRouter", "claude-sonnet-5-5", { claude: "sk-ant-123456" }, { ANTHROPIC_BASE_URL: "https://openrouter.ai/api/v1" }],
  ["a declared model at OpenRouter", "declared-openrouter", {}],
  ["a declared model at OpenAI", "declared-openai", {}],
  ["a declared model at OpenCode", "declared-opencode", {}],
  ["a custom endpoint at OpenRouter", "custom/anthropic/claude-sonnet-5-5", { custom: "ck-123456789", providerSettings: { custom: { baseUrl: "https://openrouter.ai/api/v1" } } }],
  ["Ollama at OpenRouter", "ollama/llama4", {}, { OLLAMA_BASE_URL: "https://openrouter.ai/api/v1" }],
  ["OpenRouter", "openrouter/anthropic/claude-sonnet-5-5", { openrouter: "or-key-123456" }],
  ["OpenCode Go", "opencode-go/glm-5.2", { "opencode-go": "oc-key-123456" }],
  ["OpenCode Go Messages", "opencode-go/minimax-m3", { "opencode-go": "oc-key-123456" }],
  ["xAI", "xai/grok-4.3", { xai: "x-key-123456" }],
  ["Mistral", "mistral-large-4", { mistral: "m-key-123456" }],
  ["Gemini", "gemini-3.8-flash", { gemini: "g-key-123456" }],
  ["Azure AI Foundry", "azure-foundry/llama-4", FOUNDRY],
  ["Azure AI Foundry Claude", "azure-foundry/claude-opus-5-5", FOUNDRY],
  ["Vertex", "vertex/gemini-3.8-flash", VERTEX],
];

const declaredAt = (id: string, baseUrl: string, apiModel: string) => ({
  id,
  provider: "openai-compatible",
  location: "cloud",
  baseUrl,
  apiModel,
  apiKey: "declared-key-123456",
});

it.each(SESSION_CASES)("%s gets the conversation id only where the web sends it", async (_name, model, apiKeys, env = {}) => {
  vi.stubEnv(
    "MIKE_MODEL_CONFIG_JSON",
    JSON.stringify({
      models: [
        declaredAt("declared-openrouter", "https://openrouter.ai/api/v1", "anthropic/claude-sonnet-5-5"),
        declaredAt("declared-openai", "https://api.openai.com/v1", "gpt-6.1-sol"),
        declaredAt("declared-opencode", "https://opencode.ai/zen/v1", "glm-5.2"),
      ],
    }),
  );
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  resetModelRegistryCache();
  const seen = await provider();
  const params = { ...turn(model, apiKeys, "none"), conversationId: CONVERSATION };

  await streamWithProvider(params).catch(() => undefined);
  await streamPi(params).catch(() => undefined);

  expect(seen).toHaveLength(2);
  const carries = ({ request }: Seen) =>
    Object.entries(request.headers).filter(([, value]) => String(value).includes(CONVERSATION)).map(([name]) => name)
      .concat(JSON.stringify(request.body).includes(CONVERSATION) ? ["body"] : []);
  expect(carries(seen[1])).toEqual(carries(seen[0]));
});

/** The provider's own search tools in a request: whatever is not a function. */
const serverTools = (request: LoopbackRequest) =>
  ((request.body.tools as Array<Record<string, unknown>> | undefined) ?? []).filter(
    (tool) => tool.type !== "function" && !("input_schema" in tool),
  );

/** Every provider the web gives its own search, at the levels above. */
const SEARCH_CASES = CASES.filter(([model]) => /^(gpt-|claude-)/.test(model));

describe.each([
  ["provider data retention denied", undefined],
  ["provider data retention allowed", "allow"],
])("with the provider's web search and %s", (_name, retention) => {
  it.each(SEARCH_CASES)("%s at %s asks for the search as the web does", async (model, apiKeys, reasoning) => {
    if (retention) vi.stubEnv("LLM_PROVIDER_DATA_RETENTION", retention);
    const seen = await provider();
    const searching = { ...turn(model, apiKeys, reasoning), providerWebSearch: { maxSearches: 4 } };

    await streamWithProvider(searching).catch(() => undefined);
    const fitted = normalizeReasoningLevelForModel(model, reasoning);
    await streamPi({ ...searching, reasoning: fitted ?? reasoning }).catch(() => undefined);

    expect(seen).toHaveLength(2);
    expect(serverTools(seen[1].request)).toEqual(serverTools(seen[0].request));
    expect(serverTools(seen[1].request)).toHaveLength(1);
    expect(promises(seen[1], Boolean(retention))).toEqual(promises(seen[0], Boolean(retention)));
  });
});
