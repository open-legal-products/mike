import { providerFailureResponse } from "./providerErrors";
import { normalizeReasoningLevelForModel, providerForModel } from "./models";
import type {
  CompleteProviderParams,
  ReasoningLevel,
  StreamChatParams,
  StreamChatResult,
} from "./types";
import { REASONING_LEVELS } from "./types";
import { usesDesktopPi } from "../desktop";

export { ollamaAuthHeaders } from "./providerConfig";
export { bedrockModelSupportsCachePoint } from "./models";

// The AI SDK layer and its adapters load only when a request takes them, so
// the desktop app's Pi layer never loads an AI SDK module.
const aiSdkLayer = () => import("./aiSdk.js");
const sdkProviders = () => import("./sdkProviders.js");

export async function bedrockClaudeMaxOutputTokens(
  ...args: Parameters<typeof import("./sdkProviders").bedrockClaudeMaxOutputTokens>
): ReturnType<typeof import("./sdkProviders").bedrockClaudeMaxOutputTokens> {
  return (await sdkProviders()).bedrockClaudeMaxOutputTokens(...args);
}

type ModelLayer = {
  stream(params: StreamChatParams): Promise<StreamChatResult>;
  complete(params: CompleteProviderParams): Promise<string>;
};

const aiSdkModelLayer: ModelLayer = {
  async stream(params) {
    const adapter = await (await sdkProviders()).createProviderAdapter(params.model, params.apiKeys);
    return (await aiSdkLayer()).streamAiSdk(params, adapter);
  },
  async complete(params) {
    const adapter = await (await sdkProviders()).createProviderAdapter(params.model, params.apiKeys);
    return (await aiSdkLayer()).completeAiSdkText(params, adapter);
  },
};

/**
 * The desktop app's backend runs its model calls on Pi, the web's on the AI
 * SDK. MIKE_DESKTOP_MODEL_LAYER=ai-sdk puts the desktop backend on the AI SDK
 * too: a developer switch for measuring one layer against the other, never
 * set in a release.
 */
export function usesPiModelLayer(): boolean {
  return usesDesktopPi();
}

async function modelLayer(): Promise<ModelLayer> {
  if (!usesPiModelLayer()) return aiSdkModelLayer;
  const { completePiText, streamPi } = await import("./pi/index.js");
  return { stream: streamPi, complete: completePiText };
}

export async function streamWithProvider(
  params: StreamChatParams,
): Promise<StreamChatResult> {
  const normalizedParams = {
    ...params,
    reasoning: normalizeReasoningLevelForModel(
      params.model,
      params.reasoning ?? "none",
    ),
  };
  let streamed = false;
  const marking =
    <A extends unknown[]>(callback?: (...args: A) => void) =>
    (...args: A) => {
      streamed = true;
      callback?.(...args);
    };
  const callbacks = params.callbacks;
  const tracked: StreamChatParams = {
    ...normalizedParams,
    callbacks: callbacks && {
      ...callbacks,
      onContentDelta: marking(callbacks.onContentDelta),
      onReasoningDelta: marking(callbacks.onReasoningDelta),
      onToolInputStart: marking(callbacks.onToolInputStart),
      onToolCallStart: marking(callbacks.onToolCallStart),
      onWebSearch: marking(callbacks.onWebSearch),
    },
  };
  const pi = usesPiModelLayer();
  const layer = await modelLayer();
  try {
    return await layer.stream(tracked);
  } catch (error) {
    // On the desktop a retry would show what already streamed twice, or
    // start a turn the user has stopped.
    if (pi && (streamed || params.abortSignal?.aborted)) throw error;
    const retryReasoning = fallbackReasoningLevelFromProviderError(
      error,
      normalizedParams.reasoning,
    );
    if (retryReasoning) {
      return layer.stream({ ...normalizedParams, reasoning: retryReasoning });
    }
    if (shouldRetryWithoutWebSearch(error, params, streamed)) {
      params.callbacks?.onWebSearch?.({ kind: "unavailable" });
      return layer.stream({
        ...normalizedParams,
        systemPrompt: `${normalizedParams.systemPrompt}\n\nWeb search is unavailable for this answer.`,
        providerWebSearch: null,
      });
    }
    if (
      providerForModel(params.model) === "ollama" &&
      params.tools?.length &&
      !params.requireTools &&
      /does not support tools/i.test(
        error instanceof Error ? error.message : String(error),
      )
    ) {
      return layer.stream({ ...normalizedParams, tools: undefined, runTools: undefined });
    }
    throw error;
  }
}

/**
 * The provider refused the request itself because of its web search tool:
 * the model does not support it, or the account has not turned it on. Once
 * output has streamed, a retry would show it twice.
 */
function shouldRetryWithoutWebSearch(
  error: unknown,
  params: StreamChatParams,
  streamed: boolean,
): boolean {
  return !!params.providerWebSearch && !streamed && isWebSearchRejection(error);
}

function isWebSearchRejection(error: unknown): boolean {
  const response = providerFailureResponse(error);
  return (
    response !== null &&
    response.status >= 400 &&
    response.status < 500 &&
    /web[_ ]?search/i.test(response.body)
  );
}

/**
 * Provider model capabilities can change ahead of the SDK's shared types.
 * Retry request-validation failures at the nearest level advertised by the
 * provider, before any stream content has been emitted.
 */
export function fallbackReasoningLevelFromProviderError(
  error: unknown,
  requested: ReasoningLevel | undefined,
): ReasoningLevel | undefined {
  if (!requested) return undefined;
  const message = error instanceof Error ? error.message : String(error);
  const marker = "supported values are:";
  const markerIndex = message.toLocaleLowerCase().indexOf(marker);
  if (markerIndex < 0) return undefined;
  const supportedText = message.slice(markerIndex + marker.length).trimStart();
  if (!supportedText) return undefined;

  const supported = [...supportedText.matchAll(/'([^']+)'/g)]
    .map((match) => match[1])
    .filter(
      (level): level is ReasoningLevel =>
        !!level && (REASONING_LEVELS as readonly string[]).includes(level),
    );
  if (!supported.length || supported.includes(requested)) return undefined;

  const requestedIndex = REASONING_LEVELS.indexOf(requested);
  return supported.reduce((nearest, candidate) => {
    const nearestDistance = Math.abs(
      REASONING_LEVELS.indexOf(nearest) - requestedIndex,
    );
    const candidateDistance = Math.abs(
      REASONING_LEVELS.indexOf(candidate) - requestedIndex,
    );
    return candidateDistance <= nearestDistance ? candidate : nearest;
  });
}

export async function completeWithProvider(
  params: CompleteProviderParams,
): Promise<string> {
  return (await modelLayer()).complete(params);
}
