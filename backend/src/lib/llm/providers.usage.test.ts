import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { StreamChatParams } from "./types";
import { completeWithProvider, streamWithProvider } from "./providers";
import { bufferedUsageForTests, setUsageWriterForTests } from "./usageRecorder";

const { streamAiSdk, completeAiSdkText } = vi.hoisted(() => ({
  streamAiSdk: vi.fn(),
  completeAiSdkText: vi.fn(),
}));
vi.mock("./aiSdk.js", () => ({ streamAiSdk, completeAiSdkText }));
vi.mock("./sdkProviders.js", () => ({
  createProviderAdapter: vi.fn(async () => ({})),
}));


const usage = { userId: "user-1", orgId: null, surface: "chat" as const };
const tokens = { inputTokens: 40, outputTokens: 10, cacheReadTokens: 20 };

beforeEach(() => setUsageWriterForTests(async () => {}));
afterEach(() => {
  setUsageWriterForTests(null);
  vi.clearAllMocks();
});

it("records each step of a streamed turn and still hands it to the caller", async () => {
  streamAiSdk.mockImplementation(async (params: StreamChatParams) => {
    params.callbacks?.onUsage?.(tokens, "tool-calls");
    params.callbacks?.onUsage?.(tokens, "stop");
    return { fullText: "done" };
  });
  const onUsage = vi.fn();

  await streamWithProvider({
    model: "claude-sonnet-5-5",
    systemPrompt: "",
    messages: [{ role: "user", content: "hi" }],
    apiKeys: { claude: "k", keySources: { claude: "user" } },
    callbacks: { onUsage },
    usage,
  });

  expect(onUsage).toHaveBeenCalledTimes(2);
  expect(bufferedUsageForTests()).toEqual([
    expect.objectContaining({
      user_id: "user-1",
      org_id: null,
      model: "claude-sonnet-5-5",
      provider: "claude",
      key_source: "user",
      surface: "chat",
      requests: 2,
      input_tokens: 40,
      cache_read_tokens: 40,
      output_tokens: 20,
    }),
  ]);
});

it("records the request a retry makes", async () => {
  streamAiSdk
    .mockRejectedValueOnce(new Error("Invalid reasoning; supported values are: 'low'"))
    .mockImplementationOnce(async (params: StreamChatParams) => {
      params.callbacks?.onUsage?.(tokens, "stop");
      return { fullText: "done" };
    });

  await streamWithProvider({
    model: "claude-sonnet-5-5",
    systemPrompt: "",
    messages: [{ role: "user", content: "hi" }],
    reasoning: "high",
    usage,
  });

  expect(streamAiSdk).toHaveBeenCalledTimes(2);
  expect(bufferedUsageForTests()).toEqual([expect.objectContaining({ requests: 1 })]);
});

it("records nothing for a call without a usage context", async () => {
  streamAiSdk.mockImplementation(async (params: StreamChatParams) => {
    params.callbacks?.onUsage?.(tokens, "stop");
    return { fullText: "done" };
  });
  await streamWithProvider({ model: "claude-sonnet-5-5", systemPrompt: "", messages: [] });
  expect(bufferedUsageForTests()).toEqual([]);
});

it("records a completion's tokens", async () => {
  completeAiSdkText.mockImplementation(
    async (params: { onUsage?: (usage: typeof tokens) => void }) => {
      params.onUsage?.(tokens);
      return "A title";
    },
  );

  await expect(
    completeWithProvider({
      model: "gpt-6-luna",
      user: "Name this",
      usage: { ...usage, orgId: "org-1", surface: "chat_title" },
    }),
  ).resolves.toBe("A title");

  expect(bufferedUsageForTests()).toEqual([
    expect.objectContaining({
      org_id: "org-1",
      provider: "openai",
      key_source: "env",
      surface: "chat_title",
      requests: 1,
    }),
  ]);
});
