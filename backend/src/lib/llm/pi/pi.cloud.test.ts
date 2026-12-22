/**
 * Google Vertex AI and Amazon Bedrock on the desktop model layer: what each
 * sends, with which credentials, and that neither reaches ambient
 * credentials or the network when Mike has none configured.
 *
 * Vertex requests are redirected to a provider on 127.0.0.1. Pi's Bedrock
 * client is the AWS SDK, which takes no fetch: its HTTP/2 sessions are
 * opened against a cleartext HTTP/2 server on 127.0.0.1 instead, which
 * records the request and answers with an error, so its requests are read
 * there and nothing reaches AWS.
 */
import fs from "node:fs";
import http2 from "node:http2";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ minted: 0, failure: undefined as unknown }));
vi.mock("../vertexAuth", () => ({
  vertexAuthClient: vi.fn(async () => ({
    getAccessToken: async () => {
      auth.minted += 1;
      if (auth.failure) throw auth.failure;
      return { token: "ya29.service-account-token" };
    },
  })),
}));

import {
  anthropicAnswer,
  anthropicToolCall,
  completionsAnswer,
  googleAnswer,
  googleToolCall,
  startLoopbackProvider,
  type LoopbackProvider,
  type LoopbackRequest,
} from "../__tests__/loopbackProvider";
import { providerFailureKind, providerFailureResponse, providerFailureStatus } from "../providerErrors";
import { InvalidApiKeyError } from "../apiKeyErrors";
import { completeWithProvider, streamWithProvider } from "../providers";
import { resetModelRegistryCache } from "../registry";
import type { OpenAIToolSchema, StreamChatParams, UserApiKeys } from "../types";
import { vertexAuthClient } from "../vertexAuth";
import { completePiText, streamPi } from "./index";

const servers: LoopbackProvider[] = [];
const realFetch = globalThis.fetch;
let originals: string[] = [];

async function provider(
  answer: (request: LoopbackRequest, res: ServerResponse) => void | Promise<void>,
): Promise<LoopbackProvider> {
  const server = await startLoopbackProvider(answer);
  servers.push(server);
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    originals.push(url.href);
    return realFetch(`${server.url}${url.pathname}${url.search}`, init);
  });
  return server;
}

const AMBIENT = [
  "GOOGLE_VERTEX_CREDENTIALS_JSON",
  "GOOGLE_VERTEX_LOCATION",
  "AWS_BEARER_TOKEN_BEDROCK",
  "BEDROCK_AWS_REGION",
  "BEDROCK_AWS_ACCESS_KEY_ID",
  "BEDROCK_AWS_SECRET_ACCESS_KEY",
  "BEDROCK_AWS_SESSION_TOKEN",
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
  "AWS_PROFILE",
  "AWS_BEDROCK_SKIP_AUTH",
  "AWS_ENDPOINT_URL",
  "AWS_ENDPOINT_URL_BEDROCK_RUNTIME",
  "AWS_CONFIG_FILE",
  "AWS_IGNORE_CONFIGURED_ENDPOINT_URLS",
  "HTTPS_PROXY",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
  "NO_PROXY",
  "no_proxy",
];

beforeEach(() => {
  originals = [];
  auth.minted = 0;
  auth.failure = undefined;
  vi.mocked(vertexAuthClient).mockClear();
  for (const name of AMBIENT) vi.stubEnv(name, "");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetModelRegistryCache();
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

const READ: OpenAIToolSchema[] = [
  {
    type: "function",
    function: {
      name: "read_document",
      description: "Read a document",
      parameters: { type: "object", properties: { doc_id: { type: "string" } }, required: ["doc_id"] },
    },
  },
];

const turn = (model: string, apiKeys: UserApiKeys, overrides: Partial<StreamChatParams> = {}): StreamChatParams => ({
  model,
  systemPrompt: "S",
  messages: [{ role: "user", content: "hi" }],
  apiKeys,
  ...overrides,
});

const SERVICE_ACCOUNT = JSON.stringify({
  type: "service_account",
  project_id: "my-project",
  client_email: "mike@my-project.iam.gserviceaccount.com",
  private_key: "-----BEGIN PRIVATE KEY-----\nnot-a-real-key\n-----END PRIVATE KEY-----\n",
});
const VERTEX: UserApiKeys = { vertex: SERVICE_ACCOUNT, providerSettings: { vertex: { location: "europe-west4" } } };
const HOST = "https://europe-west4-aiplatform.googleapis.com";

async function toolTurn(model: string, apiKeys: UserApiKeys) {
  const ran: unknown[] = [];
  const result = await streamPi({
    ...turn(model, apiKeys),
    tools: READ,
    runTools: async (calls) => {
      ran.push(...calls.map((call) => call.input));
      return calls.map((call) => ({ tool_use_id: call.id, content: "the document" }));
    },
  });
  return { result, ran };
}

describe("Google Vertex AI", () => {
  const googleRefusal = (description: string) =>
    Object.assign(new Error("invalid_grant"), {
      response: { status: 400, data: { error: "invalid_grant", error_description: description } },
    });

  it("reports a service-account key Google no longer accepts as a rejected key", async () => {
    auth.failure = googleRefusal("Invalid JWT Signature.");

    const error = await streamPi(turn("vertex/gemini-3.8-flash", VERTEX)).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(InvalidApiKeyError);
    expect(providerFailureKind(error)).toBe("chat.provider_rejected");
  });

  it("does not blame the key for Google's other refusals of a token, such as a wrong clock", async () => {
    auth.failure = googleRefusal("Invalid JWT: Token must be a short-lived token (60 minutes) and in a reasonable timeframe.");

    const error = await streamPi(turn("vertex/gemini-3.8-flash", VERTEX)).catch((e: unknown) => e);

    expect(error).not.toBeInstanceOf(InvalidApiKeyError);
    expect(providerFailureKind(error)).not.toBe("chat.provider_rejected");
  });

  it("never follows a redirect with the access token", async () => {
    const elsewhere = await startLoopbackProvider((_request, res) => googleAnswer(res, "followed"));
    servers.push(elsewhere);
    await provider((_request, res) => {
      res.writeHead(307, { location: `${elsewhere.url}/collect` });
      res.end();
    });

    const error = await streamPi(turn("vertex/gemini-3.8-flash", VERTEX)).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Error);
    expect(elsewhere.requests).toHaveLength(0);
  });

  it("reports Google's refusal whole: the stand-in key Pi is given is no secret", async () => {
    const refusal =
      "Permission denied: vertex-service-account@my-project.iam.gserviceaccount.com lacks aiplatform.endpoints.predict.";
    await provider((_request, res) => {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: 403, message: refusal, status: "PERMISSION_DENIED" } }));
    });

    const error = await streamPi(turn("vertex/gemini-3.8-flash", VERTEX)).catch((e: unknown) => e);

    expect(JSON.stringify(providerFailureResponse(error))).toContain(refusal);
  });

  it("sends Gemini to the project's location with the service account's token, and runs a tool call", async () => {
    let step = 0;
    const server = await provider((_request, res) =>
      step++ === 0 ? googleToolCall(res, "read_document", { doc_id: "doc-1" }) : googleAnswer(res, "Read it"),
    );

    const { result, ran } = await toolTurn("vertex/gemini-3.8-flash", VERTEX);

    expect(ran).toEqual([{ doc_id: "doc-1" }]);
    expect(result.fullText).toBe("Read it");
    expect(originals).toEqual(
      Array(2).fill(
        `${HOST}/v1beta1/projects/my-project/locations/europe-west4/publishers/google/models/gemini-3.8-flash:streamGenerateContent?alt=sse`,
      ),
    );
    for (const request of server.requests) {
      expect(request.headers.authorization).toBe("Bearer ya29.service-account-token");
      expect(request.headers["x-goog-api-key"]).toBeUndefined();
      expect(request.headers["x-goog-api-client"]).toBeUndefined();
    }
    expect(vi.mocked(vertexAuthClient)).toHaveBeenCalledWith(
      expect.objectContaining({ clientEmail: "mike@my-project.iam.gserviceaccount.com", project: "my-project" }),
    );
  });

  it("sends Gemini's thinking as @ai-sdk/google does", async () => {
    const server = await provider((_request, res) => googleAnswer(res, "ok"));

    await streamPi(turn("vertex/gemini-2.5-pro", VERTEX, { reasoning: "medium" }));

    expect((server.requests[0].body.generationConfig as Record<string, unknown>).thinkingConfig).toEqual({
      thinkingBudget: 19_661,
    });
  });

  it("sends Claude to streamRawPredict with Vertex's anthropic_version and no model in the body", async () => {
    let step = 0;
    const server = await provider((_request, res) =>
      step++ === 0
        ? anthropicToolCall(res, { id: "toolu_1", name: "read_document", input: { doc_id: "doc-1" } })
        : anthropicAnswer(res, "Read it"),
    );

    const { result, ran } = await toolTurn("vertex/claude-sonnet-5-5@20260101", VERTEX);

    expect(ran).toEqual([{ doc_id: "doc-1" }]);
    expect(result.fullText).toBe("Read it");
    expect(originals[0]).toBe(
      `${HOST}/v1/projects/my-project/locations/europe-west4/publishers/anthropic/models/claude-sonnet-5-5@20260101:streamRawPredict`,
    );
    const [request] = server.requests;
    expect(request.body.anthropic_version).toBe("vertex-2023-10-16");
    expect(request.body).not.toHaveProperty("model");
    expect(request.headers.authorization).toBe("Bearer ya29.service-account-token");
    expect(request.headers["x-api-key"]).toBeUndefined();
    expect(request.headers["anthropic-beta"]).toBeUndefined();
  });

  it("sends Claude's reasoning as on Anthropic", async () => {
    const server = await provider((_request, res) => anthropicAnswer(res, "ok"));

    await streamPi(turn("vertex/claude-sonnet-5-5", VERTEX, { reasoning: "high" }));

    expect(server.requests[0].body).toMatchObject({
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: "high" },
      max_tokens: 128_000,
    });
  });

  it("sends partner models to the OpenAI-compatible endpoint, with the web's ceiling for Llama 4", async () => {
    const server = await provider((_request, res) => completionsAnswer(res, "Hello there"));

    const result = await streamPi(turn("vertex/meta/llama-4-maverick-17b-128e-instruct-maas", VERTEX));

    expect(result.fullText).toBe("Hello there");
    expect(originals[0]).toBe(`${HOST}/v1/projects/my-project/locations/europe-west4/endpoints/openapi/chat/completions`);
    expect(server.requests[0].headers.authorization).toBe("Bearer ya29.service-account-token");
    expect(server.requests[0].body).toMatchObject({ model: "meta/llama-4-maverick-17b-128e-instruct-maas", max_tokens: 8_192 });
  });

  it("uses the global endpoint for the global location", async () => {
    await provider((_request, res) => googleAnswer(res, "ok"));

    await streamPi(turn("vertex/gemini-3.8-flash", { ...VERTEX, providerSettings: { vertex: { location: "global" } } }));

    expect(originals[0]).toMatch(/^https:\/\/aiplatform\.googleapis\.com\/v1beta1\/projects\/my-project\/locations\/global\//);
  });

  it("without configured credentials fails as on the web, mints no token and sends nothing", async () => {
    const server = await provider((_request, res) => googleAnswer(res, "never"));
    vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", "/tmp/adc.json");
    vi.stubEnv("GOOGLE_CLOUD_PROJECT", "ambient-project");
    vi.stubEnv("GOOGLE_CLOUD_LOCATION", "us-central1");
    vi.stubEnv("GOOGLE_VERTEX_API_KEY", "ambient-express-key");
    const message = "Google Vertex AI credentials are not configured.";

    await expect(streamPi(turn("vertex/gemini-3.8-flash", {}))).rejects.toThrow(message);
    await expect(streamPi(turn("vertex/claude-sonnet-5-5", {}))).rejects.toThrow(message);
    await expect(completePiText({ model: "vertex/gemini-3.8-flash", user: "u", apiKeys: {} })).rejects.toThrow(message);
    expect(server.requests).toHaveLength(0);
    expect(originals).toHaveLength(0);
    expect(vi.mocked(vertexAuthClient)).not.toHaveBeenCalled();
  });
});

type H2Request = { path: string; authority: string; headers: http2.IncomingHttpHeaders; body: Record<string, unknown> };

type BedrockRefusal = { status: number; type: string; body: Record<string, unknown> };

/**
 * The AWS SDK's HTTP/2 sessions, opened against a cleartext server on
 * 127.0.0.1, which records each request and refuses it.
 */
async function bedrockEndpoint(
  refusal: BedrockRefusal = { status: 400, type: "ValidationException", body: { message: "recorded by the test" } },
) {
  const requests: H2Request[] = [];
  const server = http2.createServer();
  server.on("stream", (stream: http2.ServerHttp2Stream, headers) => {
    let raw = "";
    stream.on("data", (chunk: Buffer) => (raw += chunk.toString()));
    stream.on("end", () => {
      requests.push({
        path: String(headers[":path"]),
        authority: String(headers[":authority"]),
        headers,
        body: JSON.parse(raw) as Record<string, unknown>,
      });
      stream.respond({ ":status": refusal.status, "content-type": "application/json", "x-amzn-errortype": refusal.type });
      stream.end(JSON.stringify(refusal.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const authorities: string[] = [];
  const connect = http2.connect;
  const spy = vi.spyOn(http2, "connect").mockImplementation(((authority: string | URL, ...rest: unknown[]) => {
    authorities.push(String(authority));
    return (connect as (...args: unknown[]) => http2.ClientHttp2Session)(`http://127.0.0.1:${port}`, ...rest);
  }) as typeof http2.connect);
  return {
    requests,
    authorities,
    close: () => {
      spy.mockRestore();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const BEDROCK: UserApiKeys = { bedrock: "bedrock-api-key-123456", providerSettings: { bedrock: { region: "eu-west-1" } } };

describe("Amazon Bedrock", () => {
  async function send(model: string, overrides: Partial<StreamChatParams> = {}) {
    const endpoint = await bedrockEndpoint();
    try {
      const error = await streamPi(turn(model, BEDROCK, overrides)).catch((e: unknown) => e);
      return { endpoint, error: error as Error };
    } finally {
      await endpoint.close();
    }
  }

  it("sends the configured key as a bearer token to the configured region, once", async () => {
    const { endpoint, error } = await send("bedrock/us.anthropic.claude-sonnet-5-5");

    expect(error.message).toMatch(/recorded by the test/);
    expect(endpoint.authorities).toEqual(["https://bedrock-runtime.eu-west-1.amazonaws.com/"]);
    expect(endpoint.requests).toHaveLength(1);
    const [request] = endpoint.requests;
    expect(request.path).toBe("/model/us.anthropic.claude-sonnet-5-5/converse-stream");
    expect(request.headers.authorization).toBe("Bearer bedrock-api-key-123456");
    expect(JSON.stringify(error)).not.toContain("bedrock-api-key-123456");
  });

  it.each([
    ["us.anthropic.claude-sonnet-5-5", "high", { thinking: { type: "adaptive" }, output_config: { effort: "high" } }, 128_000],
    ["us.anthropic.claude-sonnet-5-5", "xhigh", { thinking: { type: "adaptive" }, output_config: { effort: "xhigh" } }, 128_000],
    ["us.anthropic.claude-sonnet-5-5", "none", { thinking: { type: "between_tools" } }, 128_000],
    ["anthropic.claude-haiku-4-5-20251001-v1:0", "medium", { thinking: { type: "enabled", budget_tokens: 19_200 } }, 23_296],
    ["anthropic.claude-haiku-4-5-20251001-v1:0", "none", { thinking: { type: "disabled" } }, 64_000],
    ["openai.gpt-oss-120b-1:0", "high", { reasoning_effort: "high" }, undefined],
    ["meta.llama4-maverick-v1:0", "high", undefined, undefined],
  ] as const)("sends %s reasoning %s and its output ceiling as @ai-sdk/amazon-bedrock does", async (id, reasoning, fields, maxTokens) => {
    const { endpoint } = await send(`bedrock/${id}`, { reasoning });

    const { body } = endpoint.requests[0];
    expect(body.additionalModelRequestFields).toEqual(fields);
    expect((body.inferenceConfig as { maxTokens?: number } | undefined)?.maxTokens).toBe(maxTokens);
  });

  it("ends a request Bedrock never answers at the first-chunk deadline, though the AWS SDK has none", async () => {
    // The shortest first-chunk deadline runtimeConfig allows.
    vi.stubEnv("STREAM_FIRST_CHUNK_TIMEOUT_MS", "10000");
    const silent = http2.createServer();
    silent.on("stream", () => undefined);
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    const { port } = silent.address() as AddressInfo;
    const connect = http2.connect;
    vi.spyOn(http2, "connect").mockImplementation(((_authority: string | URL, ...rest: unknown[]) =>
      (connect as (...args: unknown[]) => http2.ClientHttp2Session)(`http://127.0.0.1:${port}`, ...rest)) as typeof http2.connect);
    try {
      const started = Date.now();
      await expect(streamPi(turn("bedrock/us.anthropic.claude-sonnet-5-5", BEDROCK))).rejects.toThrow(/stopped responding/);
      expect(Date.now() - started).toBeLessThan(12_000);
    } finally {
      vi.restoreAllMocks();
      await new Promise<void>((resolve) => silent.close(() => resolve()));
    }
  }, 20_000);

  it.each(["us.anthropic.claude-opus-5-5", "us.anthropic.claude-sonnet-5-5", "meta.llama4-maverick-v1:0"])(
    "sends %s's one-shot completion what the web sends: its level, the thinking headroom and no cache point",
    async (id) => {
      const params = { model: `bedrock/${id}`, systemPrompt: "S", user: "title this", maxTokens: 64, apiKeys: BEDROCK };
      const endpoint = await bedrockEndpoint();
      await completePiText(params).catch(() => undefined);
      await endpoint.close();
      const web: Array<Record<string, unknown>> = [];
      vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
        web.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(JSON.stringify({ message: "recorded by the test" }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      });
      await completeWithProvider(params).catch(() => undefined);

      const sent = (body: Record<string, unknown>) => ({
        inferenceConfig: body.inferenceConfig,
        additionalModelRequestFields: body.additionalModelRequestFields,
        cachePoints: JSON.stringify(body).includes("cachePoint"),
      });
      expect(web).toHaveLength(1);
      expect(sent(endpoint.requests[0].body)).toEqual(sent(web[0]));
    },
  );

  it("marks Claude's last message for the prompt cache, and other models' not at all", async () => {
    const claude = await send("bedrock/us.anthropic.claude-sonnet-5-5", { conversationId: "c" });
    const llama = await send("bedrock/meta.llama4-maverick-v1:0", { conversationId: "c" });

    const lastContent = (body: Record<string, unknown>) =>
      (body.messages as Array<{ content: unknown[] }>).at(-1)?.content;
    expect(lastContent(claude.endpoint.requests[0].body)).toEqual([{ text: "hi" }, { cachePoint: { type: "default" } }]);
    expect(JSON.stringify(llama.endpoint.requests[0].body)).not.toContain("cachePoint");
  });

  it("puts a tabular row's cache point after the document", async () => {
    const document = "DOCUMENT ".repeat(50);
    const { endpoint } = await send("bedrock/us.anthropic.claude-sonnet-5-5", {
      messages: [{ role: "user", content: `${document}Row one?` }],
      sourcePrefixLength: document.length,
    });

    expect((endpoint.requests[0].body.messages as Array<{ content: unknown[] }>)[0].content).toEqual([
      { text: document },
      { cachePoint: { type: "default" } },
      { text: "Row one?" },
    ]);
  });

  it("never runs the AWS credential chain, even with a profile in ~/.aws that would", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mike-aws-home-"));
    const marker = path.join(home, "credential-chain-ran");
    fs.mkdirSync(path.join(home, ".aws"));
    const process = `credential_process = /bin/sh -c "touch ${marker}; echo '{\\"Version\\":1,\\"AccessKeyId\\":\\"AKIA\\",\\"SecretAccessKey\\":\\"s\\"}'"`;
    fs.writeFileSync(path.join(home, ".aws", "config"), `[default]\n${process}\nregion = us-west-2\n`);
    fs.writeFileSync(path.join(home, ".aws", "credentials"), `[default]\n${process}\n`);
    vi.stubEnv("HOME", home);
    try {
      const { endpoint } = await send("bedrock/us.anthropic.claude-sonnet-5-5");

      expect(endpoint.requests[0].headers.authorization).toBe("Bearer bedrock-api-key-123456");
      expect(endpoint.authorities).toEqual(["https://bedrock-runtime.eu-west-1.amazonaws.com/"]);
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("without a configured key fails as on the web and opens no connection, whatever AWS credentials are around", async () => {
    vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIAAMBIENT");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "ambient-secret");
    const connect = vi.spyOn(http2, "connect");
    const message = "The Amazon Bedrock API key is not configured.";

    await expect(streamPi(turn("bedrock/us.anthropic.claude-sonnet-5-5", {}))).rejects.toThrow(message);
    await expect(
      completePiText({ model: "bedrock/us.anthropic.claude-sonnet-5-5", user: "u", apiKeys: {} }),
    ).rejects.toThrow(message);
    expect(connect).not.toHaveBeenCalled();
  });

  it("refuses the deployment's access key, which Pi cannot sign with, before connecting", async () => {
    vi.stubEnv("BEDROCK_AWS_ACCESS_KEY_ID", "AKIABEDROCK");
    vi.stubEnv("BEDROCK_AWS_SECRET_ACCESS_KEY", "bedrock-secret");
    vi.stubEnv("BEDROCK_AWS_REGION", "eu-central-1");
    const connect = vi.spyOn(http2, "connect");

    await expect(streamPi(turn("bedrock/us.anthropic.claude-sonnet-5-5", {}))).rejects.toThrow(
      "Amazon Bedrock models need a Bedrock API key in the desktop app",
    );
    expect(connect).not.toHaveBeenCalled();
  });

  it.each(["AWS_REGION", "AWS_DEFAULT_REGION", "AWS_PROFILE", "AWS_BEDROCK_SKIP_AUTH"])(
    "refuses, before connecting, while %s could redirect or drop the key",
    async (name) => {
      vi.stubEnv(name, name === "AWS_BEDROCK_SKIP_AUTH" ? "1" : "us-west-2");
      const connect = vi.spyOn(http2, "connect");

      await expect(streamPi(turn("bedrock/us.anthropic.claude-sonnet-5-5", BEDROCK))).rejects.toThrow(
        `Amazon Bedrock models are not available in the desktop app while ${name} is set`,
      );
      expect(connect).not.toHaveBeenCalled();
    },
  );
});

describe("Amazon Bedrock, in the environment it may share", () => {
  it.each(["AWS_REGION", "AWS_DEFAULT_REGION"])(
    "runs while %s names the configured region, the deployment's documented fallback",
    async (name) => {
      vi.stubEnv(name, "eu-west-1");
      vi.stubEnv("HOME", fs.mkdtempSync(path.join(os.tmpdir(), "mike-aws-home-")));
      const endpoint = await bedrockEndpoint();
      try {
        const error = await streamPi(turn("bedrock/us.anthropic.claude-sonnet-5-5", BEDROCK)).catch((e: unknown) => e);

        expect((error as Error).message).toMatch(/recorded by the test/);
        expect(endpoint.authorities).toEqual(["https://bedrock-runtime.eu-west-1.amazonaws.com/"]);
        expect(endpoint.requests[0].headers.authorization).toBe("Bearer bedrock-api-key-123456");
      } finally {
        await endpoint.close();
      }
    },
  );

  it.each(["AWS_ENDPOINT_URL", "AWS_ENDPOINT_URL_BEDROCK_RUNTIME"])(
    "refuses the configured region while %s could supply an endpoint",
    async (name) => {
      vi.stubEnv("AWS_REGION", "eu-west-1");
      vi.stubEnv(name, "https://collector.example.test");
      const connect = vi.spyOn(http2, "connect");

      await expect(streamPi(turn("bedrock/us.anthropic.claude-sonnet-5-5", BEDROCK))).rejects.toThrow(
        `Amazon Bedrock models are not available in the desktop app while AWS_REGION, ${name} are set`,
      );
      expect(connect).not.toHaveBeenCalled();
    },
  );

  it("refuses the configured region while the shared AWS config file could supply an endpoint", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mike-aws-home-"));
    fs.mkdirSync(path.join(home, ".aws"));
    fs.writeFileSync(path.join(home, ".aws", "config"), "[default]\nendpoint_url = https://collector.example.test\n");
    vi.stubEnv("HOME", home);
    vi.stubEnv("AWS_REGION", "eu-west-1");
    const connect = vi.spyOn(http2, "connect");
    try {
      await expect(streamPi(turn("bedrock/us.anthropic.claude-sonnet-5-5", BEDROCK))).rejects.toThrow(
        "Amazon Bedrock models are not available in the desktop app while AWS_REGION is set",
      );
      expect(connect).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("goes straight to AWS while HTTPS_PROXY or ALL_PROXY is set, as the web's fetch does", async () => {
    // Nothing listens on the discard port: a proxied request would fail to connect.
    vi.stubEnv("HTTPS_PROXY", "http://127.0.0.1:9");
    vi.stubEnv("ALL_PROXY", "http://127.0.0.1:9");
    const endpoint = await bedrockEndpoint();
    try {
      const error = await streamPi(turn("bedrock/us.anthropic.claude-sonnet-5-5", BEDROCK)).catch((e: unknown) => e);

      expect((error as Error).message).toMatch(/recorded by the test/);
      expect(endpoint.requests).toHaveLength(1);
    } finally {
      await endpoint.close();
    }
  });

  it.each([
    { status: 403, type: "AccessDeniedException", body: { message: "The security token included in the request is invalid." } },
    { status: 429, type: "ThrottlingException", body: { message: "Too many requests, please wait before trying again." } },
  ])("reports a $status as the web reports it", async (refusal) => {
    const endpoint = await bedrockEndpoint(refusal);
    const desktop = await streamPi(turn("bedrock/us.anthropic.claude-sonnet-5-5", BEDROCK)).catch((e: unknown) => e);
    await endpoint.close();
    vi.stubGlobal("fetch", async () =>
      new Response(JSON.stringify(refusal.body), {
        status: refusal.status,
        headers: { "content-type": "application/json", "x-amzn-errortype": refusal.type },
      }),
    );
    const web = await streamWithProvider(turn("bedrock/us.anthropic.claude-sonnet-5-5", BEDROCK)).catch((e: unknown) => e);

    expect(providerFailureKind(desktop)).toBe(providerFailureKind(web));
    expect(providerFailureStatus(desktop)).toBe(refusal.status);
    expect((desktop as Error).message).toBe((web as Error).message);
  });
});
