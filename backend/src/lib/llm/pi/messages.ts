import type { LlmMessage, OpenAIToolSchema } from "../types";
import type { PiAi } from "./load";
import type { PiTarget } from "./models";

const NO_USAGE: PiAi.Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/**
 * The stored conversation as Pi messages. An earlier assistant turn carries
 * its reasoning only to a model declared to replay it, as the field the
 * Chat Completions endpoint reads it from; it is attributed to the target
 * model, which is the only model Pi replays thinking to.
 */
export function toPiMessages(
  messages: readonly LlmMessage[],
  target: PiTarget,
  now = Date.now(),
): PiAi.Message[] {
  return messages.map((message): PiAi.Message => {
    if (message.role === "user") {
      return { role: "user", content: message.content, timestamp: now };
    }
    const content: PiAi.AssistantMessage["content"] = [];
    if (target.replayReasoning && message.reasoning?.trim()) {
      content.push({
        type: "thinking",
        thinking: message.reasoning,
        thinkingSignature: "reasoning_content",
      });
    }
    content.push({ type: "text", text: message.content });
    return {
      role: "assistant",
      content,
      api: target.model.api,
      provider: target.model.provider,
      model: target.model.id,
      usage: NO_USAGE,
      stopReason: "stop",
      timestamp: now,
    };
  });
}

export function toPiTools(tools: readonly OpenAIToolSchema[]): PiAi.Tool[] {
  return tools.map((tool) => ({
    name: tool.function.name,
    description: tool.function.description,
    parameters: tool.function.parameters as PiAi.Tool["parameters"],
  }));
}

export function userMessage(text: string): PiAi.UserMessage {
  return { role: "user", content: text, timestamp: Date.now() };
}

export function toolResultMessage(
  call: PiAi.ToolCall,
  output: string,
  isError: boolean,
): PiAi.ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId: call.id,
    toolName: call.name,
    content: [{ type: "text", text: output }],
    isError,
    timestamp: Date.now(),
  };
}

export function messageText(message: PiAi.AssistantMessage): string {
  return message.content
    .filter((block): block is PiAi.TextContent => block.type === "text")
    .map((block) => block.text)
    .join("");
}

export function messageToolCalls(message: PiAi.AssistantMessage): PiAi.ToolCall[] {
  return message.content.filter(
    (block): block is PiAi.ToolCall => block.type === "toolCall",
  );
}
