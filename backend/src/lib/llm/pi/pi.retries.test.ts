/**
 * Which failures without a provider answer the desktop layer retries: a
 * network failure, as the AI SDK retries one, but never Mike's own refusal
 * on the way out, which fails the same way every time.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ minted: 0 }));
vi.mock("../vertexAuth", () => ({
  vertexAuthClient: vi.fn(async () => ({
    getAccessToken: async () => {
      auth.minted += 1;
      throw new Error("invalid_grant: Invalid JWT Signature.");
    },
  })),
}));

const guard = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../../mcp/client", async (original) => {
  const { BlockedDestinationError } = await import("../../blockedDestination.js");
  return {
    ...(await original<Record<string, unknown>>()),
    guardedFetch: async () => {
      guard.calls += 1;
      throw new BlockedDestinationError("Model endpoint URL resolves to a blocked network address.");
    },
  };
});

import { UserFacingError } from "../../userFacingError";
import { completionsAnswer, startLoopbackProvider, type LoopbackProvider } from "../__tests__/loopbackProvider";
import { resetModelRegistryCache } from "../registry";
import type { StreamChatParams, UserApiKeys } from "../types";
import { streamPi } from "./index";

const servers: LoopbackProvider[] = [];
const realFetch = globalThis.fetch;

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetModelRegistryCache();
  auth.minted = 0;
  guard.calls = 0;
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

const turn = (model: string, apiKeys: UserApiKeys = {}): StreamChatParams => ({
  model,
  systemPrompt: "S",
  messages: [{ role: "user", content: "hi" }],
  apiKeys,
});

describe("a failure before any answer", () => {
  it("from the custom endpoint's egress guard is not retried", async () => {
    const error = await streamPi(
      turn("custom/my-model", { custom: "ck-123456789", providerSettings: { custom: { baseUrl: "https://llm.example.com/v1" } } }),
    ).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(UserFacingError);
    expect((error as Error).message).toMatch(/does not resolve to a public address/);
    expect(guard.calls).toBe(1);
  });

  it("minting a Vertex token is not retried", async () => {
    const sent = vi.fn(realFetch);
    vi.stubGlobal("fetch", sent);
    const serviceAccount = JSON.stringify({
      type: "service_account",
      project_id: "my-project",
      client_email: "mike@my-project.iam.gserviceaccount.com",
      private_key: "-----BEGIN PRIVATE KEY-----\nnot-a-real-key\n-----END PRIVATE KEY-----\n",
    });

    const error = await streamPi(
      turn("vertex/gemini-3.8-flash", { vertex: serviceAccount, providerSettings: { vertex: { location: "europe-west4" } } }),
    ).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Error);
    expect(auth.minted).toBe(1);
    expect(sent).not.toHaveBeenCalled();
  });

  it("from the network is retried, and the turn goes on", async () => {
    const server = await startLoopbackProvider((_request, res) => completionsAnswer(res, "second time"));
    servers.push(server);
    vi.stubEnv(
      "MIKE_MODEL_CONFIG_JSON",
      JSON.stringify({
        models: [{ id: "model", provider: "openai-compatible", location: "cloud", baseUrl: `${server.url}/v1`, apiKey: "k-123456789" }],
      }),
    );
    resetModelRegistryCache();
    let attempts = 0;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      if (attempts++ === 0) {
        return Promise.reject(new TypeError("fetch failed", { cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }) }));
      }
      return realFetch(input, init);
    });

    const result = await streamPi(turn("model"));

    expect(result.fullText).toBe("second time");
    expect(attempts).toBe(2);
  });
});
