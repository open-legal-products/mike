/**
 * The desktop model layer (Pi) against the web's (the AI SDK), request for
 * request: the same turn goes through both to a provider on 127.0.0.1, and
 * the fields that carry a promise or a behaviour must match: where the
 * request goes and with which key, the model, reasoning, and what the
 * provider may keep. Fields either layer adds for its own SDK are not
 * compared.
 */
import type { ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./vertexAuth", () => ({
  vertexAuthClient: vi.fn(async () => ({
    getAccessToken: async () => ({ token: "ya29.service-account-token" }),
    getRequestHeaders: async () => new Headers({ authorization: "Bearer ya29.service-account-token" }),
  })),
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

const AUTH_HEADERS = ["authorization", "x-api-key", "api-key", "x-goog-api-key"];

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
    url: url.replace(/[?&]beta=true/, ""),
    auth: Object.fromEntries(AUTH_HEADERS.filter((name) => request.headers[name]).map((name) => [name, request.headers[name]])),
    model: body.model,
    // Gemini
    thinkingConfig: config?.thinkingConfig,
    // Chat Completions
    reasoning_effort: body.reasoning_effort,
    reasoning: body.reasoning,
    provider: body.provider,
    max_tokens: body.max_tokens,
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

const CASES: Array<[string, UserApiKeys, ReasoningLevel]> = [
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
];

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

it("a one-shot completion sends what the web sends", async () => {
  const seen = await provider();

  const params = { model: "azure/gpt-6.1-sol", user: "u", apiKeys: AZURE };
  await completeWithProvider(params).catch(() => undefined);
  await completePiText(params).catch(() => undefined);

  expect(promises(seen[1])).toEqual(promises(seen[0]));
});
