/**
 * Provider failures on the desktop layer, through streamWithProvider and
 * completeWithProvider as the app calls them: each must classify, retry and
 * report exactly as the AI SDK's errors do on the web.
 */
import type { ServerResponse } from "node:http";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { UserFacingError } from "../../userFacingError";
import {
  completionsAnswer,
  completionsChunk,
  responsesAnswer,
  sseHead,
  startLoopbackProvider,
  type LoopbackProvider,
  type LoopbackRequest,
} from "../__tests__/loopbackProvider";
import { InvalidApiKeyError } from "../apiKeyErrors";
import {
  providerFailureKind,
  providerFailureLevel,
  providerFailureResponse,
  providerFailureStatus,
} from "../providerErrors";
import { completeWithProvider, streamWithProvider } from "../providers";
import { resetModelRegistryCache } from "../registry";
import type { StreamChatParams } from "../types";
import { PiProviderError } from "./errors";

vi.mock("../../runtimeConfig", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtimeConfig")>()),
  streamChunkTimeouts: () => ({ firstChunkMs: 150, chunkMs: 150 }),
}));

const servers: LoopbackProvider[] = [];

async function openai(
  answer: (request: LoopbackRequest, res: ServerResponse) => void | Promise<void>,
): Promise<LoopbackProvider> {
  const server = await startLoopbackProvider(answer);
  servers.push(server);
  vi.stubEnv("OPENAI_BASE_URL", `${server.url}/v1`);
  return server;
}

function refuse(status: number, body: unknown) {
  return (_request: LoopbackRequest, res: ServerResponse) => {
    res.writeHead(status, { "content-type": "application/json", "x-request-id": "req_1" });
    res.end(typeof body === "string" ? body : JSON.stringify(body));
  };
}

const KEY = "sk-user-0123456789abcdef";

const turn = (overrides: Partial<StreamChatParams> = {}): StreamChatParams => ({
  model: "gpt-6.1-sol",
  systemPrompt: "S",
  messages: [{ role: "user", content: "hi" }],
  apiKeys: { openai: KEY, keySources: { openai: "user" } },
  ...overrides,
});

async function failure(pending: Promise<unknown>): Promise<Error> {
  try {
    await pending;
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected the call to fail");
}

// Loading Pi takes longer than the short deadlines these tests set.
beforeAll(async () => {
  const { preloadPiModelLayer } = await import("./load.js");
  await preloadPiModelLayer();
}, 120_000);

beforeEach(() => {
  vi.stubEnv("MIKE_DESKTOP_BACKEND", "1");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  resetModelRegistryCache();
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

describe("HTTP refusals", () => {
  it("a rejected key becomes the key guidance, with the provider's answer kept as its cause", async () => {
    await openai(
      refuse(401, { error: { message: `Incorrect API key provided: ${KEY}.`, code: "invalid_api_key" } }),
    );

    const error = await failure(streamWithProvider(turn()));

    expect(error).toBeInstanceOf(InvalidApiKeyError);
    expect(error.message).toContain("The OpenAI API key was rejected.");
    expect(providerFailureStatus(error)).toBe(401);
    expect(providerFailureKind(error)).toBe("chat.provider_rejected");
    expect((error as { keySource?: string }).keySource).toBe("user");
    expect(providerFailureLevel(error)).toBe("warning");
    const response = providerFailureResponse(error)!;
    expect(response.body).toContain("invalid_api_key");
    expect(response.body).not.toContain(KEY);
  });

  it("the raw provider error of a one-shot call carries the HTTP fields, key redacted", async () => {
    await openai(
      refuse(401, { error: { message: `Incorrect API key provided: ${KEY}.`, code: "invalid_api_key" } }),
    );

    const error = await failure(
      completeWithProvider({ model: "gpt-6.1-sol", user: "u", apiKeys: { openai: KEY } }),
    );

    expect(error).toBeInstanceOf(PiProviderError);
    expect(error).not.toBeInstanceOf(UserFacingError);
    expect(error).toMatchObject({
      statusCode: 401,
      url: expect.stringMatching(/\/v1\/responses$/),
      responseHeaders: expect.objectContaining({ "x-request-id": "req_1" }),
    });
    expect(error.message).toBe("Incorrect API key provided: [redacted].");
    expect(JSON.stringify((error as PiProviderError).responseBody)).not.toContain(KEY);
  });

  it("a rate limit and an exhausted quota read as the web's", async () => {
    await openai(refuse(429, { error: { message: "Rate limit reached", type: "requests" } }));
    const limited = await failure(streamWithProvider(turn()));
    expect(limited).toBeInstanceOf(UserFacingError);
    expect(limited.message).toContain("OpenAI rate limit or quota reached.");
    expect(providerFailureKind(limited)).toBe("chat.provider_rate_limited");

    await openai(
      refuse(429, { error: { message: "You exceeded your current quota", code: "insufficient_quota" } }),
    );
    const broke = await failure(streamWithProvider(turn()));
    expect(providerFailureKind(broke)).toBe("chat.provider_out_of_credits");
  });

  it("a 5xx is an outage", async () => {
    await openai(refuse(503, { error: { message: "overloaded" } }));

    const error = await failure(streamWithProvider(turn()));

    expect(error.message).toBe("overloaded");
    expect(providerFailureKind(error)).toBe("chat.provider_unavailable");
  });
});

describe("failures without an HTTP answer", () => {
  it("an unreachable provider is a network failure", async () => {
    const server = await openai(() => {});
    await server.close();
    servers.splice(servers.indexOf(server), 1);

    const error = await failure(streamWithProvider(turn()));

    expect(providerFailureKind(error)).toBe("chat.provider_unavailable");
    expect(providerFailureStatus(error)).toBeNull();
  });

  it("a provider that never sends its first chunk is ended as a stall", async () => {
    await openai(() => {});

    const error = await failure(streamWithProvider(turn()));

    expect(error).toBeInstanceOf(UserFacingError);
    expect(error.message).toBe(
      "OpenAI stopped responding, so the request was ended. Please try again, or select another model.",
    );
    expect(providerFailureKind(error)).toBe("chat.provider_unavailable");
  });

  it("a provider that goes quiet midway is ended as a stall, keeping what streamed", async () => {
    await openai((_request, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const item = { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] };
      res.write(`event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item })}\n\n`);
      res.write(
        `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", output_index: 0, item_id: "msg_1", content_index: 0, delta: "partial" })}\n\n`,
      );
    });
    const deltas: string[] = [];

    const error = await failure(
      streamWithProvider(turn({ callbacks: { onContentDelta: (text) => deltas.push(text) } })),
    );

    expect(deltas.join("")).toBe("partial");
    expect(error.message).toContain("stopped responding");
  });
});

describe("streamWithProvider's retries run on the desktop layer", () => {
  it("retries at the nearest reasoning level the provider lists", async () => {
    const server = await openai((request, res) => {
      if ((request.body.reasoning as { effort?: string })?.effort === "xhigh") {
        refuse(400, {
          error: {
            message:
              "Unsupported value: 'xhigh' is not supported with this model. Supported values are: 'low', 'medium', and 'high'.",
          },
        })(request, res);
        return;
      }
      responsesAnswer(res, "ok");
    });

    const result = await streamWithProvider(turn({ reasoning: "xhigh" }));

    expect(result.fullText).toBe("ok");
    expect(server.requests.map((r) => (r.body.reasoning as { effort: string }).effort)).toEqual([
      "xhigh",
      "high",
    ]);
  });

  it("retries an Ollama model that does not support tools without them", async () => {
    const server = await startLoopbackProvider((request, res) => {
      if (request.body.tools) {
        refuse(400, { error: { message: "registry.ollama.ai/library/tiny does not support tools" } })(
          request,
          res,
        );
        return;
      }
      completionsAnswer(res, "plain answer");
    });
    servers.push(server);
    vi.stubEnv("OLLAMA_BASE_URL", `${server.url}/v1`);

    const result = await streamWithProvider(
      turn({
        model: "ollama/tiny",
        tools: [
          {
            type: "function",
            function: { name: "read_document", description: "Read", parameters: { type: "object" } },
          },
        ],
        runTools: async () => [],
      }),
    );

    expect(result.fullText).toBe("plain answer");
    expect(server.requests.map((r) => !!r.body.tools)).toEqual([true, false]);
  });

  it("retries nothing once output has streamed: the retry would show it twice", async () => {
    const server = await startLoopbackProvider((request, res) => {
      if (!request.body.tools) return completionsAnswer(res, "plain answer");
      sseHead(res);
      completionsChunk(res, {
        id: "c",
        object: "chat.completion.chunk",
        model: "tiny",
        choices: [{ index: 0, delta: { content: "Let me look. " }, finish_reason: null }],
      });
      completionsChunk(res, { error: { message: "registry.ollama.ai/library/tiny does not support tools" } });
      res.end();
    });
    servers.push(server);
    vi.stubEnv("OLLAMA_BASE_URL", `${server.url}/v1`);
    const deltas: string[] = [];

    await failure(
      streamWithProvider(
        turn({
          model: "ollama/tiny",
          tools: [
            {
              type: "function",
              function: { name: "read_document", description: "Read", parameters: { type: "object" } },
            },
          ],
          runTools: async () => [],
          callbacks: { onContentDelta: (text) => deltas.push(text) },
        }),
      ),
    );

    expect(deltas.join("")).toBe("Let me look. ");
    expect(server.requests).toHaveLength(1);
  });

  it("MIKE_DESKTOP_MODEL_LAYER=ai-sdk puts the desktop app back on the AI SDK", async () => {
    vi.stubEnv("MIKE_DESKTOP_MODEL_LAYER", "ai-sdk");
    const server = await openai(refuse(401, { error: { message: "no" } }));

    await failure(streamWithProvider(turn()));

    expect(server.requests[0].headers["user-agent"]).not.toBe("pi");
    expect(server.requests[0].headers["user-agent"]).toMatch(/ai-sdk/);
  });
});
