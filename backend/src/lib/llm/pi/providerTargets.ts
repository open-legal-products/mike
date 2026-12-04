// The Pi targets for the hosted providers beyond OpenAI and Anthropic, each
// matching its AI SDK adapter in providers.ts: endpoint, credentials,
// reasoning fields and the no-retention request fields (see
// NO_RETENTION_OPTIONS there). piParity.test.ts compares the two layers'
// requests.
import {
  azureClientTarget,
  azureCredentials,
  azureFoundryCredentials,
} from "../cloudProviders";
import {
  azureDeploymentName,
  azureFoundryDeploymentName,
  isAzureFoundryClaudeDeployment,
  isOpenCodeGoChatCompletionsModel,
  isOpenCodeGoMessagesModel,
  openCodeGoModelId,
  openRouterModelId,
  vercelModelId,
  xaiModelId,
} from "../models";
import {
  keyNotConfigured,
  keySourceFor,
  openCodeGoBaseUrl,
  openRouterBaseUrl,
  requiredKey,
  routerKey,
  unsupportedOpenCodeGoModel,
  vercelGatewayBaseUrl,
} from "../providerConfig";
import { providerDataRetentionAllowed, streamChunkTimeouts } from "../../runtimeConfig";
import type { Provider } from "../types";
import { MIKE_PROVIDERS } from "./load";
import {
  anthropicModel,
  compatibleModel,
  describedModel,
  keyHeaders,
  NO_AMBIENT_OPENAI_HEADERS,
  NO_SESSION_HEADERS,
  storeAsTheWebDoes,
  type TargetBuilder,
} from "./models";
import { isOpenAIReasoningModel, xaiEffort } from "./reasoning";
import { bedrockTarget, vertexTarget } from "./cloudTargets";

type Payload = Record<string, unknown>;
type WireMessage = { role?: string; content?: unknown };

const DEFAULTS = {
  replayReasoning: false,
  courtlistenerCitationReminder: false,
  tolerateTextToolCalls: false,
} as const;

/** The last user message's text marked as a prompt-cache breakpoint, as @ai-sdk/anthropic's cacheControl marks it. */
function withLastUserBreakpoint(payload: Payload): Payload {
  const messages = payload.messages as WireMessage[] | undefined;
  if (!messages) return payload;
  const index = messages.map((message) => message.role).lastIndexOf("user");
  if (index < 0) return payload;
  const message = messages[index];
  const parts: Array<Record<string, unknown>> =
    typeof message.content === "string"
      ? [{ type: "text", text: message.content }]
      : Array.isArray(message.content)
        ? [...(message.content as Array<Record<string, unknown>>)]
        : [];
  if (!parts.length) return payload;
  parts[parts.length - 1] = { ...parts[parts.length - 1], cache_control: { type: "ephemeral" } };
  const copy = [...messages];
  copy[index] = { ...message, content: parts };
  return { ...payload, messages: copy };
}

/**
 * Anthropic Messages requests to an endpoint that is not Anthropic's own:
 * the Anthropic SDK's beta path adds ?beta=true, which @ai-sdk/anthropic
 * does not send. `rewrite` maps the URL further where Pi's path differs.
 */
export function anthropicCompatibleTransport(
  rewrite: (url: URL) => URL = (url) => url,
): typeof fetch {
  return (input, init) => {
    const url = rewrite(new URL(input instanceof Request ? input.url : String(input)));
    url.searchParams.delete("beta");
    return globalThis.fetch(url, init);
  };
}

const geminiTarget: TargetBuilder = ({ model, apiKeys }) => ({
  ...DEFAULTS,
  provider: "gemini",
  label: "Gemini",
  modelId: model,
  keySource: keySourceFor(apiKeys, "gemini"),
  api: "google-generative-ai",
  model: describedModel(
    "google-generative-ai",
    MIKE_PROVIDERS.google,
    model,
    "https://generativelanguage.googleapis.com/v1beta",
  ),
  apiKey: requiredKey("Gemini", "GEMINI_API_KEY", apiKeys?.gemini),
  headers: {},
  // The Google SDK's client metadata, which @ai-sdk/google does not send.
  transport: (input, init) => {
    const headers = new Headers(init?.headers);
    headers.delete("x-goog-api-client");
    return globalThis.fetch(input, { ...init, headers });
  },
  supportsReasoning: true,
});

const mistralTarget: TargetBuilder = ({ model, apiKeys }) => ({
  ...DEFAULTS,
  provider: "mistral",
  label: "Mistral",
  modelId: model,
  keySource: keySourceFor(apiKeys, "mistral"),
  api: "mistral-conversations",
  model: describedModel("mistral-conversations", MIKE_PROVIDERS.mistral, model, "https://api.mistral.ai"),
  apiKey: requiredKey("Mistral", "MISTRAL_API_KEY", apiKeys?.mistral),
  headers: {},
  supportsReasoning: true,
  // Pi gives Mistral 60 s for response headers; the step's first-chunk
  // deadline is the one that applies, as on the web.
  requestOptions: { timeoutMs: streamChunkTimeouts().firstChunkMs + 5_000 },
});

/**
 * xAI's Responses API as @ai-sdk/xai calls it: reasoning.effort only, with
 * no summary; store:false and encrypted reasoning unless retention is
 * allowed, when neither is sent.
 */
const xaiTarget: TargetBuilder = ({ model, apiKeys }) => {
  const id = xaiModelId(model);
  const allowRetention = providerDataRetentionAllowed();
  return {
    ...DEFAULTS,
    provider: "xai",
    label: "xAI",
    modelId: model,
    keySource: keySourceFor(apiKeys, "xai"),
    api: "openai-responses",
    model: describedModel("openai-responses", MIKE_PROVIDERS.responses, id, "https://api.x.ai/v1", {
      reasoning: true,
    }),
    apiKey: requiredKey("xAI", "XAI_API_KEY", apiKeys?.xai),
    headers: { ...NO_AMBIENT_OPENAI_HEADERS, ...NO_SESSION_HEADERS },
    supportsReasoning: false,
    patchPayload: (payload, step) => {
      const { reasoning: _reasoning, store: _store, include: _include, prompt_cache_key: _key, ...rest } = payload;
      const effort = xaiEffort(id, step.request.reasoning ?? "none");
      // Pi gives a reasoning model's instructions the developer role;
      // @ai-sdk/xai sends them as system.
      const input = (rest.input as WireMessage[] | undefined)?.map((item) =>
        item.role === "developer" ? { ...item, role: "system" } : item,
      );
      return {
        ...rest,
        ...(input ? { input } : {}),
        ...(effort ? { reasoning: { effort } } : {}),
        ...(allowRetention ? {} : { store: false, include: ["reasoning.encrypted_content"] }),
      };
    },
  };
};

const STREAM_USAGE = { stream_options: { include_usage: true } };

/**
 * OpenRouter as @openrouter/ai-sdk-provider calls it: the level as
 * reasoning.effort ("none" when unset), upstreams that collect no data
 * unless retention is allowed, and the conversation's last message marked
 * for the prompt cache.
 */
const openRouterTarget: TargetBuilder = ({ model, apiKeys }) => {
  const key = routerKey("openrouter", apiKeys);
  const allowRetention = providerDataRetentionAllowed();
  const referer = process.env.FRONTEND_URL;
  return {
    ...DEFAULTS,
    provider: "openrouter",
    label: "OpenRouter",
    modelId: model,
    keySource: keySourceFor(apiKeys, "openrouter"),
    api: "openai-completions",
    model: compatibleModel({ id: openRouterModelId(model), baseUrl: openRouterBaseUrl() }),
    apiKey: key,
    headers: {
      ...NO_AMBIENT_OPENAI_HEADERS,
      "X-OpenRouter-Title": "Mike",
      ...(referer ? { "HTTP-Referer": referer } : {}),
    },
    supportsReasoning: false,
    patchPayload: (payload, step) => ({
      ...(step.sessionId ? withLastUserBreakpoint(payload) : payload),
      ...STREAM_USAGE,
      // The web's one-shot completion sends OpenRouter no level: its adapter
      // reads the level only from the turn's own provider options.
      ...(step.request.oneShot ? {} : { reasoning: { effort: step.request.reasoning ?? "none" } }),
      ...(allowRetention ? {} : { provider: { data_collection: "deny" } }),
    }),
  };
};

/**
 * The gateway options the web's gateway model sends: no prompt training
 * unless retention is allowed, and the conversation as OpenAI's and Azure's
 * prompt cache key, which the gateway passes to those providers.
 */
function gatewayOptions(allowRetention: boolean, sessionId: string | undefined): Payload {
  const providerOptions = {
    ...(allowRetention ? {} : { gateway: { disallowPromptTraining: true } }),
    ...(sessionId
      ? { openai: { promptCacheKey: sessionId }, azure: { promptCacheKey: sessionId } }
      : {}),
  };
  return Object.keys(providerOptions).length ? { providerOptions } : {};
}

/**
 * The Vercel AI Gateway's OpenAI-compatible Chat Completions endpoint. The
 * web's gateway.chat() speaks the gateway's own protocol, which Pi has no
 * API for; Chat Completions is the gateway's documented surface for every
 * model and takes the same gateway options (providerOptions.gateway).
 */
const vercelTarget: TargetBuilder = ({ model, apiKeys }) => {
  const key = routerKey("vercel", apiKeys);
  const configured = vercelGatewayBaseUrl();
  const allowRetention = providerDataRetentionAllowed();
  const id = vercelModelId(model);
  return {
    ...DEFAULTS,
    provider: "vercel",
    label: "Vercel AI Gateway",
    modelId: model,
    keySource: keySourceFor(apiKeys, "vercel"),
    api: "openai-completions",
    model: compatibleModel({
      id,
      // The web sends the gateway's own protocol to the configured URL,
      // /v4/ai by default; Chat Completions is /v1 beside it, under the
      // same host and any path a proxy in front of the gateway adds.
      baseUrl: `${configured ? configured.replace(/\/v\d+\/ai$/, "") : "https://ai-gateway.vercel.sh"}/v1`,
    }),
    apiKey: key,
    headers: { ...NO_AMBIENT_OPENAI_HEADERS },
    supportsReasoning: false,
    patchPayload: (payload, step) => ({
      // The gateway documents cache_control on messages for Anthropic models.
      ...(step.sessionId && id.startsWith("anthropic/") ? withLastUserBreakpoint(payload) : payload),
      ...STREAM_USAGE,
      reasoning: { effort: step.request.reasoning ?? "none" },
      ...gatewayOptions(allowRetention, step.sessionId),
    }),
  };
};

/**
 * OpenCode Go: Messages models (MiniMax, Qwen) through an Anthropic-style
 * endpoint and Chat Completions models (GLM, Kimi, DeepSeek, ...) through
 * an OpenAI-style one, both without reasoning controls, as on the web.
 */
const openCodeGoTarget: TargetBuilder = ({ model, apiKeys }) => {
  const base = openCodeGoBaseUrl();
  const common = {
    ...DEFAULTS,
    provider: "opencode-go" as const,
    label: "OpenCode Go",
    modelId: model,
    supportsReasoning: false,
    reasoningControls: false as const,
  };
  if (isOpenCodeGoMessagesModel(model)) {
    const apiKey = routerKey("opencode-go", apiKeys);
    // Pi appends /v1/messages to its base URL; the AI SDK appends /messages
    // to OPENCODE_GO_BASE_URL.
    const piBase = new URL(base).origin + "/mike-opencode-go";
    return {
      ...common,
      keySource: keySourceFor(apiKeys, "opencode-go"),
      api: "anthropic-messages",
      model: {
        ...describedModel("anthropic-messages", MIKE_PROVIDERS.anthropic, openCodeGoModelId(model), piBase),
        maxTokens: 16_384,
      },
      apiKey,
      // Its betas are Anthropic's, for Claude; the AI SDK sends none here.
      headers: { "anthropic-beta": null },
      transport: anthropicCompatibleTransport((url) =>
        new URL(`${base}${url.pathname.replace(/^\/mike-opencode-go\/v1/, "")}${url.search}`),
      ),
      sourceCachePoint: "anthropic",
    };
  }
  if (!isOpenCodeGoChatCompletionsModel(model)) throw unsupportedOpenCodeGoModel(model);
  return {
    ...common,
    keySource: keySourceFor(apiKeys, "opencode-go"),
    api: "openai-completions",
    model: compatibleModel({ id: openCodeGoModelId(model), baseUrl: base }),
    ...keyHeaders(routerKey("opencode-go", apiKeys)),
  };
};

/**
 * Azure OpenAI's v1 Responses API on the configured resource. The base URL,
 * API version and deployment are passed explicitly, so Pi never reads
 * AZURE_OPENAI_* from the environment. Reasoning, and the developer role,
 * follow the deployment name as @ai-sdk/azure infers them.
 */
const azureTarget: TargetBuilder = ({ model, apiKeys }) => {
  const credentials = azureCredentials(apiKeys);
  if (!credentials) {
    throw keyNotConfigured(
      "Azure OpenAI",
      "Set AZURE_API_KEY and AZURE_OPENAI_ENDPOINT, or the user adds a key and endpoint.",
    );
  }
  const deployment = azureDeploymentName(model);
  const reasoning = isOpenAIReasoningModel(deployment);
  return {
    ...DEFAULTS,
    provider: "azure",
    label: "Azure OpenAI",
    modelId: model,
    keySource: keySourceFor(apiKeys, "azure"),
    api: "azure-openai-responses",
    model: describedModel("azure-openai-responses", MIKE_PROVIDERS.azure, deployment, "", {
      reasoning,
      contextWindow: 400_000,
      maxTokens: 128_000,
    }),
    apiKey: credentials.apiKey,
    headers: { ...NO_AMBIENT_OPENAI_HEADERS, ...NO_SESSION_HEADERS },
    sendSessionId: true,
    requestOptions: {
      azureBaseUrl: `${azureClientTarget(credentials.endpoint).baseURL}/v1`,
      azureApiVersion: "v1",
      azureDeploymentName: deployment,
    },
    supportsReasoning: reasoning,
    courtlistenerCitationReminder: true,
    patchPayload: storeAsTheWebDoes(),
  };
};

const azureFoundryTarget: TargetBuilder = ({ pi, model, apiKeys }) => {
  const credentials = azureFoundryCredentials(apiKeys);
  if (!credentials) {
    throw keyNotConfigured(
      "Azure AI Foundry",
      "Set AZURE_FOUNDRY_API_KEY and AZURE_FOUNDRY_ENDPOINT, or the user adds a key and endpoint.",
    );
  }
  const deployment = azureFoundryDeploymentName(model);
  const common = {
    ...DEFAULTS,
    provider: "azure-foundry" as const,
    label: "Azure AI Foundry",
    modelId: model,
    keySource: keySourceFor(apiKeys, "azure-foundry"),
  };
  if (isAzureFoundryClaudeDeployment(model)) {
    return {
      ...common,
      api: "anthropic-messages",
      model: anthropicModel(pi, deployment, `${credentials.endpoint}/anthropic`),
      apiKey: credentials.apiKey,
      headers: {},
      transport: anthropicCompatibleTransport(),
      supportsReasoning: true,
      sourceCachePoint: "anthropic",
    };
  }
  return {
    ...common,
    api: "openai-completions",
    model: compatibleModel({ id: deployment, baseUrl: `${credentials.endpoint}/openai/v1` }),
    apiKey: credentials.apiKey,
    // The v1 endpoint takes the key as a bearer token or as Azure's own
    // header; both are sent, as on the web.
    headers: { ...NO_AMBIENT_OPENAI_HEADERS, "api-key": credentials.apiKey },
    supportsReasoning: false,
    reasoningControls: false,
  };
};

export const PROVIDER_TARGETS: Record<
  Exclude<Provider, "openai" | "claude" | "custom" | "openai-compatible" | "ollama">,
  TargetBuilder
> = {
  gemini: geminiTarget,
  mistral: mistralTarget,
  xai: xaiTarget,
  openrouter: openRouterTarget,
  vercel: vercelTarget,
  "opencode-go": openCodeGoTarget,
  azure: azureTarget,
  "azure-foundry": azureFoundryTarget,
  vertex: vertexTarget,
  bedrock: bedrockTarget,
};
