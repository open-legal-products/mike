import type * as PiAi from "@earendil-works/pi-ai" with {
  "resolution-mode": "import",
};

export type { PiAi };

export type LoadedPi = {
  pi: typeof PiAi;
  /** One registry for the process; credentials only ever come per request. */
  models: PiAi.MutableModels;
};

/** The Pi provider every OpenAI-compatible endpoint (custom, declared, Ollama) is sent through. */
export const COMPATIBLE_PROVIDER = "mike-openai-compatible";

/**
 * No environment, no files: Pi resolves a key only from the request's own
 * `apiKey`, so a request without one fails before anything is sent instead of
 * picking up OPENAI_API_KEY or ~/.aws from the host.
 */
const SEALED_AUTH_CONTEXT: PiAi.AuthContext = {
  env: async () => undefined,
  fileExists: async () => false,
};

async function importPi(): Promise<LoadedPi> {
  const [pi, { openaiProvider }, { anthropicProvider }, { openAICompletionsApi }] =
    await Promise.all([
      import("@earendil-works/pi-ai"),
      import("@earendil-works/pi-ai/providers/openai"),
      import("@earendil-works/pi-ai/providers/anthropic"),
      import("@earendil-works/pi-ai/api/openai-completions.lazy"),
    ]);
  const models = pi.createModels({ authContext: SEALED_AUTH_CONTEXT });
  models.setProvider(openaiProvider());
  models.setProvider(anthropicProvider());
  models.setProvider(
    pi.createProvider({
      id: COMPATIBLE_PROVIDER,
      name: "OpenAI-compatible endpoint",
      auth: {
        apiKey: {
          name: "Endpoint API key",
          resolve: async ({ credential }) =>
            credential?.key ? { auth: { apiKey: credential.key } } : undefined,
        },
      },
      models: [],
      api: openAICompletionsApi(),
    }),
  );
  return { pi, models };
}

let loading: Promise<LoadedPi> | undefined;

export function loadPi(): Promise<LoadedPi> {
  loading ??= importPi().catch((error: unknown) => {
    loading = undefined;
    throw error;
  });
  return loading;
}

/**
 * Load Pi and the wire modules its providers import on first use, so the
 * first chat after startup does not pay for them.
 */
export async function preloadPiModelLayer(): Promise<void> {
  await Promise.all([
    loadPi(),
    import("@earendil-works/pi-ai/api/openai-responses"),
    import("@earendil-works/pi-ai/api/anthropic-messages"),
    import("@earendil-works/pi-ai/api/openai-completions"),
  ]);
}
