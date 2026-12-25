import { describe, expect, it } from "vitest";
import type { AssistantEvent, Message } from "@/app/components/shared/types";
import { summarizeRunChat } from "./runPreview";

const user = (content: string): Message => ({ role: "user", content });
const assistant = (id: string, content: string, events: AssistantEvent[] = []): Message => ({
  id,
  role: "assistant",
  content,
  events,
});
const toolCall = (title: string, status: "ok" | "error" = "ok") =>
  ({
    type: "mcp_tool_call",
    connector_id: "c1",
    connector_name: "Case Knowledge",
    tool_name: "get_connections",
    tool_title: title,
    openai_tool_name: "mcp_get_connections",
    status,
  }) as AssistantEvent;

describe("summarizeRunChat", () => {
  it("previews the run's own answer, not a later one in the same chat", () => {
    const messages = [user("First"), assistant("a1", "The first answer."), user("Second"), assistant("a2", "Later.")];
    expect(summarizeRunChat(messages, "a1").answer).toBe("The first answer.");
    // Without its message id, the latest answer is the best guess.
    expect(summarizeRunChat(messages, null).answer).toBe("Later.");
    expect(summarizeRunChat(messages, "gone").answer).toBe("Later.");
  });

  it("keeps prose written before and after a step as separate paragraphs", () => {
    const preview = summarizeRunChat([
      {
        id: "a1",
        role: "assistant",
        content: "Now I'll create the case:Understood, I cancelled it.",
        events: [
          { type: "content", text: "Now I'll create the case:" },
          { type: "mcp_tool_call", connector_id: "c1", connector_name: "Case Knowledge", tool_name: "create_case", openai_tool_name: "mcp_create_case", status: "ok" } as AssistantEvent,
          { type: "content", text: "Understood, I cancelled it." },
        ],
      },
    ], "a1");
    expect(preview.answer).toBe("Now I'll create the case:\n\nUnderstood, I cancelled it.");
  });

  it("lists an action the person declined, which never ran", () => {
    const ask = (id: string, title: string) =>
      ({
        type: "ask_inputs",
        event_id: `ask-${id}`,
        items: [
          {
            id,
            kind: "approval",
            title,
            connector_name: "Case Knowledge",
            tool_name: title,
            arguments: {},
            binding: { type: "mcp", connector_id: "c1", tool_id: "t1" },
          },
        ],
      }) as AssistantEvent;
    const preview = summarizeRunChat([
      {
        id: "a1",
        role: "assistant",
        content: "Done.",
        events: [
          ask("i1", "Create Case"),
          { type: "ask_inputs_response", assistant_message_id: "a1", ask_event_id: "ask-i1", responses: [{ id: "i1", kind: "approval", decision: "reject" }] } as AssistantEvent,
          ask("i2", "Upload Document"),
          { type: "ask_inputs_response", assistant_message_id: "a1", ask_event_id: "ask-i2", responses: [{ id: "i2", kind: "approval", decision: "approve" }] } as AssistantEvent,
          { type: "mcp_tool_call", connector_id: "c1", connector_name: "Case Knowledge", tool_name: "upload", tool_title: "Upload Document", openai_tool_name: "mcp_upload", status: "ok" } as AssistantEvent,
        ],
      },
    ], "a1");
    expect(preview.steps.map((step) => step.label)).toEqual([
      "Create Case · Case Knowledge (you declined)",
      "Upload Document · Case Knowledge",
    ]);
  });

  it("lists the steps in order, folding repeats into a count and marking failures", () => {
    const events = [
      toolCall("Get connections"),
      toolCall("Get connections"),
      { type: "web_search", query: "BGB 634a" } as unknown as AssistantEvent,
      toolCall("List cases", "error"),
      { type: "content", text: "Done." } as AssistantEvent,
    ];
    const { steps } = summarizeRunChat([user("Go"), assistant("a1", "Done.", events)], "a1");
    expect(steps).toEqual([
      { label: "Get connections · Case Knowledge", failed: false, count: 2 },
      { label: "Searched the web", failed: false, count: 1 },
      { label: "List cases · Case Knowledge", failed: true, count: 1 },
    ]);
  });

  it("marks a case-law fetch that failed, apart from the searches that worked", () => {
    const events = [
      { type: "courtlistener_search", query: "negligence" } as unknown as AssistantEvent,
      { type: "courtlistener_get_cases", cluster_ids: [1], case_count: 0, opinion_count: 0, error: "Something went wrong." } as unknown as AssistantEvent,
      { type: "courtlistener_get_cases", cluster_ids: [2], case_count: 1, opinion_count: 1 } as unknown as AssistantEvent,
    ];
    const { steps } = summarizeRunChat([user("Go"), assistant("a1", "Done.", events)], "a1");
    expect(steps).toEqual([
      { label: "Searched case law", failed: false, count: 1 },
      { label: "Searched case law", failed: true, count: 1 },
      { label: "Searched case law", failed: false, count: 1 },
    ]);
  });

  it("shows the approval a run waits for, with its arguments", () => {
    const ask = {
      type: "ask_inputs",
      event_id: "e1",
      items: [
        {
          id: "i1",
          kind: "approval",
          connector_name: "Case Knowledge",
          tool_name: "get_connections",
          title: "Get connections",
          arguments: { caseId: "2026-0412" },
          binding: { type: "mcp", connector_id: "c1", tool_id: "t1" },
        },
      ],
    } as AssistantEvent;
    const preview = summarizeRunChat([user("Go"), assistant("a1", "", [ask])], "a1");
    expect(preview.answer).toBeNull();
    expect(preview.decision).toEqual({
      kind: "approval",
      title: "Get connections",
      connectorName: "Case Knowledge",
      argumentsText: '{\n  "caseId": "2026-0412"\n}',
    });
  });

  it("shows the questions a run asks, and nothing once they are answered", () => {
    const ask = {
      type: "ask_inputs",
      event_id: "e1",
      items: [{ id: "q1", kind: "text", question: "Which matter?" }],
    } as AssistantEvent;
    expect(summarizeRunChat([user("Go"), assistant("a1", "", [ask])]).decision).toEqual({
      kind: "questions",
      questions: ["Which matter?"],
    });
    expect(summarizeRunChat([user("Go"), assistant("a1", "", [ask]), user("Smith")]).decision).toBeNull();
  });
});
