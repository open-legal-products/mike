// Tolerance for endpoints that cannot be trusted to emit structured tool
// calls (localModelMiddleware.ts on the web), rewriting what the model said:
//
//   * <think>…</think> prose becomes reasoning instead of visible text,
//   * tool markup in the text is suppressed rather than shown, and
//   * tool calls described in prose become real tool calls.
//
// Models that write tool markup mid-sentence also mishandle streamed tool
// calls, so a step that declares tools is held back whole and replayed once
// it has ended, as the web replays a non-streamed response.
import {
  collapseTrademarkOwnerCalls,
  parseTextToolCalls,
  TextToolMarkupFilter,
  ThinkTagFilter,
} from "../toolCallParsing";
import type { NormalizedToolCall } from "../types";
import type { StepSink } from "./sink";
import type { PiAi } from "./load";

function recoveredCalls(
  text: string,
  stopReason: PiAi.AssistantMessage["stopReason"],
): PiAi.ToolCall[] {
  const calls: NormalizedToolCall[] = parseTextToolCalls(text, 0, stopReason);
  return collapseTrademarkOwnerCalls(calls).map((call) => ({
    type: "toolCall",
    id: call.id,
    name: call.name,
    arguments: call.input as PiAi.ToolCall["arguments"],
  }));
}

/** The step's message as the tolerant model meant it. */
function rewritten(
  message: PiAi.AssistantMessage,
  parts: { reasoning: string; visible: string; recovered: PiAi.ToolCall[] },
): PiAi.AssistantMessage {
  const providerThinking = message.content.filter(
    (block): block is PiAi.ThinkingContent => block.type === "thinking",
  );
  const providerCalls = message.content.filter(
    (block): block is PiAi.ToolCall => block.type === "toolCall",
  );
  const content: PiAi.AssistantMessage["content"] = [...providerThinking];
  if (parts.reasoning) {
    content.push({
      type: "thinking",
      thinking: parts.reasoning,
      thinkingSignature: "reasoning_content",
    });
  }
  if (parts.visible) content.push({ type: "text", text: parts.visible });
  content.push(...providerCalls, ...parts.recovered);
  return {
    ...message,
    content,
    stopReason: parts.recovered.length ? "toolUse" : message.stopReason,
  };
}

/** Filters a streamed step's text as it arrives; recovers tool calls at the end. */
class StreamingTolerance implements StepSink {
  private readonly think = new ThinkTagFilter();
  private readonly markup = new TextToolMarkupFilter();
  private rawText = "";
  private tagReasoning = "";
  private visible = "";
  private sawProviderToolCall = false;

  constructor(private readonly next: StepSink) {}

  activity() {
    this.next.activity();
  }
  reasoningStart() {
    this.next.reasoningStart();
  }
  reasoningDelta(delta: string) {
    this.next.reasoningDelta(delta);
  }
  reasoningEnd() {
    this.next.reasoningEnd();
  }
  toolInputStart(call: { id: string; name: string }) {
    this.next.toolInputStart(call);
  }
  toolCall(call: PiAi.ToolCall) {
    this.sawProviderToolCall = true;
    this.next.toolCall(call);
  }

  text(delta: string) {
    this.rawText += delta;
    this.route(this.think.feed(delta));
  }

  private route({ content, reasoning }: { content: string[]; reasoning: string[] }) {
    for (const chunk of reasoning) {
      if (!chunk) continue;
      this.tagReasoning += chunk;
      this.next.reasoningDelta(chunk);
    }
    this.show(this.markup.feed(content.join("")));
  }

  private show(text: string) {
    if (!text) return;
    this.visible += text;
    this.next.text(text);
  }

  finish(message: PiAi.AssistantMessage): PiAi.AssistantMessage {
    this.route(this.think.flush());
    this.show(this.markup.flush());
    const recovered =
      !this.sawProviderToolCall && this.rawText
        ? recoveredCalls(this.rawText, message.stopReason)
        : [];
    for (const call of recovered) {
      this.next.toolInputStart({ id: call.id, name: call.name });
      this.next.toolCall(call);
    }
    return this.next.finish(
      rewritten(message, { reasoning: this.tagReasoning, visible: this.visible, recovered }),
    );
  }
}

/** Holds a whole step back and replays it once it has ended. */
class BufferedTolerance implements StepSink {
  constructor(private readonly next: StepSink) {}

  activity() {
    this.next.activity();
  }
  reasoningStart() {}
  reasoningDelta() {}
  reasoningEnd() {}
  text() {}
  toolInputStart() {}
  toolCall() {}

  finish(message: PiAi.AssistantMessage): PiAi.AssistantMessage {
    const text = message.content
      .filter((block): block is PiAi.TextContent => block.type === "text")
      .map((block) => block.text)
      .join("");
    const providerReasoning = message.content
      .filter((block): block is PiAi.ThinkingContent => block.type === "thinking")
      .map((block) => block.thinking)
      .join("");
    const providerCalls = message.content.filter(
      (block): block is PiAi.ToolCall => block.type === "toolCall",
    );

    const think = new ThinkTagFilter();
    const fed = think.feed(text);
    const flushed = think.flush();
    const tagReasoning = [...fed.reasoning, ...flushed.reasoning].join("");
    const visibleRaw = [...fed.content, ...flushed.content].join("");
    // Only mine the text when the provider reported no tool call itself.
    const recovered = providerCalls.length ? [] : recoveredCalls(visibleRaw, message.stopReason);
    const markup = new TextToolMarkupFilter();
    const visible = markup.feed(visibleRaw) + markup.flush();

    const reasoning = providerReasoning + tagReasoning;
    if (reasoning) {
      this.next.reasoningStart();
      this.next.reasoningDelta(reasoning);
      this.next.reasoningEnd();
    }
    if (visible) this.next.text(visible);
    for (const call of [...providerCalls, ...recovered]) {
      this.next.toolInputStart({ id: call.id, name: call.name });
      this.next.toolCall(call);
    }
    return this.next.finish(rewritten(message, { reasoning: tagReasoning, visible, recovered }));
  }
}

/** The sink a tolerant model's step goes through before reaching `next`. */
export function tolerantSink(next: StepSink, hasTools: boolean): StepSink {
  return hasTools ? new BufferedTolerance(next) : new StreamingTolerance(next);
}
