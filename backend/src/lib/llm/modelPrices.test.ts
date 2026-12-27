import { describe, expect, it } from "vitest";
import { builtInModelIds } from "./models";
import {
  canonicalModelId,
  listPriceCostMicros,
  listPriceFor,
  MODEL_PRICES,
  UNPRICED_CATALOGUE_MODELS,
  usageTokensOf,
} from "./modelPrices";

describe("model price table", () => {
  it("prices every catalogue model, or lists it as having no published price", () => {
    const missing = builtInModelIds().filter(
      (model) => !MODEL_PRICES[model] && !UNPRICED_CATALOGUE_MODELS.includes(model),
    );
    expect(missing).toEqual([]);
  });

  it("states every rate as a finite, non-negative number", () => {
    for (const price of Object.values(MODEL_PRICES)) {
      for (const rate of [price.input, price.output, price.cacheRead, price.cacheWrite]) {
        expect(Number.isFinite(rate) && rate >= 0).toBe(true);
      }
    }
  });

  it.each([
    ["claude-opus-5-5", "claude-opus-5-5"],
    ["openrouter/anthropic/claude-sonnet-5.5", "claude-sonnet-5-5"],
    ["bedrock/us.anthropic.claude-opus-5-5-v1:0", "claude-opus-5-5"],
    ["vertex/anthropic:claude-opus-5-5@20260101", "claude-opus-5-5"],
    ["vercel/openai/gpt-6.1-sol", "gpt-6.1-sol"],
    ["azure/gpt-6-luna", "gpt-6-luna"],
  ])("names %s as %s", (id, canonical) => {
    expect(canonicalModelId(id)).toBe(canonical);
  });

  it("has no price for local or unknown models", () => {
    expect(listPriceFor("ollama/qwen3.6")).toBeNull();
    expect(listPriceFor("mistral-medium-3-5")).toBeNull();
    expect(listPriceFor("openrouter/meta/llama-5")).toBeNull();
  });
});

describe("usageTokensOf", () => {
  it("takes the cached prompt out of the input count", () => {
    expect(
      usageTokensOf({ inputTokens: 1_000, outputTokens: 50, cacheReadTokens: 600, cacheWriteTokens: 100 }),
    ).toEqual({ inputTokens: 300, outputTokens: 50, cacheReadTokens: 600, cacheWriteTokens: 100 });
  });

  it("never counts below zero or fractions", () => {
    expect(
      usageTokensOf({ inputTokens: 10, outputTokens: -3, cacheReadTokens: 40.6 }),
    ).toEqual({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 41, cacheWriteTokens: 0 });
  });
});

describe("listPriceCostMicros", () => {
  it("prices each kind of token at its own rate", () => {
    // claude-sonnet-5-5: $2 in, $10 out, $0.10 cache read, $2.50 cache write per million.
    expect(
      listPriceCostMicros("claude-sonnet-5-5", {
        inputTokens: 1_000_000,
        outputTokens: 100_000,
        cacheReadTokens: 1_000_000,
        cacheWriteTokens: 0,
      }),
    ).toBe(2_000_000 + 1_000_000 + 100_000);
  });

  it("has no cost for a model without a price", () => {
    expect(
      listPriceCostMicros("ollama/qwen3.6", {
        inputTokens: 10,
        outputTokens: 10,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      }),
    ).toBeNull();
  });
});
