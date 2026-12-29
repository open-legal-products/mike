import type { AssistantEvent, Message } from "@/app/components/shared/types";
import { findPendingAskInput } from "@/app/lib/pendingAskInput";

export type RunPreviewStep = { label: string; failed: boolean; count: number };

/** What a run waiting for its person is waiting on. */
export type RunPreviewDecision =
  | {
      kind: "approval";
      /** The action, e.g. "Send email". */
      title: string;
      connectorName: string;
      account?: string;
      /** The arguments that run on approval, as indented JSON. */
      argumentsText: string;
    }
  | { kind: "questions"; questions: string[] };

export type RunPreview = {
  /** The run's answer as Markdown, or null while there is none. */
  answer: string | null;
  steps: RunPreviewStep[];
  decision: RunPreviewDecision | null;
};

/** Longest argument text shown; the chat shows all of it. */
const MAX_ARGUMENTS_CHARS = 1200;

function stepFor(event: AssistantEvent): { label: string; failed: boolean } | null {
  switch (event.type) {
    case "mcp_tool_call":
      return { label: `${event.tool_title || event.tool_name} · ${event.connector_name}`, failed: event.status === "error" };
    case "delegation":
      return { label: `Subagent: ${event.title}`, failed: event.status === "failed" };
    case "web_search":
      return { label: "Searched the web", failed: false };
    case "web_read":
      return { label: "Read a web page", failed: false };
    case "doc_search":
    case "doc_find":
      return { label: "Searched documents", failed: false };
    case "doc_read":
      return { label: "Read a document", failed: false };
    case "doc_created":
      return { label: "Created a document", failed: false };
    case "doc_edited":
      return { label: "Edited a document", failed: false };
    case "error":
      return { label: "Ran into an error", failed: true };
    default:
      return event.type.startsWith("courtlistener_")
        ? { label: "Searched case law", failed: "error" in event && Boolean(event.error) }
        : null;
  }
}

/** The approvals in a message the person turned down, by ask item id. */
function declinedApprovals(events: readonly AssistantEvent[]): Set<string> {
  const declined = new Set<string>();
  for (const event of events) {
    if (event.type !== "ask_inputs_response") continue;
    for (const response of event.responses) {
      if (response.kind === "approval" && response.decision === "reject") declined.add(response.id);
    }
  }
  return declined;
}

function stepsOf(message: Message | undefined): RunPreviewStep[] {
  const events = message?.events ?? [];
  const declined = declinedApprovals(events);
  const steps: RunPreviewStep[] = [];
  const add = (step: { label: string; failed: boolean }) => {
    const last = steps.at(-1);
    // A burst of the same step reads as one line with a count.
    if (last && last.label === step.label && last.failed === step.failed) last.count += 1;
    else steps.push({ ...step, count: 1 });
  };
  for (const event of events) {
    // An approved action shows as the tool call that follows it; a declined
    // one never ran, so it is listed here or not at all.
    if (event.type === "ask_inputs") {
      for (const item of event.items) {
        if (item.kind === "approval" && declined.has(item.id)) {
          add({ label: `${item.title} · ${item.connector_name} (you declined)`, failed: false });
        }
      }
      continue;
    }
    const step = stepFor(event);
    if (step) add(step);
  }
  return steps;
}

function argumentsText(value: Record<string, unknown>): string {
  let text: string;
  try {
    text = JSON.stringify(value, null, 2) ?? "";
  } catch {
    text = "";
  }
  return text.length > MAX_ARGUMENTS_CHARS ? `${text.slice(0, MAX_ARGUMENTS_CHARS)}\n…` : text;
}

function decisionOf(messages: readonly Message[]): RunPreviewDecision | null {
  const pending = findPendingAskInput(messages);
  if (!pending) return null;
  const approval = pending.event.items.find((item) => item.kind === "approval");
  if (approval?.kind === "approval") {
    return {
      kind: "approval",
      title: approval.title,
      connectorName: approval.connector_name,
      ...(approval.account ? { account: approval.account } : {}),
      argumentsText: argumentsText(approval.arguments),
    };
  }
  const questions = pending.event.items.flatMap((item) => ("question" in item && item.question ? [item.question] : []));
  return { kind: "questions", questions };
}

/**
 * The answer as the chat shows it: each block of prose (and each text card)
 * between steps reads as its own paragraph, so text written before and after
 * a pause does not run together.
 */
function answerOf(message: Message | undefined): string | null {
  if (!message) return null;
  const blocks = (message.events ?? []).flatMap((event) => {
    if (event.type === "content") return event.text.trim() ? [event.text.trim()] : [];
    if (event.type === "text_card") return [`**${event.title}**\n\n${event.text}`];
    return [];
  });
  return (blocks.length ? blocks.join("\n\n") : message.content.trim()) || null;
}

/**
 * What the Runs page previews of a run, from its chat: its answer, the steps
 * it took, and what it is waiting on. A chat can hold more than one run, so
 * the run's own answer is the message it names; without one, the latest.
 */
export function summarizeRunChat(messages: readonly Message[], assistantMessageId?: string | null): RunPreview {
  const assistant = messages.filter((message) => message.role === "assistant");
  const message =
    (assistantMessageId && assistant.find((candidate) => candidate.id === assistantMessageId)) || assistant.at(-1);
  return { answer: answerOf(message), steps: stepsOf(message), decision: decisionOf(messages) };
}
