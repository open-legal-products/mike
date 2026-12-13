import { ProviderConfigurationError, providerFailureResponse } from "./providerErrors";
import { normalizeReasoningLevelForModel, providerForModel } from "./models";
import type {
  CompleteProviderParams,
  ReasoningLevel,
  StreamChatParams,
  StreamChatResult,
  TokenUsage,
} from "./types";
import { REASONING_LEVELS } from "./types";
import { isDesktopBackend } from "../desktop";
import { recordModelUsage } from "./usageRecorder";
import { cliPrompt, runCliAccount } from "../providerAuth/cliBridge";
import { cliAccountsAllowed } from "../providerAuth/cliBridge";
import { isCliAccountMarker, isCliAccountProvider } from "../providerAuth/types";
import type { UserApiKeys } from "./types";

export { ollamaAuthHeaders } from "./providerConfig";
export { bedrockModelSupportsCachePoint } from "./models";

// The AI SDK layer and its adapters load only on the web backend. The desktop
// app ships without the AI SDK packages, so no module it loads may import them.
const aiSdkLayer = () => import("./aiSdk.js");
const sdkProviders = () => import("./sdkProviders.js");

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
 * A provider the person connected through their signed-in command-line tool
 * (Settings → API Keys → "Use my CLI account") runs on that tool, not on an
 * API. Only plain chat is offered there: the CLI takes one message and has no
 * access to Mike's document tools. Tasks that require tool calling
 * (`requireTools: true`, such as background memory curation) fail explicitly
 * instead of silently succeeding without running any tools.
 */
const cliAccountModelLayer: ModelLayer = {
  async stream(params) {
    const provider = providerForModel(params.model);
    if (!isCliAccountProvider(provider)) throw new Error(`${provider} has no CLI account.`);
    if (params.requireTools) {
      throw new ProviderConfigurationError(
        "This task requires tool calling, which is not supported in CLI account chat-only mode. Add an API key in Settings → API Keys to enable tools and background memory updates.",
      );
    }
    const result = await runCliAccount({
      provider,
      model: params.model,
      prompt: cliPrompt({ systemPrompt: params.systemPrompt, messages: params.messages }),
      signal: params.abortSignal,
      onText: (chunk) => {
        params.callbacks?.onActivity?.();
        params.callbacks?.onContentDelta?.(chunk);
      },
    });
    if (result.usage) {
      params.callbacks?.onUsage?.(result.usage, "stop");
    }
    return { fullText: result.text };
  },
  async complete(params) {
    const provider = providerForModel(params.model);
    if (!isCliAccountProvider(provider)) throw new Error(`${provider} has no CLI account.`);
    const result = await runCliAccount({
      provider,
      model: params.model,
      prompt: cliPrompt({ systemPrompt: params.systemPrompt, messages: [{ role: "user", content: params.user }] }),
      signal: params.abortSignal,
    });
    if (result.usage) {
      params.onUsage?.(result.usage);
    }
    return result.text;
  },
};

function usesCliAccount(model: string, apiKeys: UserApiKeys | undefined): boolean {
  if (!apiKeys || !cliAccountsAllowed()) return false;
  let provider: string;
  try {
    provider = providerForModel(model);
  } catch {
    return false;
  }
  return isCliAccountProvider(provider) && isCliAccountMarker(apiKeys[provider]);
}

/** The desktop app's backend runs its model calls on Pi, the web's on the AI SDK. */
async function modelLayer(model?: string, apiKeys?: UserApiKeys): Promise<ModelLayer> {
  if (model && usesCliAccount(model, apiKeys)) return cliAccountModelLayer;
  if (!isDesktopBackend()) return aiSdkModelLayer;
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
  // Every request either layer makes reports its tokens through onUsage,
  // retries included: each is recorded as one request.
  const context = params.usage;
  const recorded: StreamChatParams = context
    ? {
        ...normalizedParams,
        callbacks: {
          ...callbacks,
          onUsage: (usage, finishReason) => {
            recordModelUsage({ context, model: params.model, apiKeys: params.apiKeys, usage });
            callbacks?.onUsage?.(usage, finishReason);
          },
        },
      }
    : normalizedParams;
  const tracked: StreamChatParams = {
    ...recorded,
    callbacks: recorded.callbacks && {
      ...recorded.callbacks,
      onContentDelta: marking(recorded.callbacks.onContentDelta),
      onReasoningDelta: marking(recorded.callbacks.onReasoningDelta),
      onToolInputStart: marking(recorded.callbacks.onToolInputStart),
      onToolCallStart: marking(recorded.callbacks.onToolCallStart),
      onWebSearch: marking(recorded.callbacks.onWebSearch),
    },
  };
  const pi = isDesktopBackend();
  const layer = await modelLayer(params.model, params.apiKeys);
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
      return layer.stream({ ...recorded, reasoning: retryReasoning });
    }
    if (shouldRetryWithoutWebSearch(error, params, streamed)) {
      params.callbacks?.onWebSearch?.({ kind: "unavailable" });
      return layer.stream({
        ...recorded,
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
      return layer.stream({ ...recorded, tools: undefined, runTools: undefined });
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
  const context = params.usage;
  const onUsage = context
    ? (usage: TokenUsage) => {
        recordModelUsage({ context, model: params.model, apiKeys: params.apiKeys, usage });
        params.onUsage?.(usage);
      }
    : params.onUsage;
  return (await modelLayer(params.model, params.apiKeys)).complete(onUsage ? { ...params, onUsage } : params);
}
