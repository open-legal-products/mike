// List prices of the catalogue's models, for the usage page's estimates.
//
// Each entry is US dollars per million tokens, as the provider's own pricing
// page prints it (standard tier, no batch or priority discount). An estimate
// is only that: the key's provider bills the usage, and its invoice is the
// real amount. A model with no entry here (a router's own model, a declared
// endpoint, Ollama, a model the provider has not priced) is shown with its
// tokens only.
//
// Adding a model to the catalogue in models.ts means adding its price here
// or listing it in UNPRICED_CATALOGUE_MODELS (modelPrices.test.ts checks).

import { getConfiguredModel } from "./registry";
import type { TokenUsage } from "./types";

export type ModelPrice = {
    /** Input tokens that were neither read from nor written to a cache. */
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
};

// Sources:
//   Anthropic  https://platform.claude.com/docs/en/about-claude/pricing
//   Google     https://ai.google.dev/gemini-api/docs/pricing
//   OpenAI     https://developers.openai.com/api/docs/pricing
//   Mistral    https://docs.mistral.ai/inference/pricing

/**
 * Dollars per million tokens. Cache writes are the rate for the default
 * cache lifetime Mike requests; providers that cache implicitly (Google,
 * Mistral) bill a cache write as ordinary input.
 */
export const MODEL_PRICES: Readonly<Record<string, ModelPrice>> = {
    // Anthropic
    "claude-fable-5-1": { input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5 },
    "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
    "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
    "claude-haiku-4-5": { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
    // Google
    "gemini-3.8-flash": { input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0.75 },
    "gemini-3.1-pro-preview": { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 2 },
    "gemini-3.5-flash-lite": { input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0.3 },
    // OpenAI
    "gpt-6-astra": { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
    "gpt-6.1-sol": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
    "gpt-6-luna": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
    // Mistral
    "mistral-large-4": { input: 0.7, output: 2.1, cacheRead: 0.07, cacheWrite: 0.7 },
    "mistral-small-2603": { input: 0.15, output: 0.6, cacheRead: 0.015, cacheWrite: 0.15 },
};

/** Catalogue models the provider's pricing page gives no price for. */
export const UNPRICED_CATALOGUE_MODELS: readonly string[] = ["mistral-medium-3-5"];

const CLOUD_VENDOR_PREFIX = /^(?:[a-z]+(?:-[a-z]+)*\.)?(?:anthropic|openai|google|mistral)\./;

/**
 * A model id as the price table names it: without the router or cloud
 * prefix it was addressed through, and without a pinned version.
 *
 *   openrouter/anthropic/claude-sonnet-5.5       claude-sonnet-5-5
 *   bedrock/us.anthropic.claude-opus-5-5-v1:0    claude-opus-5-5
 *   vertex/anthropic:claude-opus-5-5@20260101    claude-opus-5-5
 *   vercel/openai/gpt-6.1-sol                    gpt-6.1-sol
 */
export function canonicalModelId(modelId: string): string {
    let id = modelId.trim().split("/").at(-1) ?? "";
    id = id
        .replace(/^(?:anthropic|openai|gemini|google|mistral(?:ai)?):/, "")
        .replace(CLOUD_VENDOR_PREFIX, "")
        .replace(/@.*$/, "")
        .replace(/-v\d+(?::\d+)?$/, "");
    if (id.startsWith("claude-")) {
        id = id.replace(/\./g, "-").replace(/-20\d{6}$/, "");
    }
    return id;
}

/** The list price of `modelId`, or null when it has none. */
export function listPriceFor(modelId: string): ModelPrice | null {
    // Ollama and declared endpoints run wherever the operator points them.
    if (modelId.startsWith("ollama") || getConfiguredModel(modelId)) return null;
    return MODEL_PRICES[canonicalModelId(modelId)] ?? null;
}

/** Tokens as the usage page counts them: input excludes the cached prompt. */
export type UsageTokens = {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
};

/**
 * A call's tokens split into the four priced kinds. Both model layers count
 * cache reads and writes inside `inputTokens`, so they are taken out of it.
 */
export function usageTokensOf(usage: TokenUsage): UsageTokens {
    const whole = (value: number | undefined) =>
        Number.isFinite(value) && (value as number) > 0 ? Math.round(value as number) : 0;
    const cacheReadTokens = whole(usage.cacheReadTokens);
    const cacheWriteTokens = whole(usage.cacheWriteTokens);
    return {
        inputTokens: Math.max(0, whole(usage.inputTokens) - cacheReadTokens - cacheWriteTokens),
        outputTokens: whole(usage.outputTokens),
        cacheReadTokens,
        cacheWriteTokens,
    };
}

/**
 * What `tokens` of `modelId` cost at list price, in micro-dollars (millionths
 * of a dollar), or null when the model has no price.
 */
export function listPriceCostMicros(modelId: string, tokens: UsageTokens): number | null {
    const price = listPriceFor(modelId);
    if (!price) return null;
    // Dollars per million tokens are micro-dollars per token.
    return Math.round(
        tokens.inputTokens * price.input +
            tokens.outputTokens * price.output +
            tokens.cacheReadTokens * price.cacheRead +
            tokens.cacheWriteTokens * price.cacheWrite,
    );
}
