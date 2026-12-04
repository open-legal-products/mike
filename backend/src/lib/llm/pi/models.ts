// Which Pi model, endpoint and key serve a Mike model id: one entry per Mike
// provider. The settings mirror the AI SDK adapters in providers.ts; a
// provider without an entry is refused instead of falling back to the web's
// layer.
import { customEndpointCredentials } from "../cloudProviders";
import { customEndpointModelId } from "../models";
import {
  configuredModelKeySource,
  configuredModelOrThrow,
  environmentBaseUrl,
  keySourceFor,
  ollamaAuthHeaders,
  ollamaBaseUrl,
  ollamaModelName,
  requiredKey,
  usableProviderFor,
  withCustomEndpointGuard,
} from "../providerConfig";
import { ProviderConfigurationError, type ProviderKeySource } from "../providerErrors";
import { apiKeyForConfiguredModel, tolerateTextToolCalls } from "../registry";
import type { ConfiguredModel, Provider, UserApiKeys } from "../types";
import { COMPATIBLE_PROVIDER, type LoadedPi, type PiAi } from "./load";

export type PiApi = "openai-responses" | "anthropic-messages" | "openai-completions";

/** Everything one Mike model's requests need, resolved for one call. */
export type PiTarget = {
  provider: Provider;
  /** The name the user knows the provider by, in error messages. */
  label: string;
  /** The Mike model id. */
  modelId: string;
  keySource: ProviderKeySource;
  api: PiApi;
  /** A per-request copy: base URL and compat are this call's own. */
  model: PiAi.Model<PiApi>;
  apiKey: string;
  /** Request headers; null removes one the SDK would add. */
  headers: Record<string, string | null>;
  /** Transport for the request, when it must not be the global fetch. */
  transport?: typeof fetch;
  /** Send the reasoning level upstream; see options.ts. */
  supportsReasoning: boolean;
  /** Send stored reasoning on earlier assistant turns; see ConfiguredModel. */
  replayReasoning: boolean;
  /** OpenAI's CourtListener tools require an extra instruction after use. */
  courtlistenerCitationReminder: boolean;
  /** Recover tool calls written as prose; see localModels.ts. */
  tolerateTextToolCalls: boolean;
};

/**
 * The OpenAI SDK adds OpenAI-Organization and OpenAI-Project from
 * OPENAI_ORG_ID and OPENAI_PROJECT_ID on every request, to any base URL. The
 * key is the request's own, so the host's organization must not be.
 */
const NO_AMBIENT_OPENAI_HEADERS = {
  "OpenAI-Organization": null,
  "OpenAI-Project": null,
} as const;

/** Pi refuses to send a request without a key; a keyless endpoint gets this one and no Authorization header. */
const KEYLESS_PLACEHOLDER = "keyless";

type TargetContext = { pi: LoadedPi; model: string; apiKeys?: UserApiKeys };
type TargetBuilder = (context: TargetContext) => PiTarget;

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function catalogModel<TApi extends PiApi>(
  { pi, models }: LoadedPi,
  provider: string,
  id: string,
  api: TApi,
): PiAi.Model<TApi> | undefined {
  const found = models.getModel(provider, id);
  return found && pi.hasApi(found, api) ? (found as PiAi.Model<TApi>) : undefined;
}

function openaiTarget({ pi, model, apiKeys }: TargetContext): PiTarget {
  const apiKey = requiredKey("OpenAI", "OPENAI_API_KEY", apiKeys?.openai);
  const catalog: PiAi.Model<"openai-responses"> = catalogModel(pi, "openai", model, "openai-responses") ?? {
    id: model,
    name: model,
    api: "openai-responses",
    provider: "openai",
    baseUrl: "https://api.openai.com/v1",
    reasoning: true,
    input: ["text"],
    cost: ZERO_COST,
    contextWindow: 400_000,
    maxTokens: 128_000,
  };
  return {
    provider: "openai",
    label: "OpenAI",
    modelId: model,
    keySource: keySourceFor(apiKeys, "openai"),
    api: "openai-responses",
    model: {
      ...catalog,
      // @ai-sdk/openai honours OPENAI_BASE_URL; so does the desktop app.
      baseUrl: environmentBaseUrl("OPENAI_BASE_URL") ?? catalog.baseUrl,
      // Mid-conversation effort sends the level as configuration_update
      // items; the AI SDK sends it as reasoning.effort, which is kept.
      compat: { ...catalog.compat, supportsMidConvoEffort: false },
    },
    apiKey,
    headers: { ...NO_AMBIENT_OPENAI_HEADERS },
    supportsReasoning: true,
    replayReasoning: false,
    courtlistenerCitationReminder: true,
    tolerateTextToolCalls: false,
  };
}

function claudeTarget({ pi, model, apiKeys }: TargetContext): PiTarget {
  const apiKey = requiredKey("Anthropic", "ANTHROPIC_API_KEY", apiKeys?.claude);
  const catalog: PiAi.Model<"anthropic-messages"> = catalogModel(pi, "anthropic", model, "anthropic-messages") ?? {
    id: model,
    name: model,
    api: "anthropic-messages",
    provider: "anthropic",
    baseUrl: "https://api.anthropic.com",
    reasoning: true,
    input: ["text"],
    cost: ZERO_COST,
    contextWindow: 200_000,
    // @ai-sdk/anthropic's ceiling for a model it does not know.
    maxTokens: 4_096,
  };
  // ANTHROPIC_BASE_URL is the AI SDK's, which ends in /v1; Pi adds it.
  const baseUrl = environmentBaseUrl("ANTHROPIC_BASE_URL")?.replace(/\/v1$/, "");
  return {
    provider: "claude",
    label: "Claude",
    modelId: model,
    keySource: keySourceFor(apiKeys, "claude"),
    api: "anthropic-messages",
    model: {
      ...catalog,
      baseUrl: baseUrl ?? catalog.baseUrl,
      compat: {
        ...catalog.compat,
        // Effort as mid-conversation markers, server-side fallback models and
        // continuation threads are Pi's own request shapes. The AI SDK sends
        // effort in output_config and none of the others.
        supportsMidConvoEffort: false,
        allowedFallbackModels: undefined,
        supportsMessageThreads: false,
      },
    },
    apiKey,
    headers: {},
    supportsReasoning: true,
    replayReasoning: false,
    courtlistenerCitationReminder: false,
    tolerateTextToolCalls: false,
  };
}

/**
 * A Chat Completions endpoint as @ai-sdk/openai-compatible speaks to it: the
 * system role, `max_tokens` unless declared otherwise, no `store`, and no
 * reasoning fields (each adapter sets supportsReasoning false).
 */
function compatibleModel(args: {
  id: string;
  baseUrl: string;
  maxTokensField?: ConfiguredModel["maxTokensField"];
}): PiAi.Model<"openai-completions"> {
  return {
    id: args.id,
    name: args.id,
    api: "openai-completions",
    provider: COMPATIBLE_PROVIDER,
    baseUrl: args.baseUrl,
    reasoning: false,
    input: ["text"],
    cost: ZERO_COST,
    contextWindow: 128_000,
    maxTokens: 32_000,
    compat: {
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: false,
      maxTokensField: args.maxTokensField ?? "max_tokens",
    },
  };
}

function keyHeaders(apiKey: string | null | undefined): {
  apiKey: string;
  headers: Record<string, string | null>;
} {
  return apiKey
    ? { apiKey, headers: { ...NO_AMBIENT_OPENAI_HEADERS } }
    : {
        apiKey: KEYLESS_PLACEHOLDER,
        headers: { ...NO_AMBIENT_OPENAI_HEADERS, Authorization: null },
      };
}

function customTarget({ model, apiKeys }: TargetContext): PiTarget {
  const credentials = customEndpointCredentials(apiKeys);
  if (!credentials) {
    throw new ProviderConfigurationError(
      "OpenAI-compatible endpoint is not configured. Add an API key and base URL in Settings → API Keys.",
    );
  }
  return {
    provider: "custom",
    label: "OpenAI-compatible endpoint",
    modelId: model,
    // Custom endpoints may belong to the user or their organization.
    keySource: keySourceFor(apiKeys, "custom"),
    api: "openai-completions",
    model: compatibleModel({
      id: customEndpointModelId(model),
      baseUrl: credentials.baseUrl,
    }),
    ...keyHeaders(credentials.apiKey),
    transport: (input, init) =>
      withCustomEndpointGuard((guarded) => guarded(input, init)),
    supportsReasoning: false,
    replayReasoning: false,
    courtlistenerCitationReminder: false,
    tolerateTextToolCalls: false,
  };
}

function configuredTarget({ model, apiKeys }: TargetContext): PiTarget {
  const configured = configuredModelOrThrow(model, apiKeys);
  return {
    provider: "openai-compatible",
    label: configured.label || configured.id,
    modelId: configured.id,
    keySource: configuredModelKeySource(configured, apiKeys),
    api: "openai-completions",
    model: compatibleModel({
      id: configured.apiModel ?? configured.id,
      baseUrl: configured.baseUrl,
      maxTokensField: configured.maxTokensField,
    }),
    // An endpoint declared without auth gets no Authorization header at all.
    ...keyHeaders(apiKeyForConfiguredModel(configured, apiKeys)),
    supportsReasoning: false,
    replayReasoning: configured.replayReasoning === true,
    courtlistenerCitationReminder: false,
    tolerateTextToolCalls: tolerateTextToolCalls(configured),
  };
}

function ollamaTarget({ model }: TargetContext): PiTarget {
  const authorization = ollamaAuthHeaders().Authorization;
  return {
    provider: "ollama",
    label: "Ollama",
    modelId: model,
    // OLLAMA_API_KEY, when set, is the deployment's.
    keySource: "deployment",
    api: "openai-completions",
    model: compatibleModel({ id: ollamaModelName(model), baseUrl: ollamaBaseUrl() }),
    ...keyHeaders(authorization?.replace(/^Bearer /, "")),
    supportsReasoning: false,
    replayReasoning: false,
    courtlistenerCitationReminder: false,
    tolerateTextToolCalls: false,
  };
}

function notYetAvailable(label: string): TargetBuilder {
  return () => {
    throw new ProviderConfigurationError(
      `${label} models are not available in the desktop app yet. Select another model.`,
    );
  };
}

const TARGETS: Record<Provider, TargetBuilder> = {
  openai: openaiTarget,
  claude: claudeTarget,
  custom: customTarget,
  "openai-compatible": configuredTarget,
  ollama: ollamaTarget,
  gemini: notYetAvailable("Gemini"),
  mistral: notYetAvailable("Mistral"),
  openrouter: notYetAvailable("OpenRouter"),
  vercel: notYetAvailable("Vercel AI Gateway"),
  "opencode-go": notYetAvailable("OpenCode Go"),
  bedrock: notYetAvailable("Amazon Bedrock"),
  azure: notYetAvailable("Azure OpenAI"),
  "azure-foundry": notYetAvailable("Azure AI Foundry"),
  vertex: notYetAvailable("Google Vertex AI"),
  xai: notYetAvailable("xAI"),
};

export function resolvePiTarget(
  pi: LoadedPi,
  model: string,
  apiKeys?: UserApiKeys,
): PiTarget {
  const provider = usableProviderFor(model, apiKeys);
  return TARGETS[provider]({ pi, model, apiKeys });
}
