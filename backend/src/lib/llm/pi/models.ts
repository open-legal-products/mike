// What a Pi target is, the pieces every target is built from, and the
// targets for OpenAI, Anthropic and OpenAI-compatible endpoints (the other
// providers' are in providerTargets.ts and cloudTargets.ts). The settings
// mirror the AI SDK adapters in providers.ts.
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
  withCustomEndpointGuard,
} from "../providerConfig";
import { providerDataRetentionAllowed } from "../../runtimeConfig";
import { ProviderConfigurationError, type ProviderKeySource } from "../providerErrors";
import { apiKeyForConfiguredModel, tolerateTextToolCalls } from "../registry";
import type { ConfiguredModel, Provider, ReasoningLevel, UserApiKeys } from "../types";
import { COMPATIBLE_PROVIDER, MIKE_PROVIDERS, type LoadedPi, type PiAi } from "./load";
import type { ProviderSearchKind } from "./webSearch";

export type PiApi =
  | "openai-responses"
  | "anthropic-messages"
  | "openai-completions"
  | "google-generative-ai"
  | "google-vertex"
  | "mistral-conversations"
  | "azure-openai-responses"
  | "bedrock-converse-stream";

export type StepRequest = {
  /** The level to send, or undefined for none at all (supportsReasoning false). */
  reasoning: ReasoningLevel | undefined;
  /** The output limit asked for, or undefined to leave it to the provider. */
  maxTokens: number | undefined;
  /** Forbid tool calls on this step while keeping the tools defined. */
  toolsForbidden: boolean;
  /** A one-shot completion (completeWithProvider), not a step of a turn. */
  oneShot?: true;
};

/** What a target's own payload edit may depend on. */
export type PayloadContext = { sessionId?: string; request: StepRequest };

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
  /** Send the reasoning level upstream through Pi's options; see options.ts. */
  supportsReasoning: boolean;
  /**
   * False where the web's adapter takes no reasoning level at all (its
   * supportsReasoning is false): a one-shot completion then asks for none,
   * where others send the lowest level the model accepts, as the web does.
   */
  reasoningControls?: false;
  /** Send stored reasoning on earlier assistant turns; see ConfiguredModel. */
  replayReasoning: boolean;
  /** OpenAI's CourtListener tools require an extra instruction after use. */
  courtlistenerCitationReminder: boolean;
  /** Recover tool calls written as prose; see localModels.ts. */
  tolerateTextToolCalls: boolean;
  /** Options of this provider's Pi API that the step does not set. */
  requestOptions?: Record<string, unknown>;
  /** A last edit of each request body, after the step's own. */
  patchPayload?: (payload: Record<string, unknown>, step: PayloadContext) => Record<string, unknown>;
  /**
   * Hand Pi the conversation id, which it sends upstream: only where the web
   * sends it too (as OpenAI's prompt_cache_key). Pi's clients otherwise add
   * it as session headers or a cache key by the endpoint's host.
   */
  sendSessionId?: true;
  /** Retries after a transient failure; 0 where the SDK below Pi retries. */
  retries?: number;
  /** Credentials besides apiKey to redact from provider errors. */
  secrets?: string[];
  /** Where a tabular row's document gets its cache breakpoint; see loop.ts. */
  sourceCachePoint?: "anthropic" | "bedrock";
  /** The adapter's own output ceiling for a reasoning level; see maxOutputTokensFor. */
  defaultMaxTokens?: (reasoning: ReasoningLevel) => number | undefined;
  /**
   * The provider's own web search, used when a turn asks for it
   * (providerWebSearch); see webSearch.ts.
   */
  webSearch?: ProviderSearchKind;
};

/**
 * The OpenAI SDK adds OpenAI-Organization and OpenAI-Project from
 * OPENAI_ORG_ID and OPENAI_PROJECT_ID on every request, to any base URL. The
 * key is the request's own, so the host's organization must not be.
 */
export const NO_AMBIENT_OPENAI_HEADERS = {
  "OpenAI-Organization": null,
  "OpenAI-Project": null,
} as const;

/**
 * With a session id Pi's Responses client also sends it as session-id and
 * x-client-request-id; the AI SDK sends it only as prompt_cache_key.
 */
export const NO_SESSION_HEADERS = {
  "session-id": null,
  "x-client-request-id": null,
} as const;

/**
 * Pi's Responses API always sends store:false. Where the deployment allows
 * provider retention the web sends no store field, which leaves the
 * provider's default (stored); the field is removed to match.
 */
export function storeAsTheWebDoes(): PiTarget["patchPayload"] {
  if (!providerDataRetentionAllowed()) return undefined;
  return (payload) => {
    const { store: _store, ...rest } = payload;
    return rest;
  };
}

/** Pi refuses to send a request without a key; a keyless endpoint gets this one and no Authorization header. */
const KEYLESS_PLACEHOLDER = "keyless";

/** Stands in for the key Pi requires; Vertex's transport replaces it with the access token. */
export const VERTEX_KEY_PLACEHOLDER = "mike-vertex-service-account";

/** The keys a request needs redacted from provider errors: never a placeholder, which no one can use. */
export function targetSecrets(target: PiTarget): string[] {
  return [target.apiKey, ...(target.secrets ?? [])].filter(
    (key) => key !== KEYLESS_PLACEHOLDER && key !== VERTEX_KEY_PLACEHOLDER,
  );
}

export type TargetContext = { pi: LoadedPi; model: string; apiKeys?: UserApiKeys };
export type TargetBuilder = (context: TargetContext) => PiTarget;

export const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

export function catalogModel<TApi extends PiApi>(
  { pi, models }: LoadedPi,
  provider: string,
  id: string,
  api: TApi,
): PiAi.Model<TApi> | undefined {
  const found = models.getModel(provider, id);
  return found && pi.hasApi(found, api) ? (found as PiAi.Model<TApi>) : undefined;
}

/** A Pi model Mike describes itself; reasoning fields are the target's own. */
export function describedModel<TApi extends PiAi.Api>(
  api: TApi,
  provider: string,
  id: string,
  baseUrl: string,
  extra: Partial<PiAi.Model<TApi>> = {},
): PiAi.Model<TApi> {
  return {
    id,
    name: id,
    api,
    provider,
    baseUrl,
    reasoning: false,
    input: ["text"],
    cost: ZERO_COST,
    contextWindow: 200_000,
    maxTokens: 64_000,
    ...extra,
  } as PiAi.Model<TApi>;
}

/** An Anthropic model of Pi's catalog under another endpoint, or one described like claudeTarget's. */
export function anthropicModel(pi: LoadedPi, id: string, baseUrl: string): PiAi.Model<"anthropic-messages"> {
  const catalog = catalogModel(pi, "anthropic", id, "anthropic-messages");
  return {
    ...(catalog ?? describedModel("anthropic-messages", MIKE_PROVIDERS.anthropic, id, baseUrl, { reasoning: true, maxTokens: 4_096 })),
    provider: MIKE_PROVIDERS.anthropic,
    baseUrl,
    compat: {
      ...catalog?.compat,
      supportsMidConvoEffort: false,
      allowedFallbackModels: undefined,
      supportsMessageThreads: false,
      supportsMidConvoToolChanges: false,
    },
  };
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
    headers: { ...NO_AMBIENT_OPENAI_HEADERS, ...NO_SESSION_HEADERS },
    sendSessionId: true,
    supportsReasoning: true,
    replayReasoning: false,
    courtlistenerCitationReminder: true,
    tolerateTextToolCalls: false,
    patchPayload: storeAsTheWebDoes(),
    webSearch: "openai",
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
        // Mid-conversation tool changes add a placeholder deferred tool and
        // the inline-tools beta to every request; Mike never changes tools
        // mid-conversation, and the AI SDK sends neither.
        supportsMidConvoToolChanges: false,
      },
    },
    apiKey,
    headers: {},
    supportsReasoning: true,
    replayReasoning: false,
    courtlistenerCitationReminder: false,
    tolerateTextToolCalls: false,
    sourceCachePoint: "anthropic",
    // Only Anthropic itself runs the search, as on the web; Foundry, Vertex
    // and OpenCode Go do not get it.
    webSearch: "anthropic",
  };
}

/**
 * A Chat Completions endpoint as @ai-sdk/openai-compatible speaks to it: the
 * system role, `max_tokens` unless declared otherwise, no `store`, and no
 * reasoning fields (each adapter sets supportsReasoning false).
 */
export function compatibleModel(args: {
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
      // Whatever the host, as @ai-sdk/openai-compatible sends neither.
      sendSessionAffinityHeaders: false,
      promptCacheKeyMode: "disabled",
    },
  };
}

export function keyHeaders(apiKey: string | null | undefined): {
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
    reasoningControls: false,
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
    reasoningControls: false,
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
    reasoningControls: false,
    replayReasoning: false,
    courtlistenerCitationReminder: false,
    tolerateTextToolCalls: false,
  };
}

/** The targets this module defines; targets.ts adds the other providers'. */
export const OWN_TARGETS = {
  openai: openaiTarget,
  claude: claudeTarget,
  custom: customTarget,
  "openai-compatible": configuredTarget,
  ollama: ollamaTarget,
} satisfies Partial<Record<Provider, TargetBuilder>>;
