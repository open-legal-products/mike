// The desktop uses Pi to stream OpenAI Responses and compatible completions.
// Mike's SDK still prepares each model step and interprets its wire events:
// native web search, citations, tool-call IDs, reasoning and usage all carry
// provider-specific information that a plain text/tool adapter would lose.
import type { Model, StreamOptions } from "@earendil-works/pi-ai" with { "resolution-mode": "import" };
import { aiSdkFetch } from "./aiSdk";

type Protocol = "openai-responses" | "openai-completions";

// Pi is ESM and only the desktop backend needs it. One shared load serves
// every turn; a failed load is retried by the next caller.
let piModules: ReturnType<typeof importPi> | undefined;
function importPi() {
  return Promise.all([
    import("@earendil-works/pi-ai/utils/transcript"),
    import("@earendil-works/pi-ai/api/openai-responses"),
    import("@earendil-works/pi-ai/api/openai-completions"),
  ]);
}
function loadPi() {
  piModules ??= importPi().catch((error) => {
    piModules = undefined;
    throw error;
  });
  return piModules;
}

/** Load Pi at startup so the first turn does not wait for its modules. */
export function preloadDesktopModelTransport(): Promise<unknown> {
  return loadPi();
}

export function desktopModelFetch(protocol: Protocol): typeof fetch {
  if (!process.env.MIKE_DESKTOP_PI_JOURNAL_DIR) return aiSdkFetch;

  return async (input, init) => {
    // The SDK also uses this fetch for non-streaming generateObject/generateText.
    // Their response is a single provider JSON document.
    if (typeof init?.body !== "string") return aiSdkFetch(input, init);
    const payload = JSON.parse(init.body);
    if (payload?.stream !== true || typeof payload.model !== "string") return aiSdkFetch(input, init);

    const target = input instanceof Request ? input.url : input.toString();
    const url = new URL(target);
    const suffix = protocol === "openai-responses" ? "/responses" : "/chat/completions";
    if (!url.pathname.endsWith(suffix)) return aiSdkFetch(input, init);
    const baseUrl = url.origin + url.pathname.slice(0, -suffix.length);
    const model = {
      id: payload.model, name: payload.model, baseUrl,
      provider: "mike-desktop", input: ["text"], reasoning: false,
      // Mike supplies the complete provider payload, including its limits.
      contextWindow: 0, maxTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    } satisfies Omit<Model<Protocol>, "api">;
    const [{ normalizeContext }, responses, completions] = await loadPi();
    const context = normalizeContext({ messages: [] });
    let resolveResponse!: (response: Response) => void;
    let rejectResponse!: (error: unknown) => void;
    const result = new Promise<Response>((resolve, reject) => {
      resolveResponse = resolve;
      rejectResponse = reject;
    });
    const stop = new AbortController();
    const signal = init.signal ? AbortSignal.any([init.signal, stop.signal]) : stop.signal;
    const requestHeaders = new Headers(init.headers);
    const options: StreamOptions = {
      // Pi's client requires a key even for a keyless Ollama. Only the
      // credentials selected by Mike are forwarded at the HTTP boundary below.
      apiKey: requestHeaders.get("authorization")?.replace(/^Bearer /i, "") || "keyless",
      identity: { userAgent: "short" },
      signal,
      maxRetries: 0, // Mike owns quota classification and retry policy.
      onPayload: () => payload,
      fetch: async (_piUrl, piInit) => {
        const headers = new Headers(requestHeaders);
        const userAgent = new Headers(piInit?.headers).get("user-agent");
        if (userAgent) headers.set("user-agent", userAgent);
        // Keep the exact URL, headers and SSE validation selected by Mike,
        // including tenant routing, keyless Ollama and cancellation.
        let response: Response;
        try {
          response = await aiSdkFetch(input, { ...init, body: piInit?.body, headers, signal });
        } catch (error) {
          rejectResponse(error);
          throw error;
        }
        if (!response.body) {
          resolveResponse(response.clone());
          return response;
        }
        // Give Pi and Mike the same response. OpenAI can terminate a 200 SSE
        // stream with a provider error, a content-filter finish or just [DONE].
        // Re-encoding Pi's normalized events loses the original error envelope,
        // sources and stop semantics that Mike's existing SDK interprets.
        const piResponse = response.clone();
        const reader = response.body.getReader();
        const body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            const chunk = await reader.read();
            if (chunk.done) controller.close();
            else controller.enqueue(chunk.value);
          },
          cancel(reason) {
            stop.abort(reason);
            return reader.cancel(reason);
          },
        });
        resolveResponse(new Response(body, response));
        return piResponse;
      },
    };
    const events = protocol === "openai-responses"
      ? responses.stream({ ...model, api: protocol }, context, options)
      : completions.stream({ ...model, api: protocol }, context, options);

    async function finish() {
      try {
        for await (const event of events) {
          if (event.type === "error") throw new Error(event.error.errorMessage || "Model stream failed");
        }
      } catch (error) {
        // Before the HTTP handoff this is a request failure. After it, the
        // consumer has the original response and owns provider errors.
        rejectResponse(error);
      }
    }
    void finish();
    return result;
  };
}
