import { getConfiguredModel } from "./registry";
import { REASONING_LEVELS, type Provider, type ReasoningLevel } from "./types";

// ---------------------------------------------------------------------------
// Canonical model IDs
// ---------------------------------------------------------------------------
// Main-chat tier (top-end) — user picks one of these per message.
export const CLAUDE_MAIN_MODELS = [
    "claude-fable-5-1",
    "claude-opus-5-5",
    "claude-sonnet-5-5",
] as const;
export const GEMINI_MAIN_MODELS = [
    "gemini-3.8-flash",
    "gemini-3.1-pro-preview",
] as const;
export const OPENAI_MAIN_MODELS = [
    "gpt-6-astra",
    "gpt-6.1-sol",
    "gpt-6-luna",
] as const;
export const MISTRAL_MAIN_MODELS = [
    "mistral-large-4",
    "mistral-medium-3-5",
    "mistral-small-2603",
] as const;
// Ollama models are detected dynamically (see GET /models/ollama). Any id of
// the form "ollama/<tag>" is valid — see providerForModel / resolveModel.

// Mid-tier (used for tabular review) — user picks one in account settings.
export const CLAUDE_MID_MODELS = ["claude-sonnet-5-5"] as const;
export const GEMINI_MID_MODELS = ["gemini-3.8-flash"] as const;
export const OPENAI_MID_MODELS = ["gpt-6.1-sol"] as const;
export const MISTRAL_MID_MODELS = [
    "mistral-medium-3-5",
    "mistral-small-2603",
] as const;

// Low-tier (used for title generation, lightweight extractions) — user picks
// one in account settings.
export const CLAUDE_LOW_MODELS = ["claude-haiku-4-5"] as const;
export const GEMINI_LOW_MODELS = ["gemini-3.5-flash-lite"] as const;
export const OPENAI_LOW_MODELS = ["gpt-6-luna"] as const;
export const MISTRAL_LOW_MODELS = ["mistral-small-2603"] as const;

const STANDARD_REASONING_LEVELS: readonly ReasoningLevel[] =
    REASONING_LEVELS.filter((level) => level !== "max");
const ALWAYS_REASONING_LEVELS: readonly ReasoningLevel[] =
    REASONING_LEVELS.filter((level) => level !== "none");

/** Explicit AI SDK reasoning levels supported by the selected model family. */
export function reasoningLevelsForModel(
    model: string,
): readonly ReasoningLevel[] {
    const catalogId = model.startsWith("bedrock/")
        ? // Bedrock names Claude "anthropic.claude-…", optionally behind a
          // cross-region inference-profile prefix ("us.", "us-gov.") or at
          // the end of an inference-profile ARN, after its last "/".
          model
              .split("/")
              .at(-1)!
              .replace(/^(?:[a-z]+(?:-[a-z]+)*\.)?anthropic\./, "")
        : model
              .replace(/^(?:openrouter|vercel)\//, "")
              // An explicit protocol is not part of the model name.
              .replace(
                  /^((?:vertex|azure-foundry)\/)(?:anthropic|openai|gemini):/,
                  "$1",
              )
              // Vertex pins Claude versions as "claude-opus-5-5@20260101".
              .replace(/^(vertex\/[^@]+)@/, "$1-");
    // Astra, Sol 6.1, and current Fable/Opus cannot disable thinking.
    if (
        /(?:^|\/)(?:gpt-6-astra|gpt-6\.1-sol|claude-fable-5-1|claude-opus-5-5)(?:$|-)/.test(
            catalogId,
        )
    ) {
        return catalogId.includes("claude-")
            ? STANDARD_REASONING_LEVELS.filter((level) => level !== "none")
            : ALWAYS_REASONING_LEVELS;
    }
    if (/(?:^|\/)gpt-(?:5\.6|6(?:\.1)?)(?:-|$)/.test(catalogId)) {
        return REASONING_LEVELS;
    }
    if (/(?:^|\/)mistral-(?:large-4|medium-3-5|small-2603)$/.test(catalogId)) {
        return ["none", "high"];
    }
    return STANDARD_REASONING_LEVELS;
}

/** Move a stale saved level to the nearest level supported by the model. */
export function normalizeReasoningLevelForModel(
    model: string,
    reasoning: ReasoningLevel | undefined,
): ReasoningLevel | undefined {
    if (!reasoning) return undefined;
    const supported = reasoningLevelsForModel(model);
    if (supported.includes(reasoning)) return reasoning;
    const requestedIndex = REASONING_LEVELS.indexOf(reasoning);
    return supported.reduce((nearest, candidate) => {
        const nearestDistance = Math.abs(
            REASONING_LEVELS.indexOf(nearest) - requestedIndex,
        );
        const candidateDistance = Math.abs(
            REASONING_LEVELS.indexOf(candidate) - requestedIndex,
        );
        return candidateDistance <= nearestDistance ? candidate : nearest;
    }, supported[0] ?? "high");
}

// OpenCode Go publishes one catalog across three incompatible wire protocols:
// OpenAI Responses, Anthropic Messages, and OpenAI Chat Completions. The live
// /models payload does not identify a model's protocol, so keep these lists
// fail-closed and in sync with https://opencode.ai/docs/go/#endpoints. A new
// catalog entry is not offered until Mike can actually speak its protocol.
export const OPENCODE_GO_CHAT_COMPLETIONS_MODEL_IDS: ReadonlySet<string> =
    new Set([
        "glm-5",
        "glm-5.1",
        "glm-5.2",
        "glm-5.3",
        "kimi-k2.6",
        "kimi-k2.7-code",
        "kimi-k3",
        "deepseek-v4-pro",
        "deepseek-v4-flash",
        "mimo-v2.5",
        "mimo-v2.5-pro",
        "hy3",
    ]);

export const OPENCODE_GO_MESSAGES_MODEL_IDS: ReadonlySet<string> = new Set([
    "minimax-m3",
    "minimax-m2.7",
    "minimax-m2.5",
    "qwen3.8-max",
    "qwen3.7-max",
    "qwen3.7-plus",
    "qwen3.6-plus",
]);

const ALL_MODELS = new Set<string>([
    ...CLAUDE_MAIN_MODELS,
    ...GEMINI_MAIN_MODELS,
    ...OPENAI_MAIN_MODELS,
    ...MISTRAL_MAIN_MODELS,
    ...CLAUDE_MID_MODELS,
    ...GEMINI_MID_MODELS,
    ...OPENAI_MID_MODELS,
    ...MISTRAL_MID_MODELS,
    ...CLAUDE_LOW_MODELS,
    ...GEMINI_LOW_MODELS,
    ...OPENAI_LOW_MODELS,
    ...MISTRAL_LOW_MODELS,
]);

/** Every statically catalogued model id, for callers that offer a model picker. */
export function builtInModelIds(): string[] {
    return [...ALL_MODELS];
}

// ---------------------------------------------------------------------------
// Earlier-turn replay
// ---------------------------------------------------------------------------

/**
 * Whether this model withdraws its own earlier answer when a later turn shows
 * it only a text record of that answer's tool calls: it takes the record for
 * words it wrote and the answer for one it made up. Measured, not assumed:
 * Claude Sonnet 5.5 did so on every follow-up tried, on any route to it
 * (direct, Bedrock, Vertex, a router). The other models tried (Claude Fable
 * 5.1 and Haiku 4.5, GPT 6.1 Sol) did not, and the remedy changes how they
 * answer, so it is applied to this model only.
 */
export function disownsReplayedToolRecord(model: string): boolean {
    return /claude-sonnet-5[-.]5(?![0-9])/.test(model);
}

// ---------------------------------------------------------------------------
// Provider inference
// ---------------------------------------------------------------------------

export function providerForModel(model: string): Provider {
    // Deployment-declared models win over the prefix rules so an operator can
    // name a self-hosted endpoint whatever they like.
    const configured = getConfiguredModel(model);
    if (configured) return configured.provider;
    if (model.startsWith("ollama")) return "ollama";
    if (model.startsWith("openrouter/")) return "openrouter";
    if (model.startsWith("vercel/")) return "vercel";
    if (model.startsWith("opencode-go/")) return "opencode-go";
    if (model.startsWith("bedrock/")) return "bedrock";
    if (model.startsWith("azure/")) return "azure";
    if (model.startsWith("azure-foundry/")) return "azure-foundry";
    if (model.startsWith("vertex/")) return "vertex";
    if (model.startsWith("xai/")) return "xai";
    if (model.startsWith("custom/")) return "custom";
    if (model.startsWith("claude")) return "claude";
    if (model.startsWith("gemini")) return "gemini";
    if (model.startsWith("gpt-")) return "openai";
    if (model.startsWith("mistral-")) return "mistral";
    throw new Error(`Unknown model id: ${model}`);
}

// Renamed/retired static ids → their current equivalents. Stored preferences
// and localStorage selections outlive catalog renames; mapping here keeps an
// old saved value working instead of silently kicking it to the fallback.
export const LEGACY_MODEL_IDS: Record<string, string> = {
    "claude-fable-5": "claude-fable-5-1",
    "claude-opus-5": "claude-opus-5-5",
    "claude-opus-4-8": "claude-opus-5-5",
    "claude-opus-4-7": "claude-opus-5-5",
    "claude-sonnet-5": "claude-sonnet-5-5",
    "claude-sonnet-4-6": "claude-sonnet-5-5",
    "gemini-3.7-flash": "gemini-3.8-flash",
    "gemini-3.6-flash": "gemini-3.8-flash",
    "gemini-3.5-flash": "gemini-3.8-flash",
    "gemini-3-flash-preview": "gemini-3.8-flash",
    "gemini-3.1-flash-lite": "gemini-3.5-flash-lite",
    "gemini-3.1-flash-lite-preview": "gemini-3.5-flash-lite",
    "gpt-5.6-sol": "gpt-6-astra",
    "gpt-5.6-terra": "gpt-6.1-sol",
    "gpt-5.6-luna": "gpt-6-luna",
    "gpt-5.5": "gpt-6.1-sol",
    "gpt-5.4": "gpt-6.1-sol",
    "gpt-5.4-mini": "gpt-6-luna",
    "gpt-5.4-lite": "gpt-6-luna",
};

// ---------------------------------------------------------------------------
// Account-specific model ids
// ---------------------------------------------------------------------------
/**
 * Providers whose model ids are account-specific (no published catalog), so
 * Mike accepts whatever id the user typed — subject to the grammar below.
 */
export const ACCOUNT_MODEL_PREFIXES = [
    "bedrock",
    "azure",
    "azure-foundry",
    "vertex",
    "xai",
    "custom",
] as const;
export type AccountModelPrefix = (typeof ACCOUNT_MODEL_PREFIXES)[number];

/** Each account-specific provider as the settings UI names it. */
export const ACCOUNT_MODEL_LABELS: Record<AccountModelPrefix, string> = {
    bedrock: "Amazon Bedrock",
    azure: "Azure OpenAI",
    "azure-foundry": "Azure AI Foundry",
    vertex: "Google Vertex AI",
    xai: "xAI",
    custom: "OpenAI-compatible endpoint",
};

const MAX_ACCOUNT_MODEL_ID_LENGTH = 200;
// One "/"-separated segment of an account-specific id. Letters, digits and
// the punctuation real ids use: "." (us.anthropic.claude-…), ":" (ARNs,
// "llama3.1:8b"), "@" (Vertex version pins), "_", "-" and "+". Everything
// that changes how a URL is parsed — "?", "#", "%", backslash, whitespace and
// control characters — is outside the set.
const ACCOUNT_MODEL_ID_SEGMENT_RE = /^[A-Za-z0-9._:@+-]+$/;

/**
 * True when `id` (without the app-level prefix) is a well-formed model id for
 * an account-specific provider. Some SDKs interpolate the id into the request
 * URL unencoded (@ai-sdk/google-vertex builds
 * `…/publishers/anthropic/models/${id}:rawPredict`), so an id is a path: it
 * must not contain empty, "." or ".." segments or URL metacharacters.
 *
 * Vertex is stricter still: Claude and Gemini ids are a single path segment,
 * and partner models are exactly "publisher/model".
 */
export function isSafeAccountModelId(
    prefix: AccountModelPrefix,
    id: string,
): boolean {
    if (!id || id.length > MAX_ACCOUNT_MODEL_ID_LENGTH) return false;
    // Protocol prefixes are removed before the id reaches the provider.
    // Validate that resulting path too, so "anthropic:.." cannot hide dots.
    const explicitProtocol =
        prefix === "vertex" || prefix === "azure-foundry"
            ? /^(anthropic|openai|gemini):/.exec(id)
            : null;
    const providerId = explicitProtocol
        ? id.slice(explicitProtocol[0].length)
        : id;
    const segments = providerId.split("/");
    if (
        segments.some(
            (segment) =>
                !ACCOUNT_MODEL_ID_SEGMENT_RE.test(segment) ||
                /^\.+$/.test(segment),
        )
    ) {
        return false;
    }
    if (prefix === "vertex") {
        if (segments.length > 2) return false;
        if (
            segments.length === 2 &&
            (explicitProtocol
                ? explicitProtocol[1] !== "openai"
                : providerId.startsWith("claude"))
        ) return false;
    }
    return true;
}

/** The account-specific prefix of an app-level model id, if it has one. */
export function accountModelPrefix(model: string): AccountModelPrefix | null {
    // "azure-foundry/" does not start with "azure/": the trailing slash keeps
    // the prefixes from shadowing each other.
    return (
        ACCOUNT_MODEL_PREFIXES.find((prefix) =>
            model.startsWith(`${prefix}/`),
        ) ?? null
    );
}

/** isSafeAccountModelId for an app-level id ("vertex/claude-opus-5-5"). */
export function isSafeAccountModel(model: string): boolean {
    const prefix = accountModelPrefix(model);
    return (
        prefix !== null &&
        isSafeAccountModelId(prefix, model.slice(prefix.length + 1))
    );
}

export function resolveModel(
    id: string | null | undefined,
    fallback: string,
): string {
    const canonical =
        id && getConfiguredModel(id)
            ? id
            : id
              ? (LEGACY_MODEL_IDS[id] ?? id)
              : id;
    if (
        canonical &&
        (ALL_MODELS.has(canonical) ||
            getConfiguredModel(canonical) !== null ||
            canonical.startsWith("ollama/") ||
            /^(?:openrouter|vercel)\/[^\s/]+\/[^\s]+$/.test(canonical) ||
            // OpenCode Go's catalog ids are single-segment ("glm-5"), not the
            // vendor/model pairs OpenRouter and Vercel publish.
            /^opencode-go\/[^\s]+$/.test(canonical) ||
            // Bedrock and Vertex model ids, Azure deployment names and the
            // models behind a custom endpoint are account-specific, and xAI's
            // catalog is read live, so those are accepted by shape too — but
            // only by a strict shape, because some of them end up in a URL.
            isSafeAccountModel(canonical))
    )
        return canonical;
    return fallback;
}

export function openRouterModelId(model: string): string {
    return model.replace(/^openrouter\//, "");
}

export function vercelModelId(model: string): string {
    return model.replace(/^vercel\//, "");
}

/** Bedrock model or inference-profile id, without the app-level prefix. */
export function bedrockModelId(model: string): string {
    return model.replace(/^bedrock\//, "");
}

/** Azure OpenAI deployment name, without the app-level prefix. */
export function azureDeploymentName(model: string): string {
    return model.replace(/^azure\//, "");
}

// Vertex AI and Azure AI Foundry serve several wire protocols, and neither
// tells an API key which one a model speaks. Mike infers it from the name,
// and a saved id can state it outright for names the inference gets wrong:
// "anthropic:prod-sonnet", "openai:mistral-large-2411", "gemini:my-tuned-model".
const EXPLICIT_PROTOCOL_RE = /^(anthropic|openai|gemini):/;

type ExplicitProtocol = "anthropic" | "openai" | "gemini";

function splitExplicitProtocol(id: string): {
    protocol: ExplicitProtocol | null;
    id: string;
} {
    const match = EXPLICIT_PROTOCOL_RE.exec(id);
    return match
        ? {
              protocol: match[1] as ExplicitProtocol,
              id: id.slice(match[0].length),
          }
        : { protocol: null, id };
}

/**
 * Azure AI Foundry deployment name, without the app-level prefix or an
 * explicit protocol.
 */
export function azureFoundryDeploymentName(model: string): string {
    return splitExplicitProtocol(model.replace(/^azure-foundry\//, "")).id;
}

/**
 * Foundry serves Claude over the Anthropic Messages API and everything else
 * over Chat Completions. Without an explicit protocol it is read from the
 * deployment name, which defaults to the model name ("claude-opus-5-5").
 */
export function isAzureFoundryClaudeDeployment(model: string): boolean {
    const { protocol, id } = splitExplicitProtocol(
        model.replace(/^azure-foundry\//, ""),
    );
    if (protocol) return protocol === "anthropic";
    return /claude/i.test(id);
}

/** Vertex AI model id, without the app-level prefix or an explicit protocol. */
export function vertexModelId(model: string): string {
    return splitExplicitProtocol(model.replace(/^vertex\//, "")).id;
}

/**
 * Vertex AI speaks three protocols: Anthropic Messages for Claude
 * ("claude-opus-5-5@20260101"), OpenAI-compatible Chat Completions for
 * partner and open models, which are named publisher/model
 * ("meta/llama-4-maverick-maas"), and its own API for Gemini. An explicit
 * "openai:" means the Chat Completions endpoint.
 */
export function vertexModelProtocol(
    model: string,
): "anthropic" | "maas" | "gemini" {
    const { protocol, id } = splitExplicitProtocol(
        model.replace(/^vertex\//, ""),
    );
    if (protocol) return protocol === "openai" ? "maas" : protocol;
    if (id.startsWith("claude")) return "anthropic";
    return id.includes("/") ? "maas" : "gemini";
}

export function xaiModelId(model: string): string {
    return model.replace(/^xai\//, "");
}

/** Model name on a user's own endpoint, without the app-level prefix. */
export function customEndpointModelId(model: string): string {
    return model.replace(/^custom\//, "");
}

export function openCodeGoModelId(model: string): string {
    return model.replace(/^opencode-go\//, "");
}

export function isOpenCodeGoChatCompletionsModel(model: string): boolean {
    return OPENCODE_GO_CHAT_COMPLETIONS_MODEL_IDS.has(
        openCodeGoModelId(model),
    );
}

export function isOpenCodeGoMessagesModel(model: string): boolean {
    return OPENCODE_GO_MESSAGES_MODEL_IDS.has(openCodeGoModelId(model));
}

export function isSupportedOpenCodeGoModel(model: string): boolean {
    return (
        isOpenCodeGoChatCompletionsModel(model) ||
        isOpenCodeGoMessagesModel(model)
    );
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
