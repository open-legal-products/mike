import type { AiSdkAdapterConfig } from "./aiSdk";
import {
  azureClientTarget,
  azureCredentials,
  azureFoundryCredentials,
  bedrockCredentials,
  bedrockServiceUrl,
  customEndpointCredentials,
  vertexCredentials,
} from "./cloudProviders";
import { ProviderConfigurationError, providerFailureResponse, type ProviderKeySource } from "./providerErrors";
import {
  configuredModelKeySource,
  configuredModelOrThrow,
  keyNotConfigured,
  keySourceFor,
  ollamaAuthHeaders,
  ollamaBaseUrl,
  ollamaModelName,
  requiredKey,
  usableProviderFor,
  withCustomEndpointGuard,
} from "./providerConfig";
import {
  azureDeploymentName,
  azureFoundryDeploymentName,
  bedrockModelId,
  customEndpointModelId,
  isAzureFoundryClaudeDeployment,
  isOpenCodeGoChatCompletionsModel,
  isOpenCodeGoMessagesModel,
  normalizeReasoningLevelForModel,
  openCodeGoModelId,
  openRouterModelId,
  providerForModel,
  vercelModelId,
  vertexModelId,
  vertexModelProtocol,
  xaiModelId,
} from "./models";
import { apiKeyForConfiguredModel, tolerateTextToolCalls } from "./registry";
import type {
  CompleteProviderParams,
  Provider,
  ReasoningLevel,
  StreamChatParams,
  StreamChatResult,
  UserApiKeys,
} from "./types";
import { REASONING_LEVELS } from "./types";
import { vertexAuthClient } from "./vertexAuth";
import { isDesktopBackend } from "../desktop";
import { providerDataRetentionAllowed } from "../runtimeConfig";

export { ollamaAuthHeaders } from "./providerConfig";

const OPENROUTER_BASE_URL =
  process.env.OPENROUTER_BASE_URL?.trim().replace(/\/+$/, "") ||
  "https://openrouter.ai/api/v1";
const OPENCODE_GO_BASE_URL =
  process.env.OPENCODE_GO_BASE_URL?.trim().replace(/\/+$/, "") ||
  "https://opencode.ai/zen/go/v1";
const VERCEL_GATEWAY_BASE_URL =
  process.env.VERCEL_AI_GATEWAY_BASE_URL?.trim().replace(/\/+$/, "");

type RouterProvider = Extract<
  Provider,
  "openrouter" | "vercel" | "opencode-go"
>;

const ROUTER_LABELS: Record<RouterProvider, string> = {
  openrouter: "OpenRouter",
  vercel: "Vercel AI Gateway",
  "opencode-go": "OpenCode Go",
};

const ROUTER_KEY_ENV_HINTS: Record<RouterProvider, string> = {
  openrouter: "OPENROUTER_API_KEY",
  vercel: "AI_GATEWAY_API_KEY",
  "opencode-go": "OPENCODE_API_KEY",
};

// The AI SDK layer loads only when a request takes it, so the desktop app's
// Pi layer never loads an AI SDK module.
const aiSdkLayer = () => import("./aiSdk.js");

const aiSdkFetch: typeof fetch = async (input, init) =>
  (await aiSdkLayer()).aiSdkFetch(input, init);

async function customEndpointFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const { aiSdkFetch } = await aiSdkLayer();
  return withCustomEndpointGuard((guarded) => aiSdkFetch(input, init, guarded));
}

async function withLocalModelTolerance(
  model: Exclude<AiSdkAdapterConfig["model"], string>,
): Promise<AiSdkAdapterConfig["model"]> {
  const [{ wrapLanguageModel }, { localModelToleranceMiddleware }] = await Promise.all([
    import("ai"),
    import("./localModelMiddleware.js"),
  ]);
  return wrapLanguageModel({ model, middleware: localModelToleranceMiddleware() });
}

/**
 * Per-request settings asking a provider not to keep, or train on, what Mike
 * sends it: lawyers' prompts and document text. Only providers whose API has
 * such a request field are listed; for the others (Anthropic, Gemini,
 * Vertex, Bedrock, Mistral) retention is set by the account's terms, not by
 * the request. LLM_PROVIDER_DATA_RETENTION=allow sends none of these.
 *
 * - OpenAI, Azure OpenAI and xAI Responses APIs store every response unless
 *   told not to. With store=false the SDKs ask for reasoning encrypted and
 *   hand it back inline on the next tool step instead of by stored id.
 * - OpenRouter routes only to upstreams that do not collect user data, and
 *   the Vercel AI Gateway only to providers that do not train on prompts;
 *   either can leave a model with no eligible upstream.
 */
const NO_RETENTION_OPTIONS: Partial<
  Record<Provider, AiSdkAdapterConfig["requestProviderOptions"]>
> = {
  openai: { openai: { store: false } },
  azure: { azure: { store: false } },
  xai: { xai: { store: false } },
  openrouter: { openrouter: { provider: { data_collection: "deny" } } },
  vercel: { gateway: { disallowPromptTraining: true } },
};

function noRetentionOptions(
  provider: Provider,
): AiSdkAdapterConfig["requestProviderOptions"] {
  return providerDataRetentionAllowed()
    ? undefined
    : NO_RETENTION_OPTIONS[provider];
}

function routerEnvironmentKey(provider: RouterProvider): string | undefined {
  if (provider === "vercel") {
    return (
      process.env.AI_GATEWAY_API_KEY?.trim() ||
      process.env.VERCEL_AI_GATEWAY_API_KEY?.trim()
    );
  }
  if (provider === "opencode-go") return process.env.OPENCODE_API_KEY?.trim();
  return process.env.OPENROUTER_API_KEY?.trim();
}

function routerUserKey(
  provider: RouterProvider,
  apiKeys?: UserApiKeys,
): string | null | undefined {
  if (provider === "vercel") return apiKeys?.vercel;
  if (provider === "opencode-go") return apiKeys?.["opencode-go"];
  return apiKeys?.openrouter;
}

function routerKey(provider: RouterProvider, apiKeys?: UserApiKeys): string {
  const key =
    routerUserKey(provider, apiKeys)?.trim() || routerEnvironmentKey(provider);
  if (!key) {
    throw keyNotConfigured(ROUTER_LABELS[provider], `Set ${ROUTER_KEY_ENV_HINTS[provider]}.`);
  }
  return key;
}

async function createAnthropicAdapter(args: {
  provider: Extract<Provider, "claude" | "opencode-go" | "azure-foundry">;
  label: string;
  model: string;
  apiKey: string;
  keySource: ProviderKeySource;
  baseURL?: string;
  supportsReasoning: boolean;
}): Promise<AiSdkAdapterConfig> {
  const { createAnthropic } = await import("@ai-sdk/anthropic");
  const anthropic = createAnthropic({
    apiKey: args.apiKey,
    baseURL: args.baseURL,
    name: `${args.provider}.messages`,
    fetch: aiSdkFetch,
  });
  return {
    provider: args.provider,
    label: args.label,
    model: anthropic(args.model),
    modelId: args.model,
    anthropicCachePoint: true,
    keySource: args.keySource,
    supportsReasoning: args.supportsReasoning,
    // Only Anthropic itself runs the search; compatible gateways do not.
    ...(args.provider === "claude"
      ? {
          webSearchTool: ({ maxUses }: { maxUses: number }) =>
            anthropic.tools.webSearch_20250305({ maxUses }),
        }
      : {}),
  };
}

async function createRouterAdapter(
  provider: RouterProvider,
  model: string,
  apiKeys?: UserApiKeys,
): Promise<AiSdkAdapterConfig> {
  if (provider === "opencode-go" && !isOpenCodeGoChatCompletionsModel(model)) {
    throw unsupportedOpenCodeGoModel(model);
  }
  const key = routerKey(provider, apiKeys);
  const keySource = keySourceFor(apiKeys, provider);

  if (provider === "openrouter") {
    const { createOpenRouter } = await import("@openrouter/ai-sdk-provider");
    const openrouter = createOpenRouter({
      apiKey: key,
      baseURL: OPENROUTER_BASE_URL,
      compatibility: "strict",
      appName: "Mike",
      appUrl: process.env.FRONTEND_URL,
      fetch: aiSdkFetch,
    });
    return {
      provider,
      label: ROUTER_LABELS[provider],
      model: openrouter.chat(openRouterModelId(model)),
      modelId: model,
      keySource,
    };
  }

  if (provider === "vercel") {
    const { createGateway } = await import("ai");
    const gateway = createGateway({
      apiKey: key,
      ...(VERCEL_GATEWAY_BASE_URL ? { baseURL: VERCEL_GATEWAY_BASE_URL } : {}),
      fetch: aiSdkFetch,
    });
    return {
      provider,
      label: ROUTER_LABELS[provider],
      model: gateway.chat(vercelModelId(model)),
      modelId: model,
      keySource,
    };
  }

  const { createOpenAICompatible } = await import("@ai-sdk/openai-compatible");
  const openCodeGo = createOpenAICompatible({
    name: "opencodeGo",
    apiKey: key,
    baseURL: OPENCODE_GO_BASE_URL,
    fetch: aiSdkFetch,
  });
  return {
    provider,
    label: ROUTER_LABELS[provider],
    model: openCodeGo(openCodeGoModelId(model)),
    modelId: model,
    keySource,
    supportsReasoning: false,
  };
}

/**
 * Bedrock's prompt caching takes an explicit cache point, which most Bedrock
 * models reject, so it is only sent to Claude. Claude ids appear bare
 * ("anthropic.claude-…"), behind a cross-region profile prefix
 * ("us.anthropic.claude-…") or inside an inference-profile ARN.
 */
export function bedrockModelSupportsCachePoint(modelId: string): boolean {
  return /(?:^|[./])anthropic\.claude-/.test(modelId);
}

async function createBedrockAdapter(
  model: string,
  apiKeys?: UserApiKeys,
): Promise<AiSdkAdapterConfig> {
  const credentials = bedrockCredentials(apiKeys);
  if (!credentials) {
    throw keyNotConfigured(
      "Amazon Bedrock",
      "Set AWS_BEARER_TOKEN_BEDROCK and BEDROCK_AWS_REGION, or the user adds a key and region.",
    );
  }
  const { createAmazonBedrock } = await import("@ai-sdk/amazon-bedrock");
  // An explicit apiKey makes the SDK use bearer auth and never fall back to
  // ambient AWS credentials (which a deployment may hold for S3 storage).
  const bedrock = createAmazonBedrock({
    apiKey: credentials.apiKey,
    region: credentials.region,
    // Explicit, or the SDK prefers AWS_ENDPOINT_URL_BEDROCK_RUNTIME /
    // AWS_ENDPOINT_URL from the environment and sends the key there.
    baseURL: bedrockServiceUrl("bedrock-runtime", credentials.region),
    fetch: aiSdkFetch,
  });
  const upstreamId = bedrockModelId(model);
  const isClaude = bedrockModelSupportsCachePoint(upstreamId);
  return {
    provider: "bedrock",
    label: "Amazon Bedrock",
    model: bedrock(upstreamId),
    modelId: model,
    keySource: keySourceFor(apiKeys, "bedrock"),
    bedrockCachePoint: isClaude,
    ...(isClaude
      ? { defaultMaxOutputTokens: await bedrockClaudeMaxOutputTokens(upstreamId) }
      : {}),
  };
}

/**
 * The output ceiling @ai-sdk/anthropic gives the same Claude model when it is
 * called directly (or on Vertex or Foundry): the model's own maximum, read
 * from the capability table both SDKs share (@ai-sdk/amazon-bedrock imports
 * it from @ai-sdk/anthropic/internal too). Without it Bedrock applies its own
 * small server default, which thinking also has to fit in.
 *
 * Budget-thinking models (older Claude, e.g. Haiku 4.5) are the exception
 * when reasoning is on: the Bedrock SDK adds the thinking budget ON TOP of
 * maxTokens, so sending the full cap would ask for more than the model
 * allows. Those keep the SDK's own budget + 4,096.
 */
export async function bedrockClaudeMaxOutputTokens(
  upstreamId: string,
): Promise<NonNullable<AiSdkAdapterConfig["defaultMaxOutputTokens"]>> {
  const { getModelCapabilities } = await import("@ai-sdk/anthropic/internal");
  const { maxOutputTokens, supportsAdaptiveThinking } =
    getModelCapabilities(upstreamId);
  return (reasoning) =>
    supportsAdaptiveThinking || !reasoning || reasoning === "none"
      ? maxOutputTokens
      : undefined;
}

async function createAzureAdapter(
  model: string,
  apiKeys?: UserApiKeys,
): Promise<AiSdkAdapterConfig> {
  const credentials = azureCredentials(apiKeys);
  if (!credentials) {
    throw keyNotConfigured(
      "Azure OpenAI",
      "Set AZURE_API_KEY and AZURE_OPENAI_ENDPOINT, or the user adds a key and endpoint.",
    );
  }
  const { createAzure } = await import("@ai-sdk/azure");
  const azure = createAzure({
    apiKey: credentials.apiKey,
    ...azureClientTarget(credentials.endpoint),
    fetch: aiSdkFetch,
  });
  return {
    provider: "azure",
    label: "Azure OpenAI",
    // The deployment name doubles as the model id the SDK uses to infer
    // reasoning support, so deployments named after their model ("gpt-6.1-sol")
    // get reasoning controls and arbitrary names run without them.
    model: azure.responses(azureDeploymentName(model)),
    modelId: model,
    keySource: keySourceFor(apiKeys, "azure"),
    courtlistenerCitationReminder: true,
  };
}

async function createAzureFoundryAdapter(
  model: string,
  apiKeys?: UserApiKeys,
): Promise<AiSdkAdapterConfig> {
  const credentials = azureFoundryCredentials(apiKeys);
  if (!credentials) {
    throw keyNotConfigured(
      "Azure AI Foundry",
      "Set AZURE_FOUNDRY_API_KEY and AZURE_FOUNDRY_ENDPOINT, or the user adds a key and endpoint.",
    );
  }
  const deployment = azureFoundryDeploymentName(model);
  const keySource = keySourceFor(apiKeys, "azure-foundry");
  if (isAzureFoundryClaudeDeployment(model)) {
    return createAnthropicAdapter({
      provider: "azure-foundry",
      label: "Azure AI Foundry",
      model: deployment,
      apiKey: credentials.apiKey,
      keySource,
      baseURL: `${credentials.endpoint}/anthropic/v1`,
      supportsReasoning: true,
    });
  }
  const { createOpenAICompatible } = await import("@ai-sdk/openai-compatible");
  const foundry = createOpenAICompatible({
    name: "azureFoundry",
    apiKey: credentials.apiKey,
    // The v1 endpoint takes the key as a bearer token or as Azure's own
    // header; sending both covers resources that only accept one.
    headers: { "api-key": credentials.apiKey },
    baseURL: `${credentials.endpoint}/openai/v1`,
    fetch: aiSdkFetch,
  });
  return {
    provider: "azure-foundry",
    label: "Azure AI Foundry",
    model: foundry(deployment),
    modelId: model,
    keySource,
    supportsReasoning: false,
  };
}

async function createVertexAdapter(
  model: string,
  apiKeys?: UserApiKeys,
): Promise<AiSdkAdapterConfig> {
  const credentials = vertexCredentials(apiKeys);
  if (!credentials) {
    throw new Error(
      "Google Vertex AI credentials are not configured. Set GOOGLE_VERTEX_CREDENTIALS_JSON and GOOGLE_VERTEX_LOCATION or add a user Vertex AI service-account key and location.",
    );
  }
  // A ready-made auth client keeps google-auth-library from ever looking for
  // ambient credentials (a deployment may hold its own for storage).
  const settings = {
    project: credentials.project,
    location: credentials.location,
    googleAuthOptions: { authClient: await vertexAuthClient(credentials) },
    fetch: aiSdkFetch,
  };
  const upstreamId = vertexModelId(model);
  const base = {
    provider: "vertex" as const,
    label: "Google Vertex AI",
    modelId: model,
    keySource: keySourceFor(apiKeys, "vertex"),
  };
  const protocol = vertexModelProtocol(model);
  if (protocol === "anthropic") {
    const { createVertexAnthropic } = await import(
      "@ai-sdk/google-vertex/anthropic"
    );
    return { ...base, model: createVertexAnthropic(settings)(upstreamId) };
  }
  if (protocol === "maas") {
    const { createVertexMaas } = await import("@ai-sdk/google-vertex/maas");
    return {
      ...base,
      model: createVertexMaas(settings)(upstreamId),
      supportsReasoning: false,
    };
  }
  const { createVertex } = await import("@ai-sdk/google-vertex");
  // An explicit empty apiKey stops the SDK from switching to express mode on
  // a GOOGLE_VERTEX_API_KEY in the environment, which would bypass the
  // service account chosen above.
  const vertex = createVertex({ ...settings, apiKey: "" });
  return { ...base, model: vertex(upstreamId) };
}

async function createCustomEndpointAdapter(
  model: string,
  apiKeys?: UserApiKeys,
): Promise<AiSdkAdapterConfig> {
  const credentials = customEndpointCredentials(apiKeys);
  if (!credentials) {
    throw new ProviderConfigurationError(
      "OpenAI-compatible endpoint is not configured. Add an API key and base URL in Settings → API Keys.",
    );
  }
  const { createOpenAICompatible } = await import("@ai-sdk/openai-compatible");
  const client = createOpenAICompatible({
    name: "custom",
    apiKey: credentials.apiKey,
    baseURL: credentials.baseUrl,
    fetch: customEndpointFetch,
  });
  return {
    provider: "custom",
    label: "OpenAI-compatible endpoint",
    model: client(customEndpointModelId(model)),
    modelId: model,
    // Custom endpoints may belong to the user or their organization.
    keySource: keySourceFor(apiKeys, "custom"),
    supportsReasoning: false,
  };
}

async function createConfiguredAdapter(
  id: string,
  apiKeys?: UserApiKeys,
): Promise<AiSdkAdapterConfig> {
  const configured = configuredModelOrThrow(id, apiKeys);
  const { createOpenAICompatible } = await import("@ai-sdk/openai-compatible");
  const apiKey = apiKeyForConfiguredModel(configured, apiKeys);
  const client = createOpenAICompatible({
    name: configured.id,
    baseURL: configured.baseUrl,
    // Omit Authorization entirely for endpoints declared without auth.
    ...(apiKey ? { apiKey } : {}),
    ...(configured.maxTokensField === "max_completion_tokens"
      ? {
          transformRequestBody: (body: Record<string, unknown>) => {
            const { max_tokens: maxTokens, ...rest } = body;
            return maxTokens === undefined
              ? rest
              : { ...rest, max_completion_tokens: maxTokens };
          },
        }
      : {}),
    fetch: aiSdkFetch,
  });
  const base = client(configured.apiModel ?? configured.id);
  return {
    provider: "openai-compatible",
    label: configured.label || configured.id,
    model: tolerateTextToolCalls(configured) ? await withLocalModelTolerance(base) : base,
    modelId: configured.id,
    keySource: configuredModelKeySource(configured, apiKeys),
    supportsReasoning: false,
    replayReasoning: configured.replayReasoning === true,
  };
}

function unsupportedOpenCodeGoModel(model: string): Error {
  return new Error(
    `OpenCode Go model ${openCodeGoModelId(model)} requires a protocol Mike does not support yet. Select a model listed under Model Selections for OpenCode Go in Settings → API Keys.`,
  );
}

async function createProviderAdapter(
  model: string,
  apiKeys?: UserApiKeys,
): Promise<AiSdkAdapterConfig> {
  const adapter = await buildProviderAdapter(model, apiKeys);
  const requestProviderOptions = noRetentionOptions(adapter.provider);
  return requestProviderOptions ? { ...adapter, requestProviderOptions } : adapter;
}

async function buildProviderAdapter(
  model: string,
  apiKeys?: UserApiKeys,
): Promise<AiSdkAdapterConfig> {
  const provider = usableProviderFor(model, apiKeys);

  if (provider === "claude") {
    return createAnthropicAdapter({
      provider,
      label: "Claude",
      model,
      apiKey: requiredKey("Anthropic", "ANTHROPIC_API_KEY", apiKeys?.claude),
      keySource: keySourceFor(apiKeys, "claude"),
      supportsReasoning: true,
    });
  }

  if (provider === "gemini") {
    const { createGoogleGenerativeAI } = await import("@ai-sdk/google");
    const google = createGoogleGenerativeAI({
      apiKey: requiredKey("Gemini", "GEMINI_API_KEY", apiKeys?.gemini),
      fetch: aiSdkFetch,
    });
    return {
      provider,
      label: "Gemini",
      model: google(model),
      modelId: model,
      keySource: keySourceFor(apiKeys, "gemini"),
    };
  }

  if (provider === "openai") {
    const { createOpenAI } = await import("@ai-sdk/openai");
    const openai = createOpenAI({
      apiKey: requiredKey("OpenAI", "OPENAI_API_KEY", apiKeys?.openai),
      fetch: aiSdkFetch,
    });
    return {
      provider,
      label: "OpenAI",
      model: openai.responses(model),
      modelId: model,
      keySource: keySourceFor(apiKeys, "openai"),
      courtlistenerCitationReminder: true,
      webSearchTool: () => openai.tools.webSearch({}),
    };
  }

  if (provider === "mistral") {
    const { createMistral } = await import("@ai-sdk/mistral");
    const mistral = createMistral({
      apiKey: requiredKey("Mistral", "MISTRAL_API_KEY", apiKeys?.mistral),
      fetch: aiSdkFetch,
    });
    return {
      provider,
      label: "Mistral",
      model: mistral(model),
      modelId: model,
      keySource: keySourceFor(apiKeys, "mistral"),
    };
  }

  if (provider === "openrouter" || provider === "vercel") {
    return createRouterAdapter(provider, model, apiKeys);
  }

  if (provider === "opencode-go") {
    if (isOpenCodeGoMessagesModel(model)) {
      return createAnthropicAdapter({
        provider,
        label: "OpenCode Go",
        model: openCodeGoModelId(model),
        apiKey: routerKey(provider, apiKeys),
        keySource: keySourceFor(apiKeys, provider),
        baseURL: OPENCODE_GO_BASE_URL,
        supportsReasoning: false,
      });
    }
    return createRouterAdapter(provider, model, apiKeys);
  }

  if (provider === "bedrock") return createBedrockAdapter(model, apiKeys);
  if (provider === "azure") return createAzureAdapter(model, apiKeys);
  if (provider === "azure-foundry") {
    return createAzureFoundryAdapter(model, apiKeys);
  }
  if (provider === "vertex") return createVertexAdapter(model, apiKeys);
  if (provider === "custom") return createCustomEndpointAdapter(model, apiKeys);

  if (provider === "xai") {
    const { createXai } = await import("@ai-sdk/xai");
    const xai = createXai({
      apiKey: requiredKey("xAI", "XAI_API_KEY", apiKeys?.xai),
      fetch: aiSdkFetch,
    });
    return {
      provider,
      label: "xAI",
      model: xai(xaiModelId(model)),
      modelId: model,
      keySource: keySourceFor(apiKeys, "xai"),
    };
  }

  if (provider === "openai-compatible") {
    return createConfiguredAdapter(model, apiKeys);
  }

  const { createOpenAICompatible } = await import("@ai-sdk/openai-compatible");
  const ollama = createOpenAICompatible({
    name: "ollama",
    baseURL: ollamaBaseUrl(),
    headers: ollamaAuthHeaders(),
    fetch: aiSdkFetch,
  });
  return {
    provider,
    label: "Ollama",
    model: ollama(ollamaModelName(model)),
    modelId: model,
    // OLLAMA_API_KEY, when set, is the deployment's.
    keySource: "deployment",
    supportsReasoning: false,
  };
}

type ModelLayer = {
  stream(params: StreamChatParams): Promise<StreamChatResult>;
  complete(params: CompleteProviderParams): Promise<string>;
};

const aiSdkModelLayer: ModelLayer = {
  async stream(params) {
    const adapter = await createProviderAdapter(params.model, params.apiKeys);
    return (await aiSdkLayer()).streamAiSdk(params, adapter);
  },
  async complete(params) {
    const adapter = await createProviderAdapter(params.model, params.apiKeys);
    return (await aiSdkLayer()).completeAiSdkText(params, adapter);
  },
};

/**
 * The desktop app's backend runs its model calls on Pi, the web's on the AI
 * SDK. MIKE_DESKTOP_MODEL_LAYER=ai-sdk puts the desktop backend on the AI SDK
 * too: a developer switch for measuring one layer against the other, never
 * set in a release.
 */
export function usesPiModelLayer(): boolean {
  return (
    isDesktopBackend() &&
    process.env.MIKE_DESKTOP_MODEL_LAYER?.trim().toLowerCase() !== "ai-sdk"
  );
}

async function modelLayer(): Promise<ModelLayer> {
  if (!usesPiModelLayer()) return aiSdkModelLayer;
  const { completePiText, streamPi } = await import("./pi/index.js");
  return { stream: streamPi, complete: completePiText };
}

export async function streamWithProvider(
  params: StreamChatParams,
): Promise<StreamChatResult> {
  const normalizedParams = {
    ...params,
    reasoning: normalizeReasoningLevelForModel(
      params.model,
      params.reasoning ?? "none",
    ),
  };
  let streamed = false;
  const marking =
    <A extends unknown[]>(callback?: (...args: A) => void) =>
    (...args: A) => {
      streamed = true;
      callback?.(...args);
    };
  const callbacks = params.callbacks;
  const tracked: StreamChatParams = {
    ...normalizedParams,
    callbacks: callbacks && {
      ...callbacks,
      onContentDelta: marking(callbacks.onContentDelta),
      onReasoningDelta: marking(callbacks.onReasoningDelta),
      onToolInputStart: marking(callbacks.onToolInputStart),
      onToolCallStart: marking(callbacks.onToolCallStart),
      onWebSearch: marking(callbacks.onWebSearch),
    },
  };
  const layer = await modelLayer();
  try {
    return await layer.stream(tracked);
  } catch (error) {
    const retryReasoning = fallbackReasoningLevelFromProviderError(
      error,
      normalizedParams.reasoning,
    );
    if (retryReasoning) {
      return layer.stream({ ...normalizedParams, reasoning: retryReasoning });
    }
    if (shouldRetryWithoutWebSearch(error, params, streamed)) {
      params.callbacks?.onWebSearch?.({ kind: "unavailable" });
      return layer.stream({
        ...normalizedParams,
        systemPrompt: `${normalizedParams.systemPrompt}\n\nWeb search is unavailable for this answer.`,
        providerWebSearch: null,
      });
    }
    if (
      providerForModel(params.model) === "ollama" &&
      params.tools?.length &&
      !params.requireTools &&
      /does not support tools/i.test(
        error instanceof Error ? error.message : String(error),
      )
    ) {
      return layer.stream({ ...normalizedParams, tools: undefined, runTools: undefined });
    }
    throw error;
  }
}

/**
 * The provider refused the request itself because of its web search tool:
 * the model does not support it, or the account has not turned it on. Once
 * output has streamed, a retry would show it twice.
 */
function shouldRetryWithoutWebSearch(
  error: unknown,
  params: StreamChatParams,
  streamed: boolean,
): boolean {
  return !!params.providerWebSearch && !streamed && isWebSearchRejection(error);
}

function isWebSearchRejection(error: unknown): boolean {
  const response = providerFailureResponse(error);
  return (
    response !== null &&
    response.status >= 400 &&
    response.status < 500 &&
    /web[_ ]?search/i.test(response.body)
  );
}

/**
 * Provider model capabilities can change ahead of the SDK's shared types.
 * Retry request-validation failures at the nearest level advertised by the
 * provider, before any stream content has been emitted.
 */
export function fallbackReasoningLevelFromProviderError(
  error: unknown,
  requested: ReasoningLevel | undefined,
): ReasoningLevel | undefined {
  if (!requested) return undefined;
  const message = error instanceof Error ? error.message : String(error);
  const marker = "supported values are:";
  const markerIndex = message.toLocaleLowerCase().indexOf(marker);
  if (markerIndex < 0) return undefined;
  const supportedText = message.slice(markerIndex + marker.length).trimStart();
  if (!supportedText) return undefined;

  const supported = [...supportedText.matchAll(/'([^']+)'/g)]
    .map((match) => match[1])
    .filter(
      (level): level is ReasoningLevel =>
        !!level && (REASONING_LEVELS as readonly string[]).includes(level),
    );
  if (!supported.length || supported.includes(requested)) return undefined;

  const requestedIndex = REASONING_LEVELS.indexOf(requested);
  return supported.reduce((nearest, candidate) => {
    const nearestDistance = Math.abs(
      REASONING_LEVELS.indexOf(nearest) - requestedIndex,
    );
    const candidateDistance = Math.abs(
      REASONING_LEVELS.indexOf(candidate) - requestedIndex,
    );
    return candidateDistance <= nearestDistance ? candidate : nearest;
  });
}

export async function completeWithProvider(
  params: CompleteProviderParams,
): Promise<string> {
  return (await modelLayer()).complete(params);
}
