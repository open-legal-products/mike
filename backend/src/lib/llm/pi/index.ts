// The desktop app's model layer, written on Pi. streamWithProvider and
// completeWithProvider choose it (see providers.ts); it keeps streamAiSdk's
// and completeAiSdkText's contract (see __tests__/contract) without loading
// the AI SDK.
import { asProviderStallError, withKeySource } from "../providerErrors";
import { completionMaxOutputTokens, completionReasoningLevel } from "../shared";
import type { CompleteProviderParams, StreamChatParams, StreamChatResult } from "../types";
import { runStep } from "./events";
import { loadPi } from "./load";
import { messageText, userMessage } from "./messages";
import { runPiTurn, tokenUsage } from "./loop";
import { resolvePiTarget } from "./targets";

export { preloadPiModelLayer } from "./load";

export async function streamPi(params: StreamChatParams): Promise<StreamChatResult> {
  const pi = await loadPi();
  return runPiTurn(pi, resolvePiTarget(pi, params.model, params.apiKeys), params);
}

export async function completePiText(params: CompleteProviderParams): Promise<string> {
  const pi = await loadPi();
  const target = resolvePiTarget(pi, params.model, params.apiKeys);
  // Sent through Pi's options or the target's own payload edit, whichever
  // carries this provider's level.
  const reasoning = completionReasoningLevel(target.modelId, target.reasoningControls);
  try {
    const message = await runStep(pi, target, {
      context: {
        ...(params.systemPrompt !== undefined ? { systemPrompt: params.systemPrompt } : {}),
        messages: [userMessage(params.user)],
      },
      request: {
        reasoning,
        // See completionMaxOutputTokens: thinking is output too.
        maxTokens: completionMaxOutputTokens(params.maxTokens, reasoning),
        toolsForbidden: false,
        oneShot: true,
      },
      signal: params.abortSignal,
      handlers: {},
    });
    const usage = tokenUsage(message.usage);
    if (usage) params.onUsage?.(usage);
    return messageText(message);
  } catch (error) {
    // The provider's own error, unconverted (callers classify it), with
    // whose key was sent recorded on it for the reporting level. A stall is
    // the one exception: it becomes the error a streamed stall becomes.
    const stalled = asProviderStallError(error, {
      label: target.label,
      modelId: target.modelId,
      keySource: target.keySource,
      provider: target.provider,
    });
    throw withKeySource(stalled ?? error, target.keySource, target.provider);
  }
}
