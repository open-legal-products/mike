import type { ProviderWebSearchEvent } from "../types";
import type { PiAi } from "./load";

/** Where one step's output goes, in order. */
export interface StepSink {
  activity(): void;
  text(delta: string): void;
  reasoningStart(): void;
  reasoningDelta(delta: string): void;
  reasoningEnd(): void;
  /** The model began writing a call; its arguments are still streaming. */
  toolInputStart(call: { id: string; name: string }): void;
  /** The call is complete. */
  toolCall(call: PiAi.ToolCall): void;
  /** The step ended; returns the message it leaves in the conversation. */
  finish(message: PiAi.AssistantMessage): PiAi.AssistantMessage;
}

export type StepHandlers = {
  onActivity?: () => void;
  onText?: (delta: string) => void;
  onReasoningDelta?: (delta: string) => void;
  onReasoningEnd?: () => void;
  onToolInputStart?: (call: { id: string; name: string }) => void;
  onToolCall?: (call: PiAi.ToolCall) => void;
  /** The provider's own search; reported by the step itself, not the sink. */
  onWebSearch?: (event: ProviderWebSearchEvent) => void;
};

/**
 * Callbacks for a sink. A reasoning block ends when Pi ends it, or as soon as
 * text or a tool call follows it: Chat Completions endpoints stream reasoning
 * and text as fields of the same chunks, and Pi closes its single thinking
 * block only when the step ends.
 */
export function handlerSink(handlers: StepHandlers): StepSink {
  let reasoningOpen = false;
  const endReasoning = () => {
    if (!reasoningOpen) return;
    reasoningOpen = false;
    handlers.onReasoningEnd?.();
  };
  return {
    activity: () => handlers.onActivity?.(),
    text(delta) {
      endReasoning();
      handlers.onText?.(delta);
    },
    reasoningStart() {
      reasoningOpen = true;
    },
    reasoningDelta(delta) {
      reasoningOpen = true;
      handlers.onReasoningDelta?.(delta);
    },
    reasoningEnd: endReasoning,
    toolInputStart(call) {
      endReasoning();
      handlers.onToolInputStart?.(call);
    },
    toolCall(call) {
      endReasoning();
      handlers.onToolCall?.(call);
    },
    finish(message) {
      endReasoning();
      return message;
    },
  };
}
