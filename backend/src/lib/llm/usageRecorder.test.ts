import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  bufferedUsageForTests,
  flushModelUsage,
  MAX_FAILED_USAGE_WRITES,
  recordModelUsage,
  setUsageWriterForTests,
  usageKeySource,
  type UsageRow,
} from "./usageRecorder";

const context = { userId: "user-1", orgId: "org-1", surface: "chat" as const };
const at = new Date("2026-12-09T10:00:00Z");

let written: UsageRow[][];

beforeEach(() => {
  written = [];
  setUsageWriterForTests(async (rows) => {
    written.push(rows);
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  setUsageWriterForTests(null);
  vi.restoreAllMocks();
});

describe("recordModelUsage", () => {
  it("adds requests of the same kind into one daily total", async () => {
    const usage = { inputTokens: 100, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 10 };
    recordModelUsage({ context, model: "claude-sonnet-5-5", usage, at });
    recordModelUsage({ context, model: "claude-sonnet-5-5", usage, at });
    recordModelUsage({ context: { ...context, surface: "chat_title" }, model: "claude-sonnet-5-5", usage, at });

    await flushModelUsage();

    expect(written).toHaveLength(1);
    expect(written[0]).toEqual([
      {
        user_id: "user-1",
        org_id: "org-1",
        day: "2026-12-09",
        model: "claude-sonnet-5-5",
        provider: "claude",
        key_source: "env",
        surface: "chat",
        requests: 2,
        input_tokens: 120,
        output_tokens: 40,
        cache_read_tokens: 60,
        cache_write_tokens: 20,
      },
      expect.objectContaining({ surface: "chat_title", requests: 1, input_tokens: 60 }),
    ]);
    expect(bufferedUsageForTests()).toEqual([]);
  });

  it("never throws, even for a model it cannot place", () => {
    expect(() =>
      recordModelUsage({ context, model: "no-such-model", usage: { inputTokens: 1, outputTokens: 1 } }),
    ).not.toThrow();
    expect(bufferedUsageForTests()).toEqual([]);
  });

  it("keeps totals a failed write could not store, then drops them after repeated failures", async () => {
    setUsageWriterForTests(async () => {
      throw new Error("database unavailable");
    });
    recordModelUsage({ context, model: "gpt-6-luna", usage: { inputTokens: 5, outputTokens: 5 }, at });

    for (let attempt = 1; attempt < MAX_FAILED_USAGE_WRITES; attempt++) {
      await flushModelUsage();
      expect(bufferedUsageForTests()).toHaveLength(1);
    }
    await flushModelUsage();
    expect(bufferedUsageForTests()).toEqual([]);
  });

  it("adds new requests onto totals kept from a failed write", async () => {
    let fail = true;
    setUsageWriterForTests(async (rows) => {
      if (fail) throw new Error("database unavailable");
      written.push(rows);
    });
    const usage = { inputTokens: 5, outputTokens: 5 };
    recordModelUsage({ context, model: "gpt-6-luna", usage, at });
    await flushModelUsage();
    recordModelUsage({ context, model: "gpt-6-luna", usage, at });
    fail = false;
    await flushModelUsage();
    expect(written).toEqual([[expect.objectContaining({ requests: 2, input_tokens: 10 })]]);
  });
});

describe("usageKeySource", () => {
  it("names whose key a call sends", () => {
    expect(usageKeySource("claude-opus-5-5", {})).toBe("env");
    expect(usageKeySource("claude-opus-5-5", { claude: "k", keySources: { claude: "user" } })).toBe("user");
    expect(usageKeySource("claude-opus-5-5", { claude: "k", keySources: { claude: "org" } })).toBe("org");
    expect(usageKeySource("claude-opus-5-5", { claude: "k", keySources: { claude: "env" } })).toBe("env");
    expect(usageKeySource("openrouter/openai/gpt-6-luna", { openrouter: "k" })).toBe("user");
    expect(usageKeySource("ollama/qwen3.6", { claude: "k" })).toBe("env");
  });
});
