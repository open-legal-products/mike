import { afterEach, expect, it, vi } from "vitest";
import { completeWithProvider } from "./providers";

afterEach(() => {
  vi.unstubAllGlobals();
});

it("reports a completion's tokens from the provider's response", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "claude-haiku-4-5",
        content: [{ type: "text", text: "Lease review" }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: {
          input_tokens: 30,
          output_tokens: 4,
          cache_read_input_tokens: 50,
          cache_creation_input_tokens: 20,
        },
      }),
    ),
  );
  const onUsage = vi.fn();

  const text = await completeWithProvider({
    model: "claude-haiku-4-5",
    user: "Name this chat",
    apiKeys: { claude: "test-key" },
    onUsage,
  });

  expect(text).toBe("Lease review");
  expect(onUsage).toHaveBeenCalledTimes(1);
  // Input counts the whole prompt, the cached part included.
  expect(onUsage).toHaveBeenCalledWith({
    inputTokens: 100,
    outputTokens: 4,
    cacheReadTokens: 50,
    cacheWriteTokens: 20,
  });
});
