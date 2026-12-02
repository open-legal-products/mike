import { afterEach, describe, expect, it, vi } from "vitest";

import { desktopModelFetch } from "./desktopPiFetch";

const url = "https://api.openai.com/v1/responses";
const request = {
  method: "POST",
  body: JSON.stringify({ model: "gpt-6.1-sol", stream: true, input: "Test" }),
  headers: { Authorization: "Bearer example" },
};

describe("desktop Pi streaming transport", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("preserves the provider's HTTP error status, payload and retry headers", async () => {
    vi.stubEnv("MIKE_DESKTOP_PI_JOURNAL_DIR", "/desktop/profile/pi");
    const body = JSON.stringify({ error: { type: "insufficient_quota", message: "Quota exceeded" } });
    const network = vi.fn().mockResolvedValue(new Response(body, {
      status: 429, headers: { "content-type": "application/json", "retry-after": "30" },
    }));
    vi.stubGlobal("fetch", network);

    const response = await desktopModelFetch("openai-responses")(url, request);
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("30");
    expect(await response.text()).toBe(body);
    expect(network).toHaveBeenCalledTimes(1);
  });

  it("forwards terminal provider error frames and the completion sentinel intact", async () => {
    vi.stubEnv("MIKE_DESKTOP_PI_JOURNAL_DIR", "/desktop/profile/pi");
    const body = 'event: error\ndata: {"error":{"code":"insufficient_quota","message":"Quota exceeded"}}\n\ndata: [DONE]\n\n';
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body, {
      headers: { "content-type": "text/event-stream" },
    })));

    const response = await desktopModelFetch("openai-responses")(url, request);
    // The same two trailing newlines as Mike's shared aiSdkFetch transport.
    expect(await response.text()).toBe(body + "\n\n");
  });

  it("cancelling a returned response interrupts the provider's outstanding request", async () => {
    vi.stubEnv("MIKE_DESKTOP_PI_JOURNAL_DIR", "/desktop/profile/pi");
    let active: AbortSignal | undefined;
    const network = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      active = init?.signal ?? undefined;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          active?.addEventListener("abort", () => controller.error(active?.reason), { once: true });
        },
      });
      return Promise.resolve(new Response(stream, { headers: { "content-type": "text/event-stream" } }));
    });
    vi.stubGlobal("fetch", network);

    const response = await desktopModelFetch("openai-responses")(url, request);
    expect(active?.aborted).toBe(false);
    await response.body!.cancel();
    await vi.waitFor(() => expect(active?.aborted).toBe(true));
  });
});
