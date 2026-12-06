import { beforeEach, describe, expect, it, vi } from "vitest";

// The tool loop is the second door into a project's documents. Standing in a
// CHAT (its creator, or an email on its share list) is not standing in the
// project whose documents edit_document / replicate_document / generate_*
// would write, so routes pass `allowDocumentMutation: false` for a caller who
// may talk in the thread but not edit the container. These pin both halves of
// that gate: the schemas the model is shown, and what happens if it asks for
// a writer anyway.

const { streamChatWithTools, runToolCalls } = vi.hoisted(() => ({
  streamChatWithTools: vi.fn(async (_params: StreamChatCall) => ({
    fullText: "",
  })),
  runToolCalls: vi.fn(async (_calls: { function: { name: string } }[]) => ({
    toolResults: [],
    docsRead: [],
    docsFound: [],
    docsCreated: [],
    docsReplicated: [],
    workflowsApplied: [],
    docsEdited: [],
    askInputsEvents: [],
    courtlistenerEvents: [],
    caseCitationEvents: [],
    mcpEvents: [],
  })),
}));

vi.mock("../../../../lib/llm", async () => ({
  ...(await vi.importActual<Record<string, unknown>>("../../../../lib/llm/models")),
  streamChatWithTools: (params: StreamChatCall) => streamChatWithTools(params),
}));

vi.mock("../../../../lib/mcpConnectors", () => ({
  buildUserMcpTools: vi.fn(async () => []),
}));
vi.mock("../../../../lib/integrations/googleDrive", async importOriginal => ({
  ...await importOriginal<typeof import("../../../../lib/integrations/googleDrive")>(),
  buildGoogleDriveTools: vi.fn(async () => []),
}));
vi.mock("../../../../lib/integrations/googleWorkspace", async importOriginal => ({
  ...await importOriginal<typeof import("../../../../lib/integrations/googleWorkspace")>(),
  buildGoogleWorkspaceTools: vi.fn(async () => []),
}));

vi.mock("../tools/toolDispatcher", () => ({
  runToolCalls: (calls: { function: { name: string } }[]) =>
    runToolCalls(calls),
}));

import { scriptedDb } from "../../../../__tests__/helpers/scriptedDb";
import { buildUserMcpTools } from "../../../../lib/mcpConnectors";
import { buildGoogleDriveTools } from "../../../../lib/integrations/googleDrive";
import { buildGoogleWorkspaceTools } from "../../../../lib/integrations/googleWorkspace";
import { runLLMStream, sanitizeAssistantSseChunk } from "../streaming";
import { PROJECT_EXTRA_TOOLS } from "../tools/toolSchemas";

type RunToolsFn = (
  calls: { id: string; name: string; input: Record<string, unknown> }[],
) => Promise<{ tool_use_id: string; content: string }[]>;

// The mock stands in for llm.streamChatWithTools; declaring its parameter
// (rather than leaving the stub zero-arity) is what lets tsc check the
// `mock.calls[0][0]` lookups and the mockImplementation overrides below —
// with `vi.fn(async () => …)` the call tuple is empty and every assertion on
// it type-checks vacuously.
type StreamChatCall = {
  systemPrompt: string;
  messages: { role: string; content: string }[];
  tools: { function: { name: string } }[];
  maxIterations: number;
  runTools?: RunToolsFn;
  [key: string]: unknown;
};

function baseParams() {
  return {
    // #383 validates the requested model inside runLLMStream itself.
    model: "gemini-3-flash-preview",
    apiMessages: [{ role: "user", content: "hi" }],
    docStore: new Map(),
    docIndex: {},
    userId: "u1",
    db: {} as never,
    write: vi.fn(),
    extraTools: PROJECT_EXTRA_TOOLS,
  };
}

function advertisedToolNames(): string[] {
  const params = streamChatWithTools.mock.calls[0]?.[0] as {
    tools: { function: { name: string } }[];
  };
  return params.tools.map((tool) => tool.function.name);
}

const WRITERS = [
  "edit_document",
  "replicate_document",
  "generate_docx",
  "generate_excel",
  "generate_ppt",
];

beforeEach(() => {
  vi.clearAllMocks();
  streamChatWithTools.mockResolvedValue({ fullText: "" });
});

describe("runLLMStream document-mutation gating", () => {
  it("treats an SDK-wrapped ask-input pause as a successful turn", async () => {
    const askInputsEvent = {
      type: "ask_inputs" as const,
      items: [
        {
          id: "choice-1",
          kind: "choice" as const,
          question: "Continue?",
          options: [{ value: "Yes" }],
          allow_other: false,
          other_label: "Other",
        },
      ],
    };
    runToolCalls.mockResolvedValueOnce({
      toolResults: [],
      docsRead: [],
      docsFound: [],
      docsCreated: [],
      docsReplicated: [],
      workflowsApplied: [],
      docsEdited: [],
      askInputsEvents: [askInputsEvent],
      courtlistenerEvents: [],
      caseCitationEvents: [],
      mcpEvents: [],
    } as never);
    streamChatWithTools.mockImplementationOnce(
      async (params: { runTools?: RunToolsFn }) => {
        try {
          await params.runTools?.([
            { id: "call-a", name: "ask_inputs", input: {} },
          ]);
        } catch (error) {
          // AI SDK reports a rejected tool execution as a fresh stream error.
          throw new Error(error instanceof Error ? error.message : "wrapped");
        }
        return { fullText: "" };
      },
    );

    const result = await runLLMStream(baseParams());

    expect(result.events).toEqual([
      askInputsEvent,
      { type: "response_details", model: "gemini-3.8-flash", reasoning: "high" },
    ]);
    expect(result.events).not.toContainEqual(
      expect.objectContaining({ type: "error" }),
    );
  });

  it("advertises the writers by default", async () => {
    await runLLMStream(baseParams());
    const names = advertisedToolNames();
    for (const writer of WRITERS) expect(names).toContain(writer);
  });

  it("withholds every writer when document mutation is not allowed", async () => {
    await runLLMStream({ ...baseParams(), allowDocumentMutation: false });
    const names = advertisedToolNames();
    for (const writer of WRITERS) expect(names).not.toContain(writer);
  });

  it("keeps the whole reading surface for a read-only caller", async () => {
    await runLLMStream({ ...baseParams(), allowDocumentMutation: false });
    const names = advertisedToolNames();
    // Losing the writers must not cost a collaborator the conversation:
    // they can still read the project, search it, and be asked questions.
    for (const reader of [
      "read_document",
      "find_in_document",
      "ask_inputs",
      "list_documents",
      "fetch_documents",
      "list_workflows",
    ]) {
      expect(names).toContain(reader);
    }
  });

  it("refuses a writing call the model asks for anyway, and never dispatches it", async () => {
    let toolResults: { tool_use_id: string; content: string }[] | undefined;
    streamChatWithTools.mockImplementation(
      async (params: { runTools?: RunToolsFn }) => {
        toolResults = await params.runTools?.([
          { id: "call-a", name: "edit_document", input: { doc_id: "doc-0" } },
          { id: "call-b", name: "read_document", input: { doc_id: "doc-0" } },
        ]);
        return { fullText: "" };
      },
    );

    await runLLMStream({ ...baseParams(), allowDocumentMutation: false });

    // Hiding the schema is not enough — a model can name a tool from memory,
    // so the call is dropped before it reaches the dispatcher.
    const dispatched = runToolCalls.mock.calls[0]![0].map(
      (call) => call.function.name,
    );
    expect(dispatched).toEqual(["read_document"]);
    expect(toolResults?.[0]).toEqual({
      tool_use_id: "call-a",
      content: JSON.stringify({
        error: "Tool 'edit_document' is not available.",
      }),
    });
  });

  it("dispatches a writing call normally when mutation is allowed", async () => {
    streamChatWithTools.mockImplementation(
      async (params: { runTools?: RunToolsFn }) => {
        await params.runTools?.([
          { id: "call-a", name: "edit_document", input: { doc_id: "doc-0" } },
        ]);
        return { fullText: "" };
      },
    );

    await runLLMStream(baseParams());

    const dispatched = runToolCalls.mock.calls[0]![0].map(
      (call) => call.function.name,
    );
    expect(dispatched).toEqual(["edit_document"]);
  });
});

// The assistant's project tools change the workspace itself, so only the
// surfaces that are the assistant offer them. Both halves again: the schemas
// and prompt a model is shown, and a call it makes anyway.
describe("runLLMStream workspace tool gating", () => {
  const WORKSPACE = [
    "list_projects",
    "get_project",
    "create_project",
    "update_project",
    "delete_project",
  ];

  it("offers no workspace tool unless the surface asks for them", async () => {
    await runLLMStream(baseParams());
    const names = advertisedToolNames();
    for (const tool of WORKSPACE) expect(names).not.toContain(tool);
    expect(streamChatWithTools.mock.calls[0]![0].systemPrompt).not.toContain(
      "WORKSPACE:",
    );
  });

  it("offers them, and says how to use them, where the surface does", async () => {
    await runLLMStream({ ...baseParams(), workspaceTools: true });
    const names = advertisedToolNames();
    for (const tool of WORKSPACE) expect(names).toContain(tool);
    expect(streamChatWithTools.mock.calls[0]![0].systemPrompt).toContain(
      "delete_project deletes nothing by itself",
    );
  });

  it("refuses a workspace call from a surface that does not offer them", async () => {
    let toolResults: { tool_use_id: string; content: string }[] | undefined;
    streamChatWithTools.mockImplementation(
      async (params: { runTools?: RunToolsFn }) => {
        toolResults = await params.runTools?.([
          { id: "call-a", name: "delete_project", input: { project_id: "p1" } },
          { id: "call-b", name: "read_document", input: { doc_id: "doc-0" } },
        ]);
        return { fullText: "" };
      },
    );

    await runLLMStream(baseParams());

    const dispatched = runToolCalls.mock.calls[0]![0].map(
      (call) => call.function.name,
    );
    expect(dispatched).toEqual(["read_document"]);
    expect(toolResults?.[0]).toEqual({
      tool_use_id: "call-a",
      content: JSON.stringify({
        error: "Tool 'delete_project' is not available.",
      }),
    });
  });

  it("dispatches a workspace call where the surface offers them", async () => {
    streamChatWithTools.mockImplementation(
      async (params: { runTools?: RunToolsFn }) => {
        await params.runTools?.([
          { id: "call-a", name: "create_project", input: { name: "Lease" } },
        ]);
        return { fullText: "" };
      },
    );

    await runLLMStream({ ...baseParams(), workspaceTools: true });

    const dispatched = runToolCalls.mock.calls[0]![0].map(
      (call) => call.function.name,
    );
    expect(dispatched).toEqual(["create_project"]);
  });

  it("keeps what a workspace tool did in the turn's saved events", async () => {
    const created = {
      type: "workspace_action" as const,
      resource: "project" as const,
      action: "create" as const,
      status: "ok" as const,
      resource_id: "p9",
      name: "Lease review",
    };
    runToolCalls.mockResolvedValueOnce({
      toolResults: [], docsRead: [], docsFound: [], docsCreated: [], docsReplicated: [],
      workflowsApplied: [], docsEdited: [], askInputsEvents: [], courtlistenerEvents: [],
      caseCitationEvents: [], mcpEvents: [], workspaceEvents: [created],
    } as never);
    streamChatWithTools.mockImplementationOnce(async (params) => {
      await params.runTools?.([
        { id: "call-a", name: "create_project", input: { name: "Lease review" } },
      ]);
      return { fullText: "Created Lease review." };
    });

    const result = await runLLMStream({ ...baseParams(), workspaceTools: true });

    expect(result.events).toContainEqual(created);
  });
});

it.each([
  { match_count: 2, next_offset: null },
  { error_code: "internal_error", error: "Document search could not be completed. Try again." },
  { error_code: "schema_out_of_date", error: "Document search is unavailable because the server's database needs an update. Please contact your administrator." },
])("retains scoped search events and sanitizes raw errors in the saved assistant response: %j", async (details) => {
  const search = { type: "doc_search" as const, search_id: "search", scope: "library", query: "assignment", offset: 0, ...details };
  runToolCalls.mockResolvedValueOnce({
    toolResults: [], docsRead: [], docsFound: [], docsCreated: [], docsReplicated: [],
    workflowsApplied: [], docsEdited: [], askInputsEvents: [], courtlistenerEvents: [],
    caseCitationEvents: [], mcpEvents: [],
    documentSearchEvents: [details.error ? { ...search, error: "private database details" } : search],
  } as never);
  streamChatWithTools.mockImplementationOnce(async (params) => {
    await params.runTools?.([{ id: "search", name: "find_documents", input: { scope: "library", query: "assignment" } }]);
    return { fullText: "Found two agreements." };
  });
  const result = await runLLMStream(baseParams());
  expect(result.events).toContainEqual(search);
});

it("maps raw search errors to the safe search message on the wire", () => {
  const chunk = sanitizeAssistantSseChunk(`data: ${JSON.stringify({ type: "doc_search", error: "private database details" })}\n\n`);
  expect(chunk).toContain("Document search could not be completed. Try again.");
  expect(chunk).not.toContain("private database details");
});

it.each([
  ["schema_out_of_date", "database needs an update"],
  ["invalid_search", "needs a valid scope"],
  ["search_timeout", "took too long"],
  ["search_unavailable", "temporarily unavailable"],
  ["unknown-private-code", "could not be completed"],
  ["__proto__", "could not be completed"],
])("rebuilds a safe search error from code %s on the wire", (error_code, message) => {
  const chunk = sanitizeAssistantSseChunk(`data: ${JSON.stringify({ type: "doc_search", error_code, error: "private database details" })}\n\n`);
  const event = JSON.parse(chunk.slice(6));
  expect(event.error).toContain(message);
  expect(event.error_code).toBe(["unknown-private-code", "__proto__"].includes(error_code) ? "internal_error" : error_code);
  expect(chunk).not.toContain("private");
});

it("assembles the person's connectors for the organization a conversation is in", async () => {
  vi.mocked(buildUserMcpTools).mockResolvedValueOnce([
    { type: "function", function: { name: "mcp_firm_search", description: "", parameters: { type: "object", properties: {} } } },
  ]);
  const fake = scriptedDb([{ table: "organizations", data: { kind: "team" } }]);
  await runLLMStream({ ...baseParams(), db: fake.db, orgId: "firm" });
  const owner = { userId: baseParams().userId, orgId: "firm" };
  expect(buildUserMcpTools).toHaveBeenCalledWith(owner, fake.db);
  expect(buildGoogleDriveTools).toHaveBeenCalledWith(owner, fake.db);
  expect(buildGoogleWorkspaceTools).toHaveBeenCalledWith(owner, fake.db);
  expect(advertisedToolNames()).toContain("mcp_firm_search");
  fake.done();
});
