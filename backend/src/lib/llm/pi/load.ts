import type * as PiAi from "@earendil-works/pi-ai" with {
  "resolution-mode": "import",
};

export type { PiAi };

export type LoadedPi = {
  pi: typeof PiAi;
  /** One registry for the process; credentials only ever come per request. */
  models: PiAi.MutableModels;
};

/** The Pi provider every OpenAI-compatible endpoint (custom, declared, Ollama) is sent through. */
export const COMPATIBLE_PROVIDER = "mike-openai-compatible";

/**
 * Mike's own Pi providers for the other wire APIs. They carry no catalog and
 * no environment lookup, and their names match none of Pi's, so Pi applies
 * none of its per-provider request quirks: each target sets what it sends.
 */
export const MIKE_PROVIDERS = {
  google: "mike-google",
  vertex: "mike-google-vertex",
  mistral: "mike-mistral",
  responses: "mike-openai-responses",
  azure: "mike-azure-openai",
  anthropic: "mike-anthropic-compatible",
  bedrock: "mike-amazon-bedrock",
} as const;

/**
 * No environment, no files: Pi resolves a key only from the request's own
 * `apiKey`, so a request without one fails before anything is sent instead of
 * picking up OPENAI_API_KEY or ~/.aws from the host.
 */
const SEALED_AUTH_CONTEXT: PiAi.AuthContext = {
  env: async () => undefined,
  fileExists: async () => false,
};

async function importPi(): Promise<LoadedPi> {
  const [
    pi,
    { openaiProvider },
    { anthropicProvider },
    { openAICompletionsApi },
    { openAIResponsesApi },
    { anthropicMessagesApi },
    { googleGenerativeAIApi },
    { googleVertexApi },
    { mistralConversationsApi },
    { azureOpenAIResponsesApi },
    { bedrockConverseStreamApi },
    { registerLazyBedrockProvider },
  ] = await Promise.all([
    import("@earendil-works/pi-ai"),
    import("@earendil-works/pi-ai/providers/openai"),
    import("@earendil-works/pi-ai/providers/anthropic"),
    import("@earendil-works/pi-ai/api/openai-completions.lazy"),
    import("@earendil-works/pi-ai/api/openai-responses.lazy"),
    import("@earendil-works/pi-ai/api/anthropic-messages.lazy"),
    import("@earendil-works/pi-ai/api/google-generative-ai.lazy"),
    import("@earendil-works/pi-ai/api/google-vertex.lazy"),
    import("@earendil-works/pi-ai/api/mistral-conversations.lazy"),
    import("@earendil-works/pi-ai/api/azure-openai-responses.lazy"),
    import("@earendil-works/pi-ai/api/bedrock-converse-stream.lazy"),
    import("@earendil-works/pi-ai/lazy-bedrock-provider"),
  ]);
  // Pi otherwise loads Bedrock through a computed specifier, which the
  // desktop app's bundled backend cannot follow; this import is literal.
  registerLazyBedrockProvider();
  const models = pi.createModels({ authContext: SEALED_AUTH_CONTEXT });
  models.setProvider(openaiProvider());
  models.setProvider(anthropicProvider());
  const sealed = (id: string, name: string, api: PiAi.CreateProviderOptions["api"]) =>
    pi.createProvider({
      id,
      name,
      auth: {
        apiKey: {
          name: `${name} key`,
          resolve: async ({ credential }) =>
            credential?.key ? { auth: { apiKey: credential.key } } : undefined,
        },
      },
      models: [],
      api,
    });
  models.setProvider(sealed(COMPATIBLE_PROVIDER, "OpenAI-compatible endpoint", openAICompletionsApi()));
  models.setProvider(sealed(MIKE_PROVIDERS.google, "Gemini", googleGenerativeAIApi()));
  models.setProvider(sealed(MIKE_PROVIDERS.vertex, "Google Vertex AI", googleVertexApi()));
  models.setProvider(sealed(MIKE_PROVIDERS.mistral, "Mistral", mistralConversationsApi()));
  models.setProvider(sealed(MIKE_PROVIDERS.responses, "OpenAI Responses endpoint", openAIResponsesApi()));
  models.setProvider(sealed(MIKE_PROVIDERS.azure, "Azure OpenAI", azureOpenAIResponsesApi()));
  models.setProvider(sealed(MIKE_PROVIDERS.anthropic, "Anthropic Messages endpoint", anthropicMessagesApi()));
  models.setProvider(sealed(MIKE_PROVIDERS.bedrock, "Amazon Bedrock", bedrockConverseStreamApi()));
  return { pi, models };
}

let loading: Promise<LoadedPi> | undefined;

export function loadPi(): Promise<LoadedPi> {
  loading ??= importPi().catch((error: unknown) => {
    loading = undefined;
    throw error;
  });
  return loading;
}

/**
 * Load Pi and the wire modules its providers import on first use, so the
 * first chat after startup does not pay for them.
 */
export async function preloadPiModelLayer(): Promise<void> {
  await Promise.all([
    loadPi(),
    import("@earendil-works/pi-ai/api/openai-responses"),
    import("@earendil-works/pi-ai/api/anthropic-messages"),
    import("@earendil-works/pi-ai/api/openai-completions"),
  ]);
}
