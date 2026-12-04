// Credentials, endpoints and access checks shared by both model layers
// (providers.ts builds AI SDK adapters from them, pi/models.ts Pi requests).
// Nothing here may import a model SDK.
import { isBlockedDestinationError } from "../blockedDestination";
import { log, tpl } from "../log";
import { guardedFetch } from "../mcp/client";
import { UserFacingError } from "../userFacingError";
import { CUSTOM_ENDPOINT_URL_LABEL } from "./cloudProviders";
import {
  ACCOUNT_MODEL_LABELS,
  accountModelPrefix,
  isSafeAccountModel,
  openCodeGoModelId,
  providerForModel,
} from "./models";
import { ProviderConfigurationError, type ProviderKeySource } from "./providerErrors";
import { getConfiguredModel } from "./registry";
import type { ApiKeyName, ConfiguredModel, Provider, UserApiKeys } from "./types";

// Env aliases a provider also answers to. CLAUDE_API_KEY is accepted by
// envApiKey("claude") in lib/providerCredentials/store.ts, which decides
// whether Settings reports the key as configured — without the same alias here
// a deployment that only sets CLAUDE_API_KEY showed a green key and then
// failed every request with "not configured".
const ENVIRONMENT_KEY_ALIASES: Record<string, string[]> = {
  ANTHROPIC_API_KEY: ["CLAUDE_API_KEY"],
};

/**
 * A provider with no key: neither the user's own nor the deployment's. The
 * user is told where THEY can fix it; the environment variables that would
 * fix it are the operator's configuration, so they go to the server log,
 * never into a message every user of a hosted deployment can read.
 */
export function keyNotConfigured(label: string, operatorHint: string): UserFacingError {
  log.warn(tpl`[llm] ${label} API key is not configured. ${operatorHint}`);
  return new ProviderConfigurationError(
    `The ${label} API key is not configured. Add your own key in Settings → API Keys or contact your administrator.`,
  );
}

export function requiredKey(
  label: string,
  environmentVariable: string,
  override?: string | null,
): string {
  const key =
    override?.trim() ||
    process.env[environmentVariable]?.trim() ||
    (ENVIRONMENT_KEY_ALIASES[environmentVariable] ?? [])
      .map((alias) => process.env[alias]?.trim())
      .find((value) => !!value) ||
    "";
  if (!key) {
    throw keyNotConfigured(label, `Set ${environmentVariable}.`);
  }
  return key;
}

/**
 * Whose key a call for `provider` sends. The credential store lays saved
 * keys over the environment's, so `apiKeys[provider]` is often the
 * deployment's own key, and keySources says which (see UserApiKeys). An
 * empty entry means requiredKey, routerKey or the cloud credential helpers
 * fall back to the environment: the deployment's key too. A key without a
 * recorded origin (built outside the store) counts as the user's, the quiet
 * default: a refusal is then logged, never reported.
 */
export function keySourceFor(
  apiKeys: UserApiKeys | undefined,
  provider: ApiKeyName,
): ProviderKeySource {
  if (!apiKeys?.[provider]?.trim()) return "deployment";
  const origin = apiKeys.keySources?.[provider];
  if (origin === "env") return "deployment";
  return origin === "org" ? "org" : "user";
}

const PROVIDER_TURNED_OFF =
  "This model provider is turned off. Turn it on in Settings → API Keys or select another model.";

/**
 * The provider that serves `model`, once the user may use it: not turned
 * off, and (last line of defence behind resolveModel and the save-time check)
 * not a malformed account model id. Some SDKs (Vertex) put the model id into
 * the request URL unencoded, so a malformed id must never reach a provider,
 * whatever path it came from.
 */
export function usableProviderFor(model: string, apiKeys?: UserApiKeys): Provider {
  const provider = providerForModel(model);
  if (apiKeys?.disabledProviders?.includes(provider)) {
    throw new ProviderConfigurationError(PROVIDER_TURNED_OFF);
  }
  const accountPrefix = accountModelPrefix(model);
  if (accountPrefix === provider && !isSafeAccountModel(model)) {
    throw new ProviderConfigurationError(
      `This is not a valid ${ACCOUNT_MODEL_LABELS[accountPrefix]} model id. Choose a model saved in Model Providers.`,
    );
  }
  return provider;
}

const CUSTOM_ENDPOINT_BLOCKED_MESSAGE =
  "Your OpenAI-compatible endpoint's base URL does not resolve to a public address. Update it in Model Providers or select another model.";

/**
 * Egress for a user-supplied base URL: https only, never a private or
 * metadata address, pinned to the address that was validated. `send` is the
 * guarded request; this only renames its refusal.
 */
export async function withCustomEndpointGuard(
  send: (guarded: typeof fetch) => Promise<Response>,
): Promise<Response> {
  try {
    return await send((url, options) =>
      guardedFetch(url, options, { label: CUSTOM_ENDPOINT_URL_LABEL }),
    );
  } catch (error) {
    // The base URL passed the save-time checks but now resolves to a
    // private or metadata address. That is the user's configuration to fix,
    // so say so instead of surfacing an internal error (or retrying it as a
    // network failure).
    if (isBlockedDestinationError(error)) {
      throw new UserFacingError(CUSTOM_ENDPOINT_BLOCKED_MESSAGE, {
        cause: error,
      });
    }
    throw error;
  }
}

export function configuredModelOrThrow(id: string, apiKeys?: UserApiKeys): ConfiguredModel {
  const configured = getConfiguredModel(id);
  if (!configured) {
    throw new Error(
      `Model ${id} is not declared in MIKE_MODEL_CONFIG_JSON.`,
    );
  }
  if (!configured.baseUrl?.trim()) {
    throw new Error(`Configured model ${id} is missing a baseUrl.`);
  }
  if (configured.apiKeyProvider && apiKeys?.disabledProviders?.includes(configured.apiKeyProvider)) {
    throw new ProviderConfigurationError(PROVIDER_TURNED_OFF);
  }
  return configured;
}

/**
 * Whose key a declared model sends, in apiKeyForConfiguredModel's order: a
 * key written into the declaration is the deployment's, then the user's own
 * key for apiKeyProvider, then the deployment's apiKeyEnv.
 */
export function configuredModelKeySource(
  configured: ConfiguredModel,
  apiKeys?: UserApiKeys,
): ProviderKeySource {
  if (configured.apiKey?.trim() || !configured.apiKeyProvider) return "deployment";
  return keySourceFor(apiKeys, configured.apiKeyProvider);
}

export function ollamaBaseUrl(): string {
  return (
    process.env.OLLAMA_BASE_URL?.trim() || "http://localhost:11434/v1"
  ).replace(/\/$/, "");
}

export function ollamaModelName(model: string): string {
  const tag = model.replace(/^ollama\/?/, "");
  return tag || process.env.OLLAMA_MODEL?.trim() || "qwen3.6";
}

export function ollamaAuthHeaders(): Record<string, string> {
  const key = process.env.OLLAMA_API_KEY?.trim();
  return key ? { Authorization: `Bearer ${key}` } : {};
}

/** A base URL from the environment, without trailing slashes, or undefined. */
export function environmentBaseUrl(name: string): string | undefined {
  return process.env[name]?.trim().replace(/\/+$/, "") || undefined;
}

export type RouterProvider = Extract<Provider, "openrouter" | "vercel" | "opencode-go">;

export const ROUTER_LABELS: Record<RouterProvider, string> = {
  openrouter: "OpenRouter",
  vercel: "Vercel AI Gateway",
  "opencode-go": "OpenCode Go",
};

const ROUTER_KEY_ENV_HINTS: Record<RouterProvider, string> = {
  openrouter: "OPENROUTER_API_KEY",
  vercel: "AI_GATEWAY_API_KEY",
  "opencode-go": "OPENCODE_API_KEY",
};

export function openRouterBaseUrl(): string {
  return (
    process.env.OPENROUTER_BASE_URL?.trim().replace(/\/+$/, "") ||
    "https://openrouter.ai/api/v1"
  );
}

export function openCodeGoBaseUrl(): string {
  return (
    process.env.OPENCODE_GO_BASE_URL?.trim().replace(/\/+$/, "") ||
    "https://opencode.ai/zen/go/v1"
  );
}

export function vercelGatewayBaseUrl(): string | undefined {
  return process.env.VERCEL_AI_GATEWAY_BASE_URL?.trim().replace(/\/+$/, "") || undefined;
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

export function routerKey(provider: RouterProvider, apiKeys?: UserApiKeys): string {
  const key =
    routerUserKey(provider, apiKeys)?.trim() || routerEnvironmentKey(provider);
  if (!key) {
    throw keyNotConfigured(ROUTER_LABELS[provider], `Set ${ROUTER_KEY_ENV_HINTS[provider]}.`);
  }
  return key;
}

export function unsupportedOpenCodeGoModel(model: string): Error {
  return new Error(
    `OpenCode Go model ${openCodeGoModelId(model)} requires a protocol Mike does not support yet. Select a model listed under Model Selections for OpenCode Go in Settings → API Keys.`,
  );
}

