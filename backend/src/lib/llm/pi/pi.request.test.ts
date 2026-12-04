/**
 * What the desktop model layer puts on the wire, read by a provider on
 * 127.0.0.1: credentials, headers, retention and caching fields, and that
 * nothing reaches a provider that was not asked for.
 */
import type { ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  anthropicAnswer,
  completionsAnswer,
  responsesAnswer,
  startLoopbackProvider,
  type LoopbackProvider,
  type LoopbackRequest,
} from "../__tests__/loopbackProvider";
import { resetModelRegistryCache } from "../registry";
import type { StreamChatParams } from "../types";
import { completePiText, streamPi } from "./index";
import { loadPi } from "./load";

const servers: LoopbackProvider[] = [];

async function provider(
  answer: (request: LoopbackRequest, res: ServerResponse) => void | Promise<void>,
): Promise<LoopbackProvider> {
  const server = await startLoopbackProvider(answer);
  servers.push(server);
  return server;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  resetModelRegistryCache();
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

const turn = (overrides: Partial<StreamChatParams>): StreamChatParams => ({
  model: "gpt-6.1-sol",
  systemPrompt: "S",
  messages: [{ role: "user", content: "hi" }],
  ...overrides,
});

function declareModels(models: Array<{ id: string; baseUrl: string; apiKey?: string }>) {
  vi.stubEnv(
    "MIKE_MODEL_CONFIG_JSON",
    JSON.stringify({
      models: models.map((model) => ({
        provider: "openai-compatible",
        location: "cloud",
        ...model,
      })),
    }),
  );
  resetModelRegistryCache();
}

describe("credentials", () => {
  it("never takes a key from the environment: without one, nothing is sent", async () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-env-key-must-not-be-used");
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-env-key-must-not-be-used");
    const server = await provider((_request, res) => responsesAnswer(res, "never"));
    const { models } = await loadPi();

    for (const [providerId, id, baseUrl] of [
      ["openai", "gpt-6.1-sol", `${server.url}/v1`],
      ["anthropic", "claude-sonnet-5-5", server.url],
    ] as const) {
      const model = { ...models.getModel(providerId, id)!, baseUrl };
      const result = await models
        .stream(model, { messages: [{ role: "user", content: "hi", timestamp: 0 }] })
        .result();
      expect(result.stopReason).toBe("error");
      expect(result.errorMessage).toBe(`Provider is not configured: ${providerId}`);
    }
    expect(server.requests).toHaveLength(0);
  });

  it("sends each request's own key to its own endpoint when requests overlap", async () => {
    const answer = (request: LoopbackRequest, res: ServerResponse) => {
      setTimeout(() => completionsAnswer(res, String(request.headers.authorization)), Math.random() * 30);
    };
    const a = await provider(answer);
    const b = await provider(answer);
    declareModels([
      { id: "model-a", baseUrl: `${a.url}/v1`, apiKey: "key-for-endpoint-a" },
      { id: "model-b", baseUrl: `${b.url}/v1`, apiKey: "key-for-endpoint-b" },
    ]);

    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        streamPi(turn({ model: i % 2 ? "model-b" : "model-a" })),
      ),
    );

    expect(results.map((r) => r.fullText)).toEqual(
      Array.from({ length: 8 }, (_, i) => `Bearer key-for-endpoint-${i % 2 ? "b" : "a"}`),
    );
    expect(a.requests.map((r) => r.headers.authorization)).toEqual(
      Array(4).fill("Bearer key-for-endpoint-a"),
    );
    expect(b.requests.map((r) => r.headers.authorization)).toEqual(
      Array(4).fill("Bearer key-for-endpoint-b"),
    );
  });

  it("sends no Authorization header to an endpoint declared without a key", async () => {
    const server = await provider((_request, res) => completionsAnswer(res, "ok"));
    declareModels([{ id: "local-model", baseUrl: `${server.url}/v1` }]);

    await streamPi(turn({ model: "local-model" }));

    expect(server.requests[0].headers.authorization).toBeUndefined();
  });
});

describe("OpenAI requests", () => {
  it("drop the host's organization and project, and keep nothing on OpenAI's side", async () => {
    vi.stubEnv("OPENAI_ORG_ID", "org-of-the-host");
    vi.stubEnv("OPENAI_PROJECT_ID", "proj-of-the-host");
    const server = await provider((_request, res) => responsesAnswer(res, "ok"));
    vi.stubEnv("OPENAI_BASE_URL", `${server.url}/v1`);

    await streamPi(
      turn({ apiKeys: { openai: "sk-user" }, conversationId: "conv-1", reasoning: "high" }),
    );

    const [request] = server.requests;
    expect(request.url).toBe("/v1/responses");
    expect(request.headers.authorization).toBe("Bearer sk-user");
    expect(request.headers["openai-organization"]).toBeUndefined();
    expect(request.headers["openai-project"]).toBeUndefined();
    expect(request.headers["user-agent"]).toBe("pi");
    expect(request.body).toMatchObject({
      model: "gpt-6.1-sol",
      store: false,
      include: ["reasoning.encrypted_content"],
      reasoning: { effort: "high", summary: "detailed" },
      prompt_cache_key: "conv-1",
    });
    expect(request.body.previous_response_id).toBeUndefined();
  });

  it("also store nothing when the deployment allows provider retention", async () => {
    vi.stubEnv("LLM_PROVIDER_DATA_RETENTION", "allow");
    const server = await provider((_request, res) => responsesAnswer(res, "ok"));
    vi.stubEnv("OPENAI_BASE_URL", `${server.url}/v1`);

    await streamPi(turn({ apiKeys: { openai: "sk-user" } }));

    expect(server.requests[0].body.store).toBe(false);
  });

  it("key the prompt cache by conversation", async () => {
    const server = await provider((_request, res) => responsesAnswer(res, "ok"));
    vi.stubEnv("OPENAI_BASE_URL", `${server.url}/v1`);

    await streamPi(turn({ apiKeys: { openai: "sk-user" }, conversationId: "conv-a" }));
    await streamPi(turn({ apiKeys: { openai: "sk-user" }, conversationId: "conv-b" }));
    await streamPi(turn({ apiKeys: { openai: "sk-user" } }));

    expect(server.requests.map((r) => r.body.prompt_cache_key)).toEqual([
      "conv-a",
      "conv-b",
      undefined,
    ]);
  });

  it("are not retried by Pi: Mike's own retries decide", async () => {
    const server = await provider((_request, res) => {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "upstream unavailable" } }));
    });
    vi.stubEnv("OPENAI_BASE_URL", `${server.url}/v1`);

    await expect(streamPi(turn({ apiKeys: { openai: "sk-user" } }))).rejects.toThrow(
      "upstream unavailable",
    );
    expect(server.requests).toHaveLength(1);
  });

  it("send no native web search tool on the desktop", async () => {
    const server = await provider((_request, res) => responsesAnswer(res, "ok"));
    vi.stubEnv("OPENAI_BASE_URL", `${server.url}/v1`);

    await streamPi(
      turn({ apiKeys: { openai: "sk-user" }, providerWebSearch: { maxSearches: 3 } }),
    );

    expect(server.requests[0].body.tools).toBeUndefined();
  });
});

describe("Anthropic requests", () => {
  async function anthropic() {
    const server = await provider((request, res) =>
      anthropicAnswer(res, "ok", String(request.body.model)),
    );
    vi.stubEnv("ANTHROPIC_BASE_URL", `${server.url}/v1`);
    return server;
  }

  it("carry the whole conversation, never an Anthropic-side continuation thread", async () => {
    const server = await anthropic();

    await streamPi(
      turn({ model: "claude-sonnet-5-5", apiKeys: { claude: "sk-ant-user" }, conversationId: "conv-1" }),
    );
    await streamPi(
      turn({
        model: "claude-sonnet-5-5",
        apiKeys: { claude: "sk-ant-user" },
        conversationId: "conv-1",
        messages: [
          { role: "user", content: "hi" },
          { role: "assistant", content: "ok" },
          { role: "user", content: "and then?" },
        ],
      }),
    );

    for (const request of server.requests) {
      expect(request.url).toBe("/v1/messages?beta=true");
      expect(request.headers["x-api-key"]).toBe("sk-ant-user");
      expect(request.body.thread).toBeUndefined();
      expect(String(request.headers["anthropic-beta"] ?? "")).not.toMatch(/thread/);
    }
    expect(server.requests[1].body.messages).toHaveLength(3);
  });

  it.each([
    ["high", { thinking: { type: "adaptive", display: "summarized" }, output_config: { effort: "high" } }],
    ["xhigh", { thinking: { type: "adaptive", display: "summarized" }, output_config: { effort: "xhigh" } }],
    ["none", { thinking: { type: "between_tools" } }],
  ] as const)("send reasoning %s as the AI SDK does for Sonnet 5.5", async (reasoning, expected) => {
    const server = await anthropic();

    await streamPi(
      turn({ model: "claude-sonnet-5-5", apiKeys: { claude: "sk-ant-user" }, reasoning }),
    );

    expect(server.requests[0].body).toMatchObject({ ...expected, max_tokens: 128_000 });
  });

  it("send budget thinking to Haiku 4.5, its budget inside the output ceiling", async () => {
    const server = await anthropic();

    await streamPi(
      turn({ model: "claude-haiku-4-5", apiKeys: { claude: "sk-ant-user" }, reasoning: "medium" }),
    );

    expect(server.requests[0].body).toMatchObject({
      thinking: { type: "enabled", budget_tokens: 19_200 },
      max_tokens: 64_000,
    });
  });

  it("send an Opus 5.5 one-shot completion at the lowest effort, with headroom for thinking", async () => {
    const server = await anthropic();

    await completePiText({
      model: "claude-opus-5-5",
      user: "Name this chat",
      maxTokens: 64,
      apiKeys: { claude: "sk-ant-user" },
    });

    expect(server.requests[0].body).toMatchObject({
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: "low" },
      max_tokens: 64 + 4_096,
    });
  });
});

describe("Ollama requests", () => {
  it("drop the host's OpenAI organization and send no key unless one is set", async () => {
    vi.stubEnv("OPENAI_ORG_ID", "org-of-the-host");
    const server = await provider((_request, res) => completionsAnswer(res, "ok"));
    vi.stubEnv("OLLAMA_BASE_URL", `${server.url}/v1`);
    vi.stubEnv("OLLAMA_API_KEY", "");

    await streamPi(turn({ model: "ollama/qwen3.6" }));
    vi.stubEnv("OLLAMA_API_KEY", "ollama-key");
    await streamPi(turn({ model: "ollama/qwen3.6" }));

    const [keyless, keyed] = server.requests;
    expect(keyless.headers.authorization).toBeUndefined();
    expect(keyed.headers.authorization).toBe("Bearer ollama-key");
    for (const request of server.requests) {
      expect(request.headers["openai-organization"]).toBeUndefined();
      expect(request.body).toMatchObject({ model: "qwen3.6", stream: true });
      expect(request.body.store).toBeUndefined();
      expect(request.body.messages).toEqual([
        { role: "system", content: "S" },
        { role: "user", content: "hi" },
      ]);
    }
  });
});

describe("providers the desktop app does not serve yet", () => {
  it("are refused with an explanation, not sent through another layer", async () => {
    await expect(
      streamPi(turn({ model: "gemini-3.8-flash", apiKeys: { gemini: "g-key" } })),
    ).rejects.toThrow("Gemini models are not available in the desktop app yet.");
    await expect(
      completePiText({ model: "mistral-small-2603", user: "u", apiKeys: { mistral: "m-key" } }),
    ).rejects.toThrow("Mistral models are not available in the desktop app yet.");
  });
});
