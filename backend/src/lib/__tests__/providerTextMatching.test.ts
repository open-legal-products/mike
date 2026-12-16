// A provider's error body and message are whatever the endpoint sent, and a
// user can point Bring Your Own Keys at an endpoint of their own. Matching
// that text must stay linear in its size, because it runs on the event loop.
import type { APICallError as ApiCallErrorClass } from "ai" with {
  "resolution-mode": "import",
};
import { beforeAll, describe, expect, it } from "vitest";
import { isDeterministicProviderQuota } from "../llm/providerErrors";
import { diagnosticErrorTags } from "../observability/sentryPrivacy";

// The AI SDK is ESM-only; this CommonJS test loads it the way the backend does.
let APICallError: typeof ApiCallErrorClass;
beforeAll(async () => {
  ({ APICallError } = await import("ai"));
});

function apiError(statusCode: number, message: string, responseBody: string) {
  return new APICallError({
    message,
    url: "https://api.example.com/v1/chat/completions",
    requestBodyValues: {},
    statusCode,
    responseBody,
    isRetryable: false,
  });
}

function elapsed(run: () => unknown): number {
  const started = performance.now();
  run();
  return performance.now() - started;
}

// Each shape took several seconds at a quarter of this size before the fix.
const LARGE = 256 * 1024;
const BUDGET_MS = 1_000;

describe("429 quota verdict", () => {
  const quota = (body: string) => isDeterministicProviderQuota(apiError(429, "Too many requests", body));

  it("reads a large body with no verdict in linear time", () => {
    const body = "quota ".repeat(LARGE / 6);
    expect(elapsed(() => expect(quota(body)).toBe(false))).toBeLessThan(BUDGET_MS);
  });

  it("still recognises the plan verdict, wherever the first quota is", () => {
    expect(quota("Quota exceeded for metric requests, limit: 0, model: m")).toBe(true);
    expect(quota(`${"quota ".repeat(1000)}limit: 0`)).toBe(true);
    expect(quota("You exceeded your current quota.\nPlease retry.\nlimit:0")).toBe(true);
  });

  it("still refuses what is not that verdict", () => {
    expect(quota("Quota exceeded, limit: 05")).toBe(false);
    expect(quota("Quota exceeded, limit: 0.5")).toBe(false);
    expect(quota("limit: 0 reached before any quota was named")).toBe(false);
    expect(quota("Rate limit reached")).toBe(false);
  });
});

describe("provider refusal reason", () => {
  const reason = (message: string) => diagnosticErrorTags(apiError(400, message, "{}")).provider_reason;

  it.each(["image ", "tool"])("reads a long message of repeated %j in linear time", (word) => {
    const message = word.repeat(LARGE / word.length);
    expect(elapsed(() => reason(message))).toBeLessThan(BUDGET_MS);
  });

  it("still names the reason a provider states", () => {
    expect(reason("image exceeds 5 MB maximum")).toBe("invalid_image");
    expect(reason("Invalid schema for function 'search': missing type")).toBe("invalid_tool_schema");
    expect(reason("the tool search has an invalid schema")).toBe("invalid_tool_schema");
    expect(reason("prompt is too long: 250000 tokens > 200000 maximum")).toBe("prompt_too_long");
  });

  it("names the reason when a long message follows it", () => {
    expect(reason(`image is invalid. ${"detail ".repeat(20_000)}`)).toBe("invalid_image");
  });
});
