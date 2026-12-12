import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import request from "supertest";
import { isReported } from "../../lib/observability/sentry";
import { streamAiSdk } from "../../lib/llm/aiSdk";
import {
    callStep,
    config,
    makeModel,
    textStep,
    tick,
} from "../../lib/llm/__tests__/mockLanguageModel";
import type { AssistantEvent, ConnectorApprovalItem } from "@mike/contracts";

// #383's model-selection describes grew this file past the chat limiter's
// 30-requests-per-window budget, so the last describe began answering 429
// before any permission check ran. Hoisted so it precedes app.ts's limiter
// construction; scoped to tests — production reads its own env.
vi.hoisted(() => {
    process.env.RATE_LIMIT_CHAT_MAX = "1000";
});

// Hoisted mock fn so the vi.mock factory below (which is itself hoisted above
// the imports) can reference it. Lets each test drive the stream outcome.
const {
  runLLMStream,
  beginMemoryConversationTurn,
  releaseMemoryConversationTurn,
  scheduleMemoryConsolidation,
  dbInserts,
  dbUpdates,
  dbRpcCalls,
  dbControl,
} = vi.hoisted(() => ({
  runLLMStream: vi.fn(),
  beginMemoryConversationTurn: vi.fn().mockResolvedValue({
    activityId: "activity-1",
  }),
  releaseMemoryConversationTurn: vi.fn().mockResolvedValue(undefined),
  scheduleMemoryConsolidation: vi.fn().mockResolvedValue({
    job_id: "job-1",
    generation: 1,
  }),
    dbInserts: [] as { table: string; value: unknown }[],
    dbUpdates: [] as {
        table: string;
    value: unknown;
    filters: { column: string; value: unknown }[];
  }[],
  dbRpcCalls: [] as { name: string; args: unknown }[],
  dbControl: {
    failUserMessageInsert: false,
    failAssistantReservation: false,
        terminalUpdateFailures: 0,
        terminalUpdateAttempts: 0,
        terminalUpdateGate: null as Promise<void> | null,
        // Holds append_chat_assistant_events open until a test releases it.
        appendEventsGate: null as Promise<void> | null,
        wordChatMissing: false,
        // Makes the chat_access_grants probe behind hasDirectContentGrants
        // fail, which is how a transient DB error reaches the route.
        failContentGrantLookup: false,
        // When set, selects on chat_messages resolve against these rows with
        // the eq/not/order/limit chain genuinely applied (a mini query
        // engine), so tests can prove which assistant row a query picks.
        assistantMessageRows: null as Record<string, unknown>[] | null,
    },
}));

const { streamWithProvider, unexpectedFetch } = vi.hoisted(() => ({
    streamWithProvider: vi.fn(),
    unexpectedFetch: vi.fn(() => {
        throw new Error("Unexpected network request in chat route tests");
    }),
}));

vi.mock("../../modules/chat/chat.title", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../modules/chat/chat.title.js")>()),
    generateAssistantChatTitle: vi.fn(async () => "Generated Title"),
}));

vi.mock("../../lib/llm/providers", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../lib/llm/providers")>()),
    streamWithProvider: (...args: unknown[]) => streamWithProvider(...args),
}));

vi.mock("../../lib/mcpConnectors", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../lib/mcpConnectors")>()),
    buildUserMcpTools: vi.fn(async () => []),
}));

const { executeApprovedGoogleWorkspaceCall } = vi.hoisted(() => ({
    executeApprovedGoogleWorkspaceCall: vi.fn(),
}));

const { executeApprovedGoogleDriveCall } = vi.hoisted(() => ({
    executeApprovedGoogleDriveCall: vi.fn(),
}));
vi.mock("../../lib/integrations/googleDrive", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../lib/integrations/googleDrive")>()),
    executeApprovedGoogleDriveCall,
}));

vi.mock("../../lib/integrations/googleWorkspace", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../lib/integrations/googleWorkspace")>()),
    executeApprovedGoogleWorkspaceCall,
}));

beforeEach(() => {
    resetAssistantTurnRunsForTests();
    unexpectedFetch.mockClear();
    streamWithProvider.mockReset();
    vi.stubGlobal("fetch", unexpectedFetch);
});

afterEach(() => {
    vi.unstubAllGlobals();
    expect(unexpectedFetch).not.toHaveBeenCalled();
});

// A permissive, chainable Supabase stub. Every query-builder method returns the
// same object (so arbitrary chains work), the object is awaitable (thenable),
// and the terminal single()/maybeSingle() resolve to a chat row. The chat
// routes only read `.id`/`.title` and check `.error`, so this is enough to let
// a request flow through chat creation and message inserts without real IO.
function makeQuery(table: string) {
    let result: { data: unknown; error: { message: string } | null } = {
        data: {
            id: "chat-1",
            title: null,
            user_id: "u1",
            project_id: null,
        },
        error: null,
    };
    const q: Record<string, unknown> = {};
    let activeUpdate:
        | {
              table: string;
              value: unknown;
              filters: { column: string; value: unknown }[];
          }
        | undefined;
    const chain = [
        "delete",
        "upsert",
        "neq",
        "in",
        "is",
        "or",
        "lt",
        "gt",
        "gte",
        "lte",
        "filter",
        "range",
        "contains",
    ];
    for (const m of chain) q[m] = vi.fn(() => q);
    // Select-chain state, applied against dbControl.assistantMessageRows when
    // the query resolves (see q.then below).
    let didSelect = false;
    const selectState = {
        filters: [] as { column: string; op: string; value: unknown }[],
        order: null as { column: string; ascending: boolean } | null,
        limit: null as number | null,
    };
    q.select = vi.fn(() => {
        didSelect = true;
        return q;
    });
    q.not = vi.fn((column: string, operator: string, value: unknown) => {
        selectState.filters.push({ column, op: `not-${operator}`, value });
        return q;
    });
    q.order = vi.fn((column: string, opts?: { ascending?: boolean }) => {
        selectState.order = { column, ascending: opts?.ascending !== false };
        return q;
    });
    q.limit = vi.fn((count: number) => {
        selectState.limit = count;
        return q;
    });
    q.insert = vi.fn((value: unknown) => {
        dbInserts.push({ table, value });
    if (
      dbControl.failUserMessageInsert &&
      table === "chat_messages" &&
      (value as { role?: unknown }).role === "user"
    ) {
      result = {
        data: null,
        error: { message: "user message insert failed" },
      };
    }
        if (
            dbControl.failAssistantReservation &&
            table === "chat_messages" &&
            (value as { role?: unknown }).role === "assistant"
        ) {
            result = {
                data: null,
                error: { message: "assistant reservation failed" },
            };
        } else if (
            table === "chat_messages" &&
            dbControl.assistantMessageRows
        ) {
            dbControl.assistantMessageRows.push({
                ...(value as Record<string, unknown>),
                created_at: String(
                    dbControl.assistantMessageRows.length,
                ).padStart(4, "0"),
            });
        }
        return q;
    });
    q.update = vi.fn((value: unknown) => {
        activeUpdate = { table, value, filters: [] };
        dbUpdates.push(activeUpdate);
        return q;
    });
    q.eq = vi.fn((column: string, value: unknown) => {
        if (activeUpdate) activeUpdate.filters.push({ column, value });
        else selectState.filters.push({ column, op: "eq", value });
    return q;
  });
  q.single = vi.fn(() => Promise.resolve(result));
  q.maybeSingle = vi.fn(() => {
    if (
      didSelect &&
      table === "chat_messages" &&
      dbControl.assistantMessageRows
    ) {
      let rows = [...dbControl.assistantMessageRows];
      for (const filter of selectState.filters) {
        if (filter.op === "eq") {
          rows = rows.filter((row) => row[filter.column] === filter.value);
        }
      }
      return Promise.resolve({ data: rows[0] ?? null, error: null });
    }
    return Promise.resolve(
      table === "word_chats" && dbControl.wordChatMissing
        ? { data: null, error: null }
        : result,
    );
  });
  q.then = (
    resolve: (v: unknown) => unknown,
    reject?: (e: unknown) => unknown,
    ) => {
        const resolveQuery = async () => {
            if (
                dbControl.failContentGrantLookup &&
                table === "chat_access_grants"
            ) {
                return {
                    data: null,
                    error: { message: "grants relation unavailable" },
                };
            }
            if (activeUpdate?.table === "chat_messages") {
                dbControl.terminalUpdateAttempts += 1;
                if (dbControl.terminalUpdateGate) {
                    await dbControl.terminalUpdateGate;
                }
                if (
          dbControl.terminalUpdateAttempts <= dbControl.terminalUpdateFailures
                ) {
                    return {
                        data: null,
                        error: {
                            message: `terminal update failed (attempt ${dbControl.terminalUpdateAttempts})`,
                        },
                    };
                }
            }
            if (
                activeUpdate?.table === "chat_messages" &&
                dbControl.assistantMessageRows
            ) {
                for (const row of dbControl.assistantMessageRows) {
                    if (
                        activeUpdate.filters.every(
                            (f) => row[f.column] === f.value,
                        )
                    ) {
                        Object.assign(row, activeUpdate.value);
                    }
                }
            }
            if (
                !activeUpdate &&
                didSelect &&
                table === "chat_messages" &&
                dbControl.assistantMessageRows
            ) {
                let rows = [...dbControl.assistantMessageRows];
                for (const f of selectState.filters) {
                    if (f.op === "eq") {
                        rows = rows.filter((row) => row[f.column] === f.value);
                    } else if (f.op === "not-is" && f.value === null) {
                        rows = rows.filter((row) => row[f.column] !== null);
                    }
                }
                if (selectState.order) {
                    const { column, ascending } = selectState.order;
                    rows = [...rows].sort(
                        (a, b) =>
                            String(a[column]).localeCompare(String(b[column])) *
                            (ascending ? 1 : -1),
                    );
                }
                if (selectState.limit != null) {
                    rows = rows.slice(0, selectState.limit);
                }
                return { data: rows, error: null };
            }
            return result;
        };
        return resolveQuery().then(resolve, reject);
    };
    return q;
}

function mockSupabase() {
  return {
    from: vi.fn((table: string) => makeQuery(table)),
    rpc: vi.fn(async (name: string, args: unknown) => {
      dbRpcCalls.push({ name, args });
      if (name === "append_chat_assistant_events" && dbControl.appendEventsGate) {
        await dbControl.appendEventsGate;
      }
      // Model the append-only persistence seam for the wired pause/resume
      // tests. The RPC implementation itself is not exercised here.
      const params = args as Record<string, unknown>;
      const row = dbControl.assistantMessageRows?.find(
        (item) => item.id === params.p_message_id &&
          item.chat_id === params.p_chat_id &&
          item.author_user_id === params.p_author_user_id,
      );
      if (row && Array.isArray(row.content)) {
        if (name === "append_chat_ask_inputs_response") {
          row.content = [...row.content, params.p_response];
        } else if (name === "append_chat_assistant_events") {
          row.content = [...row.content, ...(params.p_events as unknown[])];
        }
      }
      return Promise.resolve({
        data: name.startsWith("append_chat_") ? "appended" : null,
        error: null,
      });
    }),
    auth: {
      getUser: () =>
        Promise.resolve({ data: { user: { id: "u1" } }, error: null }),
        },
    };
}

vi.mock("../../lib/supabase", () => ({
    createServerSupabase: vi.fn(() => mockSupabase()),
}));

vi.mock("../../lib/memory/schedule", () => ({
  beginMemoryConversationTurn: (...args: unknown[]) =>
    beginMemoryConversationTurn(...args),
  releaseMemoryConversationTurn: (...args: unknown[]) =>
    releaseMemoryConversationTurn(...args),
  scheduleMemoryConsolidation: (...args: unknown[]) =>
    scheduleMemoryConsolidation(...args),
}));

// Authenticate every request as user "u1" without exercising the real Supabase
// JWT path. requireMfaIfEnrolled must be exported too — userRouter (mounted by
// the app) imports it at module load.
vi.mock("../../middleware/auth", () => ({
    requireAuth: (
        _req: unknown,
        res: { locals: Record<string, unknown> },
        next: () => void,
    ) => {
        res.locals.userId = "u1";
        res.locals.userEmail = "u1@test.local";
        next();
    },
    requireMfaIfEnrolled: (_req: unknown, _res: unknown, next: () => void) =>
        next(),
}));

// Keep the real error helpers (the failure-path test relies on genuine
// isAbortError + AssistantStreamError behavior) but stub the functions that
// would otherwise hit the DB or the LLM.
vi.mock("../../modules/chat/engine/index", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../../modules/chat/engine/index")>();
    return {
        ...actual,
        buildDocContext: vi.fn(async () => ({
            docIndex: {},
            docStore: new Map(),
        })),
        enrichWithPriorEvents: vi.fn(async (messages: unknown) => messages),
        buildSkillStore: vi.fn(async () => new Map()),
        buildMessages: vi.fn(() => []),
        runLLMStream: (...args: unknown[]) => runLLMStream(...args),
    };
});

vi.mock("../../modules/user/user.settings", () => ({
    getUserModelSettings: vi.fn(async () => ({
        legal_research_us: false,
        web_search: DEFAULT_WEB_SEARCH_SETTINGS,
        title_model: "test-model",
        tabular_model: "test-model",
        last_selected_chat_model: null,
        last_selected_reasoning_level: null,
        api_keys: { gemini: "test-key" },
        personalisation: {
            displayName: "Ada",
            organisation: "Acme LLP",
            jurisdiction: "Singapore",
            practiceSetting: "private_practice",
            professionalTitle: "Partner",
            practiceAreas: ["Litigation"],
        },
    })),
    persistLastSelectedChatModel: vi.fn(async () => null),
    persistLastSelectedReasoningLevel: vi.fn(async () => null),
}));

// Chat title generation calls completeText; stub it so the success-path tests
// don't reach a real LLM. Everything else in lib/llm stays real.
vi.mock("../../lib/llm", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../../lib/llm")>();
    return {
        ...actual,
        completeText: vi.fn(async () => "Generated Title"),
    };
});

import { app } from "../../app";
import { resetAssistantTurnRunsForTests } from "../../lib/assistantTurnRuns";
import { chatTurnAuditEvents, type ChatTurnAuditBase } from "../../lib/audit";
import { createServerSupabase } from "../../lib/supabase";
import { DEFAULT_WEB_SEARCH_SETTINGS } from "../../lib/webSearch";

const VALID_BODY = {
    messages: [{ role: "user", content: "hello" }],
    model: "gemini-3.8-flash",
};

function findAssistantReservation() {
    return dbInserts.find(
        ({ table, value }) =>
            table === "chat_messages" &&
            (value as { role?: unknown }).role === "assistant",
    );
}

function findAssistantUpdate() {
    return dbUpdates.find(({ table }) => table === "chat_messages");
}

describe("POST /chat — streaming endpoint", () => {
    beforeEach(() => {
    vi.clearAllMocks();
    runLLMStream.mockReset();
    dbInserts.length = 0;
    dbUpdates.length = 0;
    dbRpcCalls.length = 0;
    dbControl.failUserMessageInsert = false;
    dbControl.failAssistantReservation = false;
    dbControl.terminalUpdateFailures = 0;
        dbControl.terminalUpdateAttempts = 0;
        dbControl.terminalUpdateGate = null;
        dbControl.wordChatMissing = false;
        dbControl.failContentGrantLookup = false;
        dbControl.assistantMessageRows = null;
        runLLMStream.mockResolvedValue({
            fullText: "hi there",
            events: [],
            citations: [],
        });
    });

    it("streams SSE with a chat_id event on the happy path", async () => {
        const chatLib = await import("../../modules/chat/engine/index.js");
        let reservationExistedBeforeStreaming = false;
        runLLMStream.mockImplementation(async () => {
            reservationExistedBeforeStreaming = !!findAssistantReservation();
            return {
                fullText: "hi there",
                events: [{ type: "content", text: "hi there" }],
                citations: [],
            };
        });

        const res = await request(app)
            .post("/chat")
            .set("Authorization", "Bearer test")
            .send(VALID_BODY);

        expect(res.status).toBe(200);
        expect(res.headers["content-type"]).toContain("text/event-stream");
        expect(res.text).toContain('"type":"chat_id"');
        expect(res.text).toContain('"type":"chat_title"');
        expect(runLLMStream).toHaveBeenCalledTimes(1);
        expect(runLLMStream).toHaveBeenCalledWith(
            expect.objectContaining({
                emitDone: false,
                memorySharedAudience: false,
            }),
        );
        const systemPromptExtra = vi.mocked(chatLib.buildMessages).mock
            .calls[0]?.[2] as string;
        expect(systemPromptExtra).toContain("USER PERSONALISATION");
        expect(systemPromptExtra).toContain('"title": "Partner"');
        expect(systemPromptExtra).toContain(
            '"professional_setting": "Private practice"',
        );

        const metadata = JSON.parse(
            res.text
                .split("\n")
                .find((line) => line.includes('"type":"chat_id"'))!
                .replace(/^data:\s*/, ""),
        ) as { chatId: string; assistantMessageId: string };
    const userInsert = dbInserts.find(
      ({ table, value }) =>
        table === "chat_messages" &&
        (value as { role?: unknown }).role === "user",
    );
    const inputMessageId = (userInsert?.value as { id?: string } | undefined)
      ?.id;
    const assistantInsert = findAssistantReservation();
    const assistantUpdate = findAssistantUpdate();
    expect(reservationExistedBeforeStreaming).toBe(true);
        expect(metadata.assistantMessageId).toMatch(
            /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
        );
    expect(inputMessageId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
        expect(assistantInsert?.value).toMatchObject({
            id: metadata.assistantMessageId,
            chat_id: metadata.chatId,
            role: "assistant",
            content: null,
            citations: null,
      author_user_id: "u1",
      memory_input_message_id: inputMessageId,
        });
        expect(assistantUpdate?.value).toMatchObject({
            content: [{ type: "content", text: "hi there" }],
            citations: null,
        });
        expect(assistantUpdate?.filters).toEqual(
            expect.arrayContaining([
                { column: "id", value: metadata.assistantMessageId },
                { column: "chat_id", value: metadata.chatId },
            ]),
        );
    expect(beginMemoryConversationTurn).toHaveBeenCalledWith({
      db: expect.anything(),
      surface: "chat",
      conversationId: metadata.chatId,
      actorUserId: "u1",
    });
    expect(
      beginMemoryConversationTurn.mock.invocationCallOrder[0],
    ).toBeLessThan(
      vi.mocked(chatLib.buildDocContext).mock.invocationCallOrder[0],
    );
    expect(
      beginMemoryConversationTurn.mock.invocationCallOrder[0],
    ).toBeLessThan(runLLMStream.mock.invocationCallOrder[0]);
    expect(scheduleMemoryConsolidation).toHaveBeenCalledWith({
      db: expect.anything(),
      surface: "chat",
      conversationId: metadata.chatId,
      actorUserId: "u1",
      projectId: null,
      turnId: metadata.assistantMessageId,
      turn: { activityId: "activity-1" },
    });
    expect(scheduleMemoryConsolidation).toHaveBeenCalledTimes(1);
    expect(releaseMemoryConversationTurn).not.toHaveBeenCalled();
  });

  it("moves the earlier-turn record for Claude Sonnet 5.5 only", async () => {
    const chatLib = await import("../../modules/chat/engine/index.js");
    const userSettings = await import("../../modules/user/user.settings.js");
    runLLMStream.mockResolvedValue({
      fullText: "hi",
      events: [{ type: "content", text: "hi" }],
      citations: [],
    });
    for (const [model, expected] of [
      ["claude-sonnet-5-5", true],
      ["gemini-3.8-flash", false],
      ["gpt-6.1-sol", false],
      ["claude-opus-5-5", false],
    ] as const) {
      vi.mocked(userSettings.getUserModelSettings).mockResolvedValueOnce({
        legal_research_us: false,
        web_search: DEFAULT_WEB_SEARCH_SETTINGS,
        title_model: null,
        memory_curator_model: null,
        subagent_model: null,
        subagent_reasoning: null,
        last_selected_reasoning_level: null,
        tabular_model: null,
        last_selected_chat_model: null,
        api_keys: { claude: "test-key", gemini: "test-key", openai: "test-key" },
      });
      const res = await request(app)
        .post("/chat")
        .set("Authorization", "Bearer test")
        .send({ ...VALID_BODY, model });
      expect(res.status, model).toBe(200);
      // The same answer goes to both: the record's place and its explanation
      // in the system prompt must not disagree.
      expect(vi.mocked(chatLib.enrichWithPriorEvents).mock.calls.at(-1)![7], model).toBe(expected);
      expect(vi.mocked(chatLib.buildMessages).mock.calls.at(-1)![8], model).toBe(expected);
    }
  });

  it("gives the model the browser's time zone and today's date", async () => {
    const chatLib = await import("../../modules/chat/engine/index.js");
    runLLMStream.mockResolvedValue({
      fullText: "hi",
      events: [{ type: "content", text: "hi" }],
      citations: [],
    });
    const res = await request(app)
      .post("/chat")
      .set("Authorization", "Bearer test")
      .send({ ...VALID_BODY, time_zone: "Europe/London" });
    expect(res.status).toBe(200);
    const call = vi.mocked(chatLib.buildMessages).mock.calls.at(-1)!;
    const time = call[7] as { timeZone: string; now: Date; userSentAt: unknown[] };
    expect(time.timeZone).toBe("Europe/London");
    expect(time.now).toBeInstanceOf(Date);
    expect(time.userSentAt).toHaveLength(1);
    // buildMessages is stubbed in this file; run the real one on the
    // arguments the route passed.
    const actual = await vi.importActual<
      typeof import("../../modules/chat/engine/contextBuilders")
    >("../../modules/chat/engine/contextBuilders");
    const [system, user] = actual.buildMessages(
      ...(call as Parameters<typeof actual.buildMessages>),
    ) as { content: string }[];
    expect(system.content).toContain("MESSAGE TIMES:");
    expect(user.content).toMatch(/^\[Sent: .+ \(Europe\/London\)\]\nhello$/);

    const invalid = await request(app)
      .post("/chat")
      .set("Authorization", "Bearer test")
      .send({ ...VALID_BODY, time_zone: "Not/AZone" });
    expect(invalid.status).toBe(200);
    expect(
      (vi.mocked(chatLib.buildMessages).mock.calls.at(-1)![7] as { timeZone: string })
        .timeZone,
    ).toBe("UTC");
  });

  it("stops before streaming or scheduling when the user message is not durable", async () => {
    dbControl.failUserMessageInsert = true;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await request(app)
      .post("/chat")
      .set("Authorization", "Bearer test")
      .send(VALID_BODY);

    expect(res.status).toBe(500);
    expect(runLLMStream).not.toHaveBeenCalled();
    expect(beginMemoryConversationTurn).not.toHaveBeenCalled();
    expect(scheduleMemoryConsolidation).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("answers a sanitized 500 when the shared-audience probe fails", async () => {
    // hasDirectContentGrants throws on a database error and the memory
    // eligibility block awaited it outside any try/catch. On Express 5 (this
    // repo) the rejection reaches handleUnhandledError, so the request is
    // answered either way; the route-level catch keeps the failure
    // attributable to this call site. Either way the contract below must
    // hold: a sanitized 500, no stream started, no internals leaked.
    dbControl.failContentGrantLookup = true;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await request(app)
      .post("/chat")
      .set("Authorization", "Bearer test")
      .send({ ...VALID_BODY, chat_id: "chat-1" });

    expect(res.status).toBe(500);
    expect(res.body.detail).toBe("Something went wrong. Please try again.");
    // The internal message never reaches the client.
    expect(JSON.stringify(res.body)).not.toContain("grants relation");
    expect(runLLMStream).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("still answers, without curating the turn, when memory activity cannot be fenced", async () => {
    // The lease is optional bookkeeping. beginMemoryConversationTurn fails
    // open (returns null) and the route must stream as normal; the only
    // consequence is that this turn is not scheduled as a learning
    // checkpoint and there is no lease to release afterwards.
    beginMemoryConversationTurn.mockResolvedValueOnce(null);

    const res = await request(app)
      .post("/chat")
      .set("Authorization", "Bearer test")
      .send(VALID_BODY);

    expect(res.status).toBe(200);
    expect(runLLMStream).toHaveBeenCalledTimes(1);
    expect(scheduleMemoryConsolidation).toHaveBeenCalledWith(
      expect.objectContaining({ turn: null }),
    );
    expect(releaseMemoryConversationTurn).not.toHaveBeenCalled();
  });

    it("rejects a chat without an explicit model before streaming", async () => {
        const res = await request(app)
            .post("/chat")
            .set("Authorization", "Bearer test")
            .send({ messages: VALID_BODY.messages });

        expect(res.status).toBe(400);
        expect(res.body).toEqual({
            code: "model_required",
            detail: "Select a model before sending a message.",
        });
        expect(runLLMStream).not.toHaveBeenCalled();
    });

    it.each([
        ["/chat", {}],
        [
            "/word-chat",
            { document_id: "6f783e59-35c4-4ddc-896a-94aa4d05a767" },
        ],
        ["/projects/6f783e59-35c4-4ddc-896a-94aa4d05a767/chat", {}],
    ])(
        "refuses a pre-rename `workflow` selection on %s instead of dropping it",
        async (path, extra) => {
            const res = await request(app)
                .post(path)
                .set("Authorization", "Bearer test")
                .send({
                    ...VALID_BODY,
                    ...extra,
                    messages: [
                        {
                            role: "user",
                            content: "hello",
                            workflow: { id: "skill-1", title: "Review NDA" },
                        },
                    ],
                });

            expect(res.status).toBe(400);
            expect(res.body).toEqual({
                code: "client_out_of_date",
                detail: expect.stringContaining("Reload"),
            });
            expect(runLLMStream).not.toHaveBeenCalled();
            expect(dbInserts).toEqual([]);
        },
    );

    it("uses the profile last-selected model when a new chat omits model", async () => {
        const userSettings = await import("../../modules/user/user.settings.js");
        vi.mocked(userSettings.getUserModelSettings).mockResolvedValueOnce({
            legal_research_us: false,
            web_search: DEFAULT_WEB_SEARCH_SETTINGS,
            title_model: null,
            memory_curator_model: null,
            subagent_model: null,
            subagent_reasoning: null,
            last_selected_reasoning_level: null,
            tabular_model: null,
            last_selected_chat_model: "gpt-6-luna",
            api_keys: { openai: "test-key" },
        });

        const res = await request(app)
            .post("/chat")
            .set("Authorization", "Bearer test")
            .send({ messages: VALID_BODY.messages });

        expect(res.status).toBe(200);
        expect(runLLMStream).toHaveBeenCalledWith(
            expect.objectContaining({ model: "gpt-6-luna" }),
        );
        expect(dbInserts).toContainEqual({
            table: "chats",
            value: expect.objectContaining({ model: "gpt-6-luna" }),
        });
    expect(userSettings.persistLastSelectedChatModel).not.toHaveBeenCalled();
    });

    it("surfaces an empty upstream completion as a visible retry error", async () => {
        // Some providers end the stream cleanly but produce no content.
        // Silence reads as a hung composer, so the route emits an explicit,
        // safe-to-display error event before closing the stream.
        runLLMStream.mockResolvedValue({
            fullText: "",
            events: [],
            citations: [],
        });

        const res = await request(app)
            .post("/chat")
            .set("Authorization", "Bearer test")
            .send(VALID_BODY);

        expect(res.status).toBe(200);
        expect(res.text).toContain('"type":"error"');
        expect(res.text).toContain("empty response");
        expect(res.text).toContain('"safe_to_display":true');
        expect(res.text).toContain("[DONE]");
    });

    it("forwards a rejected API key as a fixable error, not a retry prompt", async () => {
        // "Please try again" sends the user to retry something that cannot
        // succeed until they change the key, so the engine's verdict that this
        // failure is safe to show has to survive onto the wire.
        const { AssistantStreamError } = await import(
            "../../modules/chat/engine/index.js"
        );
        const message =
            "Your Anthropic (Claude) API key was rejected. Check the key in Settings \u2192 API Keys and try again.";
        runLLMStream.mockImplementation(async () => {
            throw new AssistantStreamError(message, "", [
                {
                    type: "error",
                    message,
                    safe_to_display: true,
                    code: "invalid_api_key",
                },
            ]);
        });

        const res = await request(app)
            .post("/chat")
            .set("Authorization", "Bearer test")
            .send(VALID_BODY);

        expect(res.status).toBe(200);
        expect(res.text).toContain('"type":"error"');
        expect(res.text).toContain("was rejected");
        expect(res.text).toContain('"safe_to_display":true');
        expect(res.text).toContain('"code":"invalid_api_key"');
        expect(res.text).not.toContain("could not be completed");
        expect(res.text).toContain("[DONE]");
    });

    it("keeps an unexplained failure generic and uncoded", async () => {
        // Only errors the engine marked safe may reach the user; anything else
        // still collapses to the generic message with no actionable code.
        const { AssistantStreamError } = await import(
            "../../modules/chat/engine/index.js"
        );
        runLLMStream.mockImplementation(async () => {
            throw new AssistantStreamError(
                "The response could not be completed. Please try again.",
                "",
                [
                    {
                        type: "error",
                        message:
                            "The response could not be completed. Please try again.",
                    },
                ],
            );
        });

        const res = await request(app)
            .post("/chat")
            .set("Authorization", "Bearer test")
            .send(VALID_BODY);

        expect(res.status).toBe(200);
        expect(res.text).toContain("could not be completed");
        expect(res.text).not.toContain('"code"');
        expect(res.text).not.toContain('"safe_to_display":true');
    });

    it("persists an ask-input pause without reporting an empty response", async () => {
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
    runLLMStream.mockImplementationOnce(
      async (params: { write: (chunk: string) => void }) => {
        params.write(`data: ${JSON.stringify(askInputsEvent)}\n\n`);
        return {
          fullText: "",
          events: [askInputsEvent],
                    citations: [],
                };
            },
        );

        const res = await request(app)
            .post("/chat")
            .set("Authorization", "Bearer test")
            .send(VALID_BODY);

        expect(res.status).toBe(200);
        expect(res.text).toContain('"type":"ask_inputs"');
        expect(res.text).not.toContain("empty response");
        expect(findAssistantUpdate()?.value).toMatchObject({
            content: [askInputsEvent],
        });
        expect(scheduleMemoryConsolidation).not.toHaveBeenCalled();
    });
    it.each<AssistantEvent>([
        {
            type: "doc_created",
            filename: "Draft.docx",
            download_url: "/docx/draft",
        },
        {
            type: "doc_download",
            filename: "Draft.docx",
            download_url: "/docx/draft",
        },
        {
            type: "doc_edited",
            filename: "Draft.docx",
            document_id: "document-1",
            version_id: "version-2",
            version_number: 2,
            download_url: "/docx/draft",
            annotations: [],
        },
        {
            type: "doc_replicated",
            filename: "Template.docx",
            count: 1,
            copies: [
                {
                    new_filename: "Draft.docx",
                    document_id: "document-1",
                    version_id: "version-1",
                },
            ],
        },
        {
            type: "skill_applied",
            skill_id: "skill-1",
            title: "Draft a letter",
        },
        {
            type: "error",
            message: "Document generation failed.",
            safe_to_display: true,
        },
        {
            type: "mcp_tool_call",
            connector_id: "connector-1",
            connector_name: "Search",
            tool_name: "search",
            openai_tool_name: "mcp_search",
            status: "error",
            error: "Search service unavailable.",
        },
    ])(
        "persists a $type-only turn without an empty-response error",
        async (event) => {
            runLLMStream.mockResolvedValue({
                fullText: "",
                events: [event],
                citations: [],
            });

            const res = await request(app)
                .post("/chat")
                .set("Authorization", "Bearer test")
                .send(VALID_BODY);

            expect(res.status).toBe(200);
            expect(res.text).not.toContain("empty response");
            expect(findAssistantUpdate()?.value).toMatchObject({
                content: [event],
            });
            expect(res.text.match(/data: \[DONE\]/g)).toHaveLength(1);
        },
    );

    it.each<AssistantEvent[]>([
        [{ type: "reasoning", text: "Considering the request" }],
        [{ type: "content", text: "   " }],
        [{ type: "doc_read", filename: "Agreement.docx" }],
        [{
            type: "mcp_tool_call",
            connector_id: "connector-1",
            connector_name: "Search",
            tool_name: "search",
            openai_tool_name: "mcp_search",
            status: "ok",
        }],
        [
            {
                type: "doc_find",
                filename: "Agreement.docx",
                query: "notice",
                total_matches: 1,
            },
        ],
    ])(
        "still reports an empty response for intermediate activity %#",
        async (...events) => {
            runLLMStream.mockResolvedValue({
                fullText: " ",
                events,
                citations: [],
            });

            const res = await request(app)
                .post("/chat")
                .set("Authorization", "Bearer test")
                .send(VALID_BODY);

            expect(res.text).toContain("empty response");
            expect(res.text.match(/data: \[DONE\]/g)).toHaveLength(1);
            expect(findAssistantUpdate()).toBeUndefined();
        },
    );

    it.each([false, true])(
        "persists and resumes a real SDK clarification pause (malformed first call: %s)",
        async (malformedFirstCall) => {
            const realChat =
                await vi.importActual<typeof import("../../modules/chat/engine/index.js")>(
                    "../../modules/chat/engine/index.js",
                );
            const mockedChat = await import("../../modules/chat/engine/index.js");
            const question = {
                id: "jurisdiction",
                kind: "text",
                question: "Which jurisdiction?",
            };
            const model = await makeModel([
                ...(malformedFirstCall
                    ? [callStep("bad-1", "ask_inputs", '{"items":')]
                    : []),
                callStep("ask-1", "ask_inputs", { items: [question] }),
                textStep("must not run after a clarification pause"),
            ]);
            streamWithProvider.mockImplementationOnce((params) =>
                streamAiSdk(params, config(model)),
            );
            runLLMStream.mockImplementationOnce(realChat.runLLMStream);
            vi.mocked(mockedChat.buildMessages).mockImplementationOnce(
                realChat.buildMessages,
            );
            vi.mocked(mockedChat.enrichWithPriorEvents).mockImplementationOnce(
                realChat.enrichWithPriorEvents,
            );
            dbControl.assistantMessageRows = [];
            await seedResolvableModel();

            const first = await request(app)
                .post("/chat")
                .set("Authorization", "Bearer test")
                .send({ ...VALID_BODY, model: "gpt-6.1-sol" });

            expect(first.text).toContain('"type":"ask_inputs"');
            expect(first.text).not.toContain('"type":"error"');
            expect(first.text.match(/data: \[DONE\]/g)).toHaveLength(1);
            expect(findAssistantUpdate()?.value).toMatchObject({
                content: expect.arrayContaining([
                    expect.objectContaining({ type: "ask_inputs", items: [question] }),
                ]),
            });
            await tick();
            expect(model.doStreamCalls).toHaveLength(
                malformedFirstCall ? 2 : 1,
            );
            if (malformedFirstCall) {
                expect(
                    JSON.stringify(model.doStreamCalls[1]?.prompt),
                ).toContain("bad-1");
                expect(
                    JSON.stringify(model.doStreamCalls[1]?.prompt),
                ).toContain("error");
            }

            const loaded = await request(app)
                .get("/chat/chat-1")
                .set("Authorization", "Bearer test");
            expect(loaded.status).toBe(200);
            expect(loaded.body.messages).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({
                        role: "assistant",
                        content: expect.arrayContaining([
                            expect.objectContaining({ type: "ask_inputs", items: [question] }),
                        ]),
                    }),
                ]),
            );

            const pausedMessage = loaded.body.messages.find(
                (message: { role: string }) => message.role === "assistant",
            );
            const askEvent = pausedMessage.content.find(
                (event: { type: string }) => event.type === "ask_inputs",
            );
            expect(askEvent.event_id).toEqual(expect.any(String));
            const resumed = await makeModel([textStep("I will use New York law.")]);
            streamWithProvider.mockImplementationOnce((params) =>
                streamAiSdk(params, config(resumed)),
            );
            runLLMStream.mockImplementationOnce(realChat.runLLMStream);
            vi.mocked(mockedChat.buildMessages).mockImplementationOnce(
                realChat.buildMessages,
            );
            vi.mocked(mockedChat.enrichWithPriorEvents).mockImplementationOnce(
                realChat.enrichWithPriorEvents,
            );
            await seedResolvableModel();
            const second = await request(app)
                .post("/chat")
                .set("Authorization", "Bearer test")
                .send({
                    model: "gpt-6.1-sol",
                    chat_id: "chat-1",
                    messages: [
                        { role: "user", content: "Draft a letter." },
                        { role: "assistant", content: "" },
                        { role: "user", content: "New York" },
                    ],
                    ask_inputs_response: {
                        assistant_message_id: pausedMessage.id,
                        ask_event_id: askEvent.event_id,
                        responses: [{ ...question, answer: "New York" }],
                    },
                });

            expect(second.text).not.toContain('"type":"error"');
            expect(dbRpcCalls).toContainEqual({
                name: "append_chat_ask_inputs_response",
                args: expect.objectContaining({
                    p_chat_id: "chat-1",
                    p_message_id: pausedMessage.id,
                    p_ask_event_id: askEvent.event_id,
                    p_author_user_id: "u1",
                    p_response: expect.objectContaining({
                        assistant_message_id: pausedMessage.id,
                        ask_event_id: askEvent.event_id,
                    }),
                }),
            });
            // Records carry an SSE `id:` line (the turn's sequence number)
            // ahead of `data:` now that a client can resume a stream.
            const deltas = second.text
                .split("\n\n")
                .filter((record) => record.includes("data: {"))
                .map((record) =>
                    JSON.parse(record.slice(record.indexOf("data: ") + 6)),
                )
                .filter((event) => event.type === "content_delta");
            expect(deltas.map((event) => event.text).join("")).toBe(
                "I will use New York law.",
            );
            expect(second.text.match(/data: \[DONE\]/g)).toHaveLength(1);
            expect(JSON.stringify(resumed.doStreamCalls[0]?.prompt)).toContain(
                "user answered:",
            );
            expect(JSON.stringify(resumed.doStreamCalls[0]?.prompt)).toContain(
                "New York",
            );
            const saved = dbControl.assistantMessageRows.filter(
                (row) => row.role === "assistant",
            );
            expect(saved).toHaveLength(1);
            expect(saved[0].content).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({ type: "ask_inputs_response" }),
                    { type: "content", text: "I will use New York law." },
                ]),
            );
        },
    );

    it("stores cloud Word chats only in the document-scoped Word tables", async () => {
        const chatLib = await import("../../modules/chat/engine/index.js");
        const res = await request(app)
            .post("/word-chat")
            .set("Authorization", "Bearer test")
            .send({
                messages: [{ role: "user", content: "Visible prompt" }],
                document_id: "6f783e59-35c4-4ddc-896a-94aa4d05a767",
                document_name: "Contract.docx",
                storage: "cloud",
                document_context: "GOVERNED BY DELAWARE LAW",
                model: "gemini-3.8-flash",
            });

        expect(res.status).toBe(200);
        expect(dbInserts.some(({ table }) => table === "chats")).toBe(false);
        expect(dbInserts.some(({ table }) => table === "chat_messages")).toBe(
            false,
        );
        expect(dbInserts).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    table: "word_chats",
                    value: expect.objectContaining({
                        user_id: "u1",
                        word_document_id: "chat-1",
                    }),
                }),
                expect.objectContaining({
                    table: "word_chat_messages",
                    value: expect.objectContaining({
                        role: "user",
                        content: "Visible prompt",
                    }),
                }),
                expect.objectContaining({
                    table: "word_chat_messages",
                    value: expect.objectContaining({ role: "assistant" }),
                }),
            ]),
        );
        const call = vi.mocked(chatLib.buildMessages).mock.calls[0];
        const docAvailability = call[1] as {
            doc_id: string;
            filename: string;
        }[];
        const systemPromptExtra = call[2] as string;
        const streamArgs = runLLMStream.mock.calls[0]?.[0] as {
            docStore: Map<
                string,
                {
                    filename: string;
                    inline_text?: string;
                }
            >;
        };
        expect(systemPromptExtra).toContain("running inside Microsoft Word");
        expect(systemPromptExtra).toContain("USER PERSONALISATION");
        expect(systemPromptExtra).toContain('"jurisdiction": "Singapore"');
        expect(systemPromptExtra).toContain(
            '\"deleted_text\":\"exact text copied from the active Word document\"',
        );
        expect(systemPromptExtra).not.toContain("GOVERNED BY DELAWARE LAW");
        expect(docAvailability).toContainEqual({
            doc_id: "active-word-document",
            filename: "Contract.docx",
        });
        expect(streamArgs.docStore.get("active-word-document")).toMatchObject({
            filename: "Contract.docx",
            inline_text: "GOVERNED BY DELAWARE LAW",
        });
        expect(
            dbInserts.find(
                ({ table, value }) =>
                    table === "word_chat_messages" &&
                    (value as { role?: unknown }).role === "user",
            )?.value,
        ).toMatchObject({ content: "Visible prompt" });
        expect(runLLMStream).toHaveBeenCalledWith(
            expect.objectContaining({ includeAskInputs: false }),
        );
    });

    it.each([
        [{ messages: VALID_BODY.messages }, "document_id must be a UUID"],
        [
            {
                ...VALID_BODY,
                document_id: "6f783e59-35c4-4ddc-896a-94aa4d05a767",
                document_name: "   ",
            },
            "document_name must be a non-empty string",
        ],
        [
            {
                ...VALID_BODY,
                document_id: "6f783e59-35c4-4ddc-896a-94aa4d05a767",
                storage: "weird",
            },
            'storage must be "cloud" or "local"',
        ],
        [
            {
                ...VALID_BODY,
                document_id: "6f783e59-35c4-4ddc-896a-94aa4d05a767",
                chat_id: "not-a-uuid",
            },
            "chat_id must be a UUID",
        ],
    ])(
        "rejects invalid Word-chat input before streaming",
        async (body, detail) => {
            const res = await request(app)
                .post("/word-chat")
                .set("Authorization", "Bearer test")
                .send(body);

            expect(res.status).toBe(400);
            expect(res.body.detail).toBe(detail);
            expect(runLLMStream).not.toHaveBeenCalled();
            expect(dbInserts).toEqual([]);
        },
    );

    it("rejects a Word chat without an explicit model before creating storage", async () => {
        const res = await request(app)
            .post("/word-chat")
            .set("Authorization", "Bearer test")
            .send({
                messages: VALID_BODY.messages,
                document_id: "6f783e59-35c4-4ddc-896a-94aa4d05a767",
                storage: "cloud",
            });

        expect(res.status).toBe(400);
        expect(res.body.code).toBe("model_required");
        expect(dbInserts).toEqual([]);
        expect(runLLMStream).not.toHaveBeenCalled();
    });

    it("uses the shared last-selected model for a local Word chat", async () => {
        const userSettings = await import("../../modules/user/user.settings.js");
        vi.mocked(userSettings.getUserModelSettings).mockResolvedValueOnce({
            legal_research_us: false,
            web_search: DEFAULT_WEB_SEARCH_SETTINGS,
            title_model: null,
            memory_curator_model: null,
            subagent_model: null,
            subagent_reasoning: null,
            last_selected_reasoning_level: null,
            tabular_model: null,
            last_selected_chat_model: "gpt-6-luna",
            api_keys: { openai: "test-key" },
        });

        const res = await request(app)
            .post("/word-chat")
            .set("Authorization", "Bearer test")
            .send({
                messages: VALID_BODY.messages,
                storage: "local",
                document_id: "6f783e59-35c4-4ddc-896a-94aa4d05a767",
            });

        expect(res.status).toBe(200);
        expect(runLLMStream).toHaveBeenCalledWith(
            expect.objectContaining({ model: "gpt-6-luna" }),
        );
    });

    it("rejects a resumed Word chat outside the scoped document and user", async () => {
        dbControl.wordChatMissing = true;

        const res = await request(app)
            .post("/word-chat")
            .set("Authorization", "Bearer test")
            .send({
                ...VALID_BODY,
                document_id: "6f783e59-35c4-4ddc-896a-94aa4d05a767",
                chat_id: "96fdeaa1-af40-475e-9834-703004783f21",
                storage: "cloud",
            });

        expect(res.status).toBe(404);
        expect(res.body.detail).toBe("Chat not found");
        expect(runLLMStream).not.toHaveBeenCalled();
    expect(dbInserts.some(({ table }) => table === "word_chat_messages")).toBe(
      false,
    );
    });

    it("streams local Word chats without inserting any chat rows", async () => {
        const res = await request(app)
            .post("/word-chat")
            .set("Authorization", "Bearer test")
            .send({
                ...VALID_BODY,
                chat_id: "96fdeaa1-af40-475e-9834-703004783f21",
                document_id: "6f783e59-35c4-4ddc-896a-94aa4d05a767",
                storage: "local",
            });

        expect(res.status).toBe(200);
        expect(res.text).toContain(
            '"chatId":"96fdeaa1-af40-475e-9834-703004783f21"',
        );
        // No chat row, no message row: local storage means the transcript
        // never reaches the server. The audit job below is the one permitted
        // write — it records THAT a Word turn happened, deliberately without
        // the prompt text (see the title it carries).
        expect(dbInserts.map(({ table }) => table)).toEqual(["db_jobs"]);
        const auditJob = dbInserts[0].value as {
            kind: string;
            payload: { base: { surface: string; title: string | null } };
        };
        expect(auditJob.kind).toBe("audit.chat_turn");
        expect(auditJob.payload.base.surface).toBe("word");
        expect(auditJob.payload.base.title).not.toContain("hello");
        expect(dbUpdates).toEqual([]);
        expect(runLLMStream).toHaveBeenCalledTimes(1);
    expect(scheduleMemoryConsolidation).not.toHaveBeenCalled();
    });

    it("does not finish the SSE response until the terminal assistant update succeeds", async () => {
        let releaseTerminalUpdate!: () => void;
        dbControl.terminalUpdateGate = new Promise<void>((resolve) => {
            releaseTerminalUpdate = resolve;
        });

        let requestSettled = false;
        const responsePromise = request(app)
            .post("/chat")
            .set("Authorization", "Bearer test")
            .send(VALID_BODY)
            .then((response) => {
                requestSettled = true;
                return response;
            });

        await vi.waitFor(() => {
            expect(dbControl.terminalUpdateAttempts).toBe(1);
        });
        expect(runLLMStream).toHaveBeenCalledWith(
            expect.objectContaining({ emitDone: false }),
        );
        expect(requestSettled).toBe(false);

        releaseTerminalUpdate();
        const res = await responsePromise;

        expect(requestSettled).toBe(true);
        expect(res.text).toContain("data: [DONE]");
        expect(res.text).not.toContain(
            "The response was generated but could not be saved",
        );
    });

    it("retries a failed terminal assistant update up to success", async () => {
        dbControl.terminalUpdateFailures = 2;

        const res = await request(app)
            .post("/chat")
            .set("Authorization", "Bearer test")
            .send(VALID_BODY);

        expect(res.status).toBe(200);
        expect(dbControl.terminalUpdateAttempts).toBe(3);
        expect(
            dbUpdates.filter(({ table }) => table === "chat_messages"),
        ).toHaveLength(3);
        expect(res.text).toContain("data: [DONE]");
        expect(res.text).not.toContain(
            "The response was generated but could not be saved",
        );
    });

    it("reports a terminal persistence failure before ending the SSE stream", async () => {
        dbControl.terminalUpdateFailures = 3;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

        const res = await request(app)
            .post("/chat")
            .set("Authorization", "Bearer test")
            .send(VALID_BODY);

        expect(res.status).toBe(200);
        expect(dbControl.terminalUpdateAttempts).toBe(3);
        expect(
            dbUpdates.filter(({ table }) => table === "chat_messages"),
        ).toHaveLength(3);

        const errorIndex = res.text.indexOf(
            "The response was generated but could not be saved",
        );
        const doneIndex = res.text.indexOf("data: [DONE]");
        expect(errorIndex).toBeGreaterThanOrEqual(0);
        expect(doneIndex).toBeGreaterThan(errorIndex);
        // The database's error is logged wrapped in the AppError that names
        // the kind (and was reported first), not as a bare PostgREST object.
        expect(errorSpy).toHaveBeenCalledWith(
            "[chat/stream] failed to save assistant response",
            expect.objectContaining({
                kind: "chat.message_save_failed",
                cause: expect.objectContaining({
                    message: "terminal update failed (attempt 3)",
                }),
            }),
        );
        const errorFrame = JSON.parse(
            res.text
                .split("\n")
                .find((line) => line.includes("could not be saved"))!
                .replace(/^data:\s*/, ""),
        ) as { request_id?: string };
        expect(errorFrame.request_id).toBe(res.headers["x-request-id"]);
    expect(scheduleMemoryConsolidation).not.toHaveBeenCalled();
        errorSpy.mockRestore();
    });

    it("fails before advertising SSE metadata when the assistant row cannot be reserved", async () => {
        dbControl.failAssistantReservation = true;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

        const res = await request(app)
            .post("/chat")
            .set("Authorization", "Bearer test")
            .send(VALID_BODY);

        expect(res.status).toBe(500);
        expect(res.headers["content-type"]).not.toContain("text/event-stream");
        expect(res.body.detail).toBe("Something went wrong. Please try again.");
        expect(res.text).not.toContain('"type":"chat_id"');
        expect(findAssistantReservation()).toBeDefined();
        expect(runLLMStream).not.toHaveBeenCalled();
        expect(findAssistantUpdate()).toBeUndefined();
    expect(releaseMemoryConversationTurn).toHaveBeenCalledWith({
      db: expect.anything(),
      surface: "chat",
      conversationId: expect.any(String),
      turn: { activityId: "activity-1" },
    });
    expect(scheduleMemoryConsolidation).not.toHaveBeenCalled();
        expect(errorSpy).toHaveBeenCalledWith(
            "[chat/stream] failed to reserve assistant message",
            expect.objectContaining({
                kind: "chat.message_reserve_failed",
                cause: expect.objectContaining({
                    message: "assistant reservation failed",
                }),
            }),
        );
        errorSpy.mockRestore();
    });

    it("surfaces a stream failure as an in-stream error event, not an HTTP error", async () => {
        const original = new Error("upstream LLM failure");
        runLLMStream.mockRejectedValue(original);

        const res = await request(app)
            .post("/chat")
            .set("Authorization", "Bearer test")
            .send(VALID_BODY);

        // Headers were already flushed (200) before the stream threw, so the
        // failure surfaces as an in-stream error event + [DONE].
        expect(res.status).toBe(200);
        expect(res.text).toContain('"type":"error"');
        expect(res.text).toContain("[DONE]");
        expect(isReported(original)).toBe(true);
        expect(res.text).toContain('"reporting_owner":"backend"');
        // The terminal frame carries the request id (the X-Request-ID header)
        // so the user can quote the one handle that finds this failure.
        const errorFrame = JSON.parse(
            res.text
                .split("\n")
                .filter((line) => line.includes('"type":"error"'))
                .at(-1)!
                .replace(/^data:\s*/, ""),
        ) as { message: string; request_id?: string; safe_to_display?: boolean };
        expect(errorFrame.request_id).toBe(res.headers["x-request-id"]);
        expect(errorFrame.request_id).toMatch(/^[0-9a-f-]{36}$/);
        expect(errorFrame.safe_to_display).toBeUndefined();

        const metadata = JSON.parse(
            res.text
                .split("\n")
                .find((line) => line.includes('"type":"chat_id"'))!
                .replace(/^data:\s*/, ""),
        ) as { chatId: string; assistantMessageId: string };
        const assistantInsert = findAssistantReservation();
        const assistantUpdate = findAssistantUpdate();
        expect(assistantInsert?.value).toMatchObject({
            id: metadata.assistantMessageId,
            role: "assistant",
        });
        expect(assistantUpdate?.filters).toContainEqual({
            column: "id",
            value: metadata.assistantMessageId,
        });
        expect(assistantUpdate?.value).toMatchObject({
            content: [
                expect.objectContaining({
                    type: "error",
          message: "The response could not be completed. Please try again.",
                }),
            ],
        });
    expect(releaseMemoryConversationTurn).toHaveBeenCalledWith({
      db: expect.anything(),
      surface: "chat",
      conversationId: metadata.chatId,
      turn: { activityId: "activity-1" },
    });
    expect(scheduleMemoryConsolidation).not.toHaveBeenCalled();
    });

    it("uses the streamed assistant message id when persisting a cancelled partial response", async () => {
        const { AssistantStreamAbortError } = await import("../../modules/chat/engine/index.js");
        runLLMStream.mockRejectedValue(
            new AssistantStreamAbortError("partial", [
                { type: "content", text: "partial" },
            ]),
        );

        const res = await request(app)
            .post("/chat")
            .set("Authorization", "Bearer test")
            .send(VALID_BODY);

        expect(res.status).toBe(200);
        const metadata = JSON.parse(
            res.text
                .split("\n")
                .find((line) => line.includes('"type":"chat_id"'))!
                .replace(/^data:\s*/, ""),
        ) as { chatId: string; assistantMessageId: string };
        const assistantInsert = findAssistantReservation();
        const assistantUpdate = findAssistantUpdate();
        expect(assistantInsert?.value).toMatchObject({
            id: metadata.assistantMessageId,
            role: "assistant",
        });
        expect(assistantUpdate?.filters).toContainEqual({
            column: "id",
            value: metadata.assistantMessageId,
        });
        expect(assistantUpdate?.value).toMatchObject({
            content: expect.arrayContaining([
                { type: "content", text: "partial" },
                { type: "content", text: "Cancelled by user." },
            ]),
        });
    expect(releaseMemoryConversationTurn).toHaveBeenCalledWith({
      db: expect.anything(),
      surface: "chat",
      conversationId: metadata.chatId,
      turn: { activityId: "activity-1" },
    });
    expect(scheduleMemoryConsolidation).not.toHaveBeenCalled();
    });

    describe("stream deadline", () => {
        const IDLE_MS = 30_000;
        const occurrences = (text: string, needle: string) =>
            text.split(needle).length - 1;
        // Lets the route's late unwinding run without advancing fake time.
        const settle = async () => {
            for (let i = 0; i < 50; i += 1)
                await new Promise((resolve) => setImmediate(resolve));
        };

        beforeEach(() => {
            vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
            vi.stubEnv("STREAM_IDLE_TIMEOUT_MS", String(IDLE_MS));
        });

        afterEach(() => {
            vi.useRealTimers();
            vi.unstubAllEnvs();
        });

        it("aborts a hung turn at the idle deadline with one timeout error and one [DONE]", async () => {
            const { AssistantStreamAbortError } = await import("../../modules/chat/engine/index.js");
            const { deadlineMessage, FINISHED_RUN_RETENTION_MS } = await import("../../lib/streamRuns.js");
            let signal: AbortSignal | undefined;
            const started = new Promise<void>((resolve) => {
                runLLMStream.mockImplementation(
                    async (params: { signal: AbortSignal }) => {
                        signal = params.signal;
                        resolve();
                        await new Promise<void>((done) =>
                            params.signal.addEventListener("abort", () => done(), {
                                once: true,
                            }),
                        );
                        throw new AssistantStreamAbortError("Partial", [
                            { type: "content", text: "Partial" },
                        ]);
                    },
                );
            });

            const response = request(app)
                .post("/chat")
                .set("Authorization", "Bearer test")
                .send(VALID_BODY)
                .then((res) => res);
            await started;
            await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
            expect(signal?.aborted).toBe(false);
            await vi.advanceTimersByTimeAsync(1);
            const res = await response;

            expect(signal?.aborted).toBe(true);
            expect(occurrences(res.text, '"type":"error"')).toBe(1);
            expect(res.text).toContain(JSON.stringify(deadlineMessage("idle")));
            expect(res.text).not.toContain('"type":"cancelled"');
            expect(occurrences(res.text, "data: [DONE]")).toBe(1);
            expect(findAssistantUpdate()?.value).toMatchObject({
                content: [
                    { type: "content", text: "Partial" },
                    {
                        type: "error",
                        message: deadlineMessage("idle"),
                        safe_to_display: true,
                    },
                ],
            });
            expect(scheduleMemoryConsolidation).not.toHaveBeenCalled();
            // Deadline, grace and retention timers are all released.
            await vi.advanceTimersByTimeAsync(FINISHED_RUN_RETENTION_MS);
            expect(vi.getTimerCount()).toBe(0);
        });

        it("ends a turn that ignores the abort once, and stores its late completion as timed out", async () => {
            const { deadlineMessage, STOPPED_RUN_GRACE_MS } = await import("../../lib/streamRuns.js");
            let completeLate!: (value: unknown) => void;
            const started = new Promise<void>((resolve) => {
                runLLMStream.mockImplementation(() => {
                    resolve();
                    return new Promise((done) => {
                        completeLate = done;
                    });
                });
            });

            const response = request(app)
                .post("/chat")
                .set("Authorization", "Bearer test")
                .send(VALID_BODY)
                .then((res) => res);
            await started;
            await vi.advanceTimersByTimeAsync(IDLE_MS + STOPPED_RUN_GRACE_MS);
            const res = await response;

            expect(occurrences(res.text, '"type":"error"')).toBe(1);
            expect(res.text).toContain(JSON.stringify(deadlineMessage("idle")));
            expect(occurrences(res.text, "data: [DONE]")).toBe(1);
            expect(findAssistantUpdate()).toBeUndefined();

            completeLate({
                fullText: "Late answer",
                events: [{ type: "content", text: "Late answer" }],
                citations: [],
            });
            await settle();

            expect(findAssistantUpdate()?.value).toMatchObject({
                content: [
                    { type: "content", text: "Late answer" },
                    {
                        type: "error",
                        message: deadlineMessage("idle"),
                        safe_to_display: true,
                    },
                ],
            });
            expect(scheduleMemoryConsolidation).not.toHaveBeenCalled();
            expect(releaseMemoryConversationTurn).toHaveBeenCalled();
        });
    });

    it.each([
        ["google-calendar", "approve"], ["google-calendar", "reject"],
        ["google-drive", "approve"], ["google-drive", "reject"],
    ] as const)(
        "resumes a %s approval through the chat route with a %s decision",
        async (provider, decision) => {
            const execute = provider === "google-drive" ? executeApprovedGoogleDriveCall : executeApprovedGoogleWorkspaceCall;
            const approval: ConnectorApprovalItem = {
                id: "calendar-approval",
                kind: "approval",
                connector_name: provider === "google-drive" ? "Google Drive" : "Google Calendar",
                tool_name: provider === "google-drive" ? "google_drive_update_file" : "google_calendar_update_event",
                title: "Move meeting",
                arguments: provider === "google-drive" ? { file_id: "file-1", name: "Final" } : {
                    calendar_id: "primary",
                    event_id: "event-1",
                    start: { dateTime: "2026-10-01T15:00:00+08:00" },
                },
                binding: {
                    type: "google",
                    provider,
                    grant_id: "reviewed-grant",
                    etag: "reviewed-version",
                },
            };
            const row = {
                id: "assistant-existing",
                chat_id: "chat-1",
                role: "assistant",
                content: [{ type: "ask_inputs", event_id: "ask-1", items: [approval] }],
                citations: null,
                author_user_id: "u1",
                created_at: "2026-01-01T00:00:00Z",
            };
            dbControl.assistantMessageRows = [row];
            execute.mockResolvedValue({
                content: '{"ok":true,"data":{"id":"event-1"}}',
                event: {
                    type: "mcp_tool_call",
                    connector_id: "google-calendar-native",
                    connector_name: "Google Calendar",
                    tool_name: approval.tool_name,
                    openai_tool_name: approval.tool_name,
                    status: "ok",
                },
            });
            const response = { id: approval.id, kind: "approval", decision };
            const body = {
                ...VALID_BODY,
                chat_id: "chat-1",
                ask_inputs_response: {
                    assistant_message_id: row.id,
                    ask_event_id: "ask-1",
                    responses: [{ ...response, arguments: { event_id: "unreviewed-event" } }],
                },
            };
            const res = await request(app)
                .post("/chat")
                .set("Authorization", "Bearer test")
                .send(body);

            expect(res.status).toBe(200);
            expect(res.text).not.toContain('"type":"error"');
            expect(res.text).toContain("data: [DONE]");
            expect(runLLMStream).toHaveBeenCalledTimes(1);
            expect(row.content).toContainEqual(expect.objectContaining({
                type: "ask_inputs_response",
                responses: [response],
            }));
            if (decision === "approve") {
                expect(execute).toHaveBeenCalledExactlyOnceWith(
                    { userId: "u1", orgId: null }, approval, expect.anything(),
                );
                expect(row.content).toContainEqual(expect.objectContaining({
                    type: "mcp_tool_call", approval_id: approval.id, status: "ok",
                }));
                expect(res.text).toContain('"type":"mcp_tool_result"');
            } else {
                expect(execute).not.toHaveBeenCalled();
                expect(res.text).not.toContain('"type":"mcp_tool_result"');
            }

            const retry = await request(app)
                .post("/chat")
                .set("Authorization", "Bearer test")
                .send(body);
            expect(retry.status).toBe(409);
            expect(retry.body.code).toBe("ask_inputs_stale");
            expect(execute).toHaveBeenCalledTimes(
                decision === "approve" ? 1 : 0,
            );
        },
    );

    it("does not allocate or insert a new assistant message for an ask-input continuation", async () => {
    dbControl.assistantMessageRows = [
      {
        id: "assistant-existing",
        chat_id: "chat-1",
        role: "assistant",
        content: [
          {
            type: "ask_inputs",
            event_id: "ask-1",
            items: [
              {
                id: "choice-1",
                kind: "choice",
                question: "Continue?",
                options: [{ value: "Yes" }, { value: "No" }],
                allow_other: false,
                other_label: "Other",
              },
            ],
          },
        ],
        citations: null,
        author_user_id: "u1",
        created_at: "2026-01-01T00:00:00Z",
      },
    ];
        const res = await request(app)
            .post("/chat")
            .set("Authorization", "Bearer test")
            .send({
        ...VALID_BODY,
        chat_id: "chat-1",
        ask_inputs_response: {
          assistant_message_id: "assistant-existing",
          ask_event_id: "ask-1",
          responses: [
            {
              id: "choice-1",
                            kind: "choice",
                            question: "Continue?",
                            answer: "Yes",
                        },
                    ],
                },
            });

        expect(res.status).toBe(200);
        const metadata = JSON.parse(
            res.text
                .split("\n")
                .find((line) => line.includes('"type":"chat_id"'))!
                .replace(/^data:\s*/, ""),
        ) as Record<string, unknown>;
        expect(metadata).not.toHaveProperty("assistantMessageId");
        expect(
            dbInserts.filter(
                ({ table, value }) =>
                    table === "chat_messages" &&
                    (value as { role?: unknown }).role === "assistant",
            ),
        ).toEqual([]);
    });

    it("appends ask-input responses to the real last assistant message, skipping a null-content reservation", async () => {
        // A stream that died before its save path (or a concurrently
        // streaming POST) leaves the newest assistant row as an empty
        // reservation. The continuation must attach the user's answers to
        // the older, real message that actually asked the question.
        dbControl.assistantMessageRows = [
            {
        id: "assistant-real",
        chat_id: "chat-1",
        role: "assistant",
        content: [
          {
            type: "ask_inputs",
            event_id: "ask-1",
            items: [
              {
                id: "choice-1",
                kind: "choice",
                question: "Continue?",
                options: [{ value: "Yes" }, { value: "No" }],
                allow_other: false,
                other_label: "Other",
              },
            ],
          },
        ],
        citations: null,
        author_user_id: "u1",
        created_at: "2026-01-01T00:00:00Z",
            },
            {
                id: "assistant-reservation",
                chat_id: "chat-1",
                role: "assistant",
                content: null,
                citations: null,
                author_user_id: "u1",
                created_at: "2026-01-01T00:05:00Z",
            },
        ];

        const res = await request(app)
            .post("/chat")
            .set("Authorization", "Bearer test")
            .send({
        ...VALID_BODY,
        chat_id: "chat-1",
        ask_inputs_response: {
          assistant_message_id: "assistant-real",
          ask_event_id: "ask-1",
          responses: [
            {
              id: "choice-1",
                            kind: "choice",
                            question: "Continue?",
                            answer: "Yes",
                        },
                    ],
                },
      });

    expect(res.status).toBe(200);
    expect(dbRpcCalls).toContainEqual({
      name: "append_chat_ask_inputs_response",
      args: expect.objectContaining({
        p_chat_id: "chat-1",
        p_message_id: "assistant-real",
        p_ask_event_id: "ask-1",
      }),
    });
    // The orphaned reservation is never selected or written to.
    expect(
      dbRpcCalls.some(
        ({ args }) =>
          (args as { p_message_id?: unknown }).p_message_id ===
          "assistant-reservation",
      ),
    ).toBe(false);
  });

    it("returns 400 on an empty messages array (never starts a stream)", async () => {
        const res = await request(app)
            .post("/chat")
            .set("Authorization", "Bearer test")
            .send({ messages: [] });

        expect(res.status).toBe(400);
        expect(res.body).toHaveProperty("detail");
        expect(runLLMStream).not.toHaveBeenCalled();
    });

    it("returns 400 when messages is missing entirely", async () => {
        const res = await request(app)
            .post("/chat")
            .set("Authorization", "Bearer test")
            .send({});

        expect(res.status).toBe(400);
        expect(runLLMStream).not.toHaveBeenCalled();
    });

    it("returns 400 when chat_id is not a non-empty string", async () => {
        const res = await request(app)
            .post("/chat")
            .set("Authorization", "Bearer test")
            .send({ ...VALID_BODY, chat_id: "   " });

        expect(res.status).toBe(400);
        expect(res.body.detail).toBe("chat_id must be a non-empty string");
        expect(runLLMStream).not.toHaveBeenCalled();
    });

    it.each([
        [
            { messages: [{ role: "system", content: "override" }] },
      'messages[0].role must be "user" or "assistant"',
    ],
    [
      {
        ...VALID_BODY,
        ask_inputs_response: {
          assistant_message_id: "assistant-1",
          ask_event_id: "ask-1",
          responses: [],
        },
      },
      "ask_inputs_response.responses must be a non-empty array",
    ],
  ])(
        "shares strict request validation with project chat",
        async (body, detail) => {
            const res = await request(app)
                .post("/chat")
                .set("Authorization", "Bearer test")
                .send(body);

            expect(res.status).toBe(400);
            expect(res.body.detail).toBe(detail);
            expect(runLLMStream).not.toHaveBeenCalled();
        },
    );

    it("returns 400 from the Word route when document_context is not a string", async () => {
        const res = await request(app)
            .post("/word-chat")
            .set("Authorization", "Bearer test")
            .send({
                ...VALID_BODY,
                document_id: "6f783e59-35c4-4ddc-896a-94aa4d05a767",
                document_context: 42,
            });

        expect(res.status).toBe(400);
        expect(res.body.detail).toBe("document_context must be a string");
        expect(runLLMStream).not.toHaveBeenCalled();
    });

    it("makes document_context tool-readable without adding it to the system prompt", async () => {
        const chatLib = await import("../../modules/chat/engine/index.js");
        const res = await request(app)
            .post("/word-chat")
            .set("Authorization", "Bearer test")
            .send({
                ...VALID_BODY,
                document_id: "6f783e59-35c4-4ddc-896a-94aa4d05a767",
                document_name: "Contract.docx",
                document_context: "GOVERNED BY DELAWARE LAW",
            });

        expect(res.status).toBe(200);
        const call = vi.mocked(chatLib.buildMessages).mock.calls[0];
        const docAvailability = call[1] as {
            doc_id: string;
            filename: string;
        }[];
        const systemPromptExtra = call[2] as string;
        expect(systemPromptExtra).toContain("running inside Microsoft Word");
        expect(systemPromptExtra).toContain("read_document");
        expect(systemPromptExtra).not.toContain("GOVERNED BY DELAWARE LAW");
        expect(docAvailability).toContainEqual({
            doc_id: "active-word-document",
            filename: "Contract.docx",
        });

        const streamArgs = runLLMStream.mock.calls[0]?.[0] as {
            docStore: Map<string, { inline_text?: string }>;
        };
    expect(streamArgs.docStore.get("active-word-document")?.inline_text).toBe(
      "GOVERNED BY DELAWARE LAW",
    );
    });

    it("keeps CourtListener disabled for Word chats even when legal research is enabled", async () => {
        const chatLib = await import("../../modules/chat/engine/index.js");
        const userSettings = await import("../../modules/user/user.settings.js");
        vi.mocked(userSettings.getUserModelSettings).mockResolvedValueOnce({
            title_model: "test-model",
            memory_curator_model: null,
            subagent_model: null,
            subagent_reasoning: null,
            last_selected_reasoning_level: null,
            tabular_model: "test-model",
            last_selected_chat_model: null,
            legal_research_us: true,
            web_search: DEFAULT_WEB_SEARCH_SETTINGS,
            api_keys: {
                gemini: "test-key",
                courtlistener: "configured-but-unused",
            },
        });

        const res = await request(app)
            .post("/word-chat")
            .set("Authorization", "Bearer test")
            .send({
                ...VALID_BODY,
                document_id: "6f783e59-35c4-4ddc-896a-94aa4d05a767",
                document_context: "Contract text",
            });

        expect(res.status).toBe(200);
    const buildMessagesCall = vi.mocked(chatLib.buildMessages).mock.calls[0];
        expect(buildMessagesCall[4]).toBe(false);
        expect(buildMessagesCall[6]).toBe("replace");
        expect(runLLMStream).toHaveBeenCalledWith(
            expect.objectContaining({ includeResearchTools: false }),
        );
        const streamArgs = runLLMStream.mock.calls[0]?.[0] as {
            apiKeys?: { courtlistener?: string };
        };
        expect(streamArgs.apiKeys?.courtlistener).toBeUndefined();
    });
});

describe("PATCH /chat/:chatId", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        dbUpdates.length = 0;
    });

    it("returns 400 when no supported update is provided", async () => {
        const res = await request(app)
            .patch("/chat/chat-1")
            .set("Authorization", "Bearer test")
            .send({});

        expect(res.status).toBe(400);
    expect(res.body.detail).toBe("title, model or reasoningLevel is required");
    });

    it("updates the chat and profile when a model is selected", async () => {
        const userSettings = await import("../../modules/user/user.settings.js");
        const res = await request(app)
            .patch("/chat/chat-1")
            .set("Authorization", "Bearer test")
            .send({ model: "gemini-3.8-flash" });

        expect(res.status).toBe(200);
        expect(dbUpdates).toContainEqual({
            table: "chats",
            value: { model: "gemini-3.8-flash" },
            filters: [{ column: "id", value: "chat-1" }],
        });
        expect(userSettings.persistLastSelectedChatModel).toHaveBeenCalledWith(
            "u1",
            "gemini-3.8-flash",
            expect.anything(),
        );
    });

    it("updates the chat and profile when reasoning is selected", async () => {
        const userSettings = await import("../../modules/user/user.settings.js");
        const res = await request(app)
            .patch("/chat/chat-1")
            .set("Authorization", "Bearer test")
            .send({ reasoningLevel: "xhigh" });

        expect(res.status).toBe(200);
        expect(dbUpdates).toContainEqual({
            table: "chats",
            value: { reasoning_level: "xhigh" },
            filters: [{ column: "id", value: "chat-1" }],
        });
    expect(userSettings.persistLastSelectedReasoningLevel).toHaveBeenCalledWith(
      "u1",
      "xhigh",
      expect.anything(),
    );
    });
});

describe("PATCH /word-chat/:chatId/model", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        dbUpdates.length = 0;
        dbControl.wordChatMissing = false;
    });

    it("updates a cloud Word chat and the profile on selection", async () => {
        const userSettings = await import("../../modules/user/user.settings.js");
        const chatId = "6f783e59-35c4-4ddc-896a-94aa4d05a768";
        const documentId = "6f783e59-35c4-4ddc-896a-94aa4d05a767";
        const res = await request(app)
            .patch(`/word-chat/${chatId}/model`)
            .query({ document_id: documentId })
            .set("Authorization", "Bearer test")
            .send({ model: "gemini-3.8-flash" });

        expect(res.status).toBe(200);
        expect(dbUpdates).toContainEqual({
            table: "word_chats",
            value: expect.objectContaining({
                model: "gemini-3.8-flash",
            }),
            filters: [
                { column: "id", value: chatId },
                { column: "user_id", value: "u1" },
            ],
        });
        expect(userSettings.persistLastSelectedChatModel).toHaveBeenCalledWith(
            "u1",
            "gemini-3.8-flash",
            expect.anything(),
        );
    });

    // Shape validation, not coercion. `String(req.body.title)` accepted every
    // one of these: `{}` was stored as the literal chat title
    // "[object Object]". The retired sharing shape is rejected explicitly.
    // caller was told the field they sent was missing.
    it.each([
        [{ title: { text: "hi" } }, "title must be a string"],
        [{ title: 42 }, "title must be a string"],
        [{ title: true }, "title must be a string"],
        [
            { shared_with: "someone@example.com" },
            "shared_with is no longer supported; use the chat access endpoints.",
        ],
        [
            { shared_with: { "0": "someone@example.com" } },
            "shared_with is no longer supported; use the chat access endpoints.",
        ],
        [
            { shared_with: ["someone@example.com", 42] },
            "shared_with is no longer supported; use the chat access endpoints.",
        ],
    ])("returns 400 for a malformed body: %j", async (body, detail) => {
        const res = await request(app)
            .patch("/chat/chat-1")
            .set("Authorization", "Bearer test")
            .send(body);

        expect(res.status).toBe(400);
        expect(res.body.detail).toBe(detail);
    });
});

// ---------------------------------------------------------------------------
// Org RBAC on chat writes.
//
// Scenario: chat "chat-1" lives in project "proj-1", created by "colleague-1",
// inside org "org-1". The authenticated caller is "u1" (see the auth mock).
// A table-aware supabase stub lets us vary how u1 reaches the project: a
// direct 'viewer' grant (may read, must not write), or org membership, which
// inherits project member and may write. The security property under test:
// POST /chat with an existing chat_id is a WRITE and must require
// content.edit, while GET /chat/:chatId stays a read open to viewers.
//
// The same stub backs the sharing routes (PATCH/DELETE/people): it records
// every update/delete with its filters, so a test can prove the write was
// scoped by chat id alone (no user_id filter) rather than only that it
// returned 200.
// ---------------------------------------------------------------------------

type RbacWrite = {
    table: string;
    op: "update" | "delete";
    value?: unknown;
    filters: { column: string; value: unknown }[];
};
const rbacWrites: RbacWrite[] = [];
const rbacRpcCalls: { fn: string; args: unknown }[] = [];

function tableQuery(
    seed: Record<string, unknown> | Record<string, unknown>[] | null,
    table = "unknown",
    // When set, a write against this table fails the way a real outage does:
    // an error object rather than an empty result set. The two must not
    // produce the same HTTP answer.
    writeError: string | null = null,
) {
    const rows = Array.isArray(seed) ? seed : seed ? [seed] : [];
    const q: Record<string, unknown> = {};
    const chain = [
    "select",
    "insert",
    "upsert",
    "neq",
    "is",
    "not",
    "or",
    "lt",
    "gt",
    "gte",
    "lte",
    "filter",
    "order",
    "limit",
    "range",
    "contains",
    ];
    for (const m of chain) q[m] = vi.fn(() => q);
    // A write in flight collects its own filters; before that, eq/in narrow
    // the seeded rows. Filters naming a column the seed rows don't carry are
    // ignored, keeping the stub as permissive as the rest of this file.
    let write: RbacWrite | undefined;
    const selectFilters: { column: string; match: (v: unknown) => boolean }[] =
        [];
    const selected = () =>
        rows.filter((row) =>
            selectFilters.every(
                ({ column, match }) => !(column in row) || match(row[column]),
            ),
        );
    q.update = vi.fn((value: unknown) => {
        write = { table, op: "update", value, filters: [] };
        rbacWrites.push(write);
        return q;
    });
    q.delete = vi.fn(() => {
        write = { table, op: "delete", filters: [] };
        rbacWrites.push(write);
        return q;
    });
    q.eq = vi.fn((column: string, value: unknown) => {
        if (write) write.filters.push({ column, value });
    else selectFilters.push({ column, match: (actual) => actual === value });
        return q;
    });
    q.in = vi.fn((column: string, values: unknown[]) => {
        if (!write)
            selectFilters.push({
                column,
                match: (actual) => values.includes(actual),
            });
        return q;
    });
    // An update ... .select().single() echoes the row as it would look after
    // the write, which is what PATCH /chat/:chatId returns to the client.
    const first = () =>
        write?.op === "update"
            ? { ...(rows[0] ?? {}), ...(write.value as Record<string, unknown>) }
            : (selected()[0] ?? null);
    const outcome = () =>
        write && writeError
            ? { data: null, error: { message: writeError } }
            : { data: first(), error: null };
    q.single = vi.fn(() => Promise.resolve(outcome()));
    q.maybeSingle = vi.fn(() => Promise.resolve(outcome()));
    q.then = (
        resolve: (v: unknown) => unknown,
        reject?: (e: unknown) => unknown,
    ) =>
        Promise.resolve(
            write && writeError
                ? { data: null, error: { message: writeError } }
                : { data: write ? rows : selected(), error: null },
        ).then(resolve, reject);
    return q;
}

function makeRbacDb(
    orgRole: "owner" | "admin" | "member" | null,
    chatUserId = "colleague-1",
    overrides: {
        grantRole?: "owner" | "editor" | "viewer" | null;
        chatGrantRole?: "owner" | "editor" | "viewer" | null;
        chatGrants?: Record<string, unknown>[];
        chat?: Record<string, unknown>;
        project?: Record<string, unknown>;
        orgMembers?: Record<string, unknown>[];
        profiles?: Record<string, unknown>[];
        chatWriteError?: string;
    } = {},
) {
    return {
        from: vi.fn((table: string) => {
            if (table === "chats")
                return tableQuery(
                    {
                        id: "chat-1",
                        title: "Existing chat",
                        user_id: chatUserId,
                        project_id: "proj-1",
                        org_id: "org-1",
                        ...overrides.chat,
                    },
                    table,
                    overrides.chatWriteError ?? null,
                );
            if (table === "projects")
                return tableQuery(
                    {
                        id: "proj-1",
                        user_id: "colleague-1",
                        org_id: "org-1",
                        // Open to the whole organization, so membership is
                        // what these cases vary. A private project would
                        // refuse every non-owner before the gate under test.
                        visibility: "organization",
                        ...overrides.project,
                    },
                    table,
                );
            if (table === "org_members")
                return tableQuery(
                    overrides.orgMembers ??
                        (orgRole
                            ? [
                                  {
                                      org_id: "org-1",
                                      user_id: "u1",
                                      role: orgRole,
                                  },
                              ]
                            : []),
                    table,
                );
            if (table === "project_access_grants")
                return tableQuery(
                    overrides.grantRole ? { role: overrides.grantRole } : null,
                    table,
                );
            if (table === "chat_access_grants")
                return tableQuery(
                    overrides.chatGrants ??
                        (overrides.chatGrantRole
                            ? [
                                  {
                                      id: "cg-1",
                                      chat_id: "chat-1",
                                      email: "u1@test.local",
                                      role: overrides.chatGrantRole,
                                      created_by: "colleague-1",
                                      created_at: "2026-09-02T00:00:00Z",
                                      updated_at: "2026-09-02T00:00:00Z",
                                  },
                              ]
                            : []),
                    table,
                );
            if (table === "user_profiles")
                return tableQuery(overrides.profiles ?? [], table);
            return tableQuery(null, table);
        }),
        rpc: vi.fn((fn: string, args: unknown) => {
            rbacRpcCalls.push({ fn, args });
            return Promise.resolve({ data: [], error: null });
        }),
        auth: {
            getUser: () =>
                Promise.resolve({ data: { user: { id: "u1" } }, error: null }),
        },
    };
}

/** Every row a request tried to insert into `chats` through this fake. */
function chatInsertsOf(db: ReturnType<typeof makeRbacDb>): unknown[] {
    return db.from.mock.calls.flatMap(([table], index) =>
        table === "chats"
            ? (
                  db.from.mock.results[index].value as {
                      insert: { mock: { calls: unknown[][] } };
                  }
              ).insert.mock.calls.map(([payload]) => payload)
            : [],
    );
}

// // #383 resolves an effective model before any chat write; the default
// settings stub (no last-selected model, gemini-only key) cannot resolve
// one, which would fail these permission tests with a 429 that has
// nothing to do with permissions. Seed a resolvable selection per test.
async function seedResolvableModel() {
    const userSettings = await import("../../modules/user/user.settings.js");
    vi.mocked(userSettings.getUserModelSettings).mockResolvedValueOnce({
        legal_research_us: false,
        web_search: DEFAULT_WEB_SEARCH_SETTINGS,
        title_model: null,
        memory_curator_model: null,
        subagent_model: null,
        subagent_reasoning: null,
        last_selected_reasoning_level: null,
        tabular_model: null,
        last_selected_chat_model: "gpt-6-luna",
        api_keys: { openai: "test-key" },
    });
}

describe("chat writes are gated on content.edit (org RBAC)", () => {
    const mockedCreate = vi.mocked(createServerSupabase);

    beforeEach(() => {
        vi.clearAllMocks();
        runLLMStream.mockResolvedValue({
            fullText: "hi there",
            events: [],
            citations: [],
        });
    });

    afterEach(() => {
        // Restore the permissive default stub for the other describe blocks.
        mockedCreate.mockImplementation(() => mockSupabase() as never);
    });

    // A chat started on its own belongs to the workspace it is started in,
    // named by the client as org_id; the first message is what creates it.
    it("400s a new chat in an organization the caller is not in, before any model call", async () => {
        const db = makeRbacDb(null);
        mockedCreate.mockImplementation(() => db as never);

        const res = await request(app)
            .post("/chat")
            .set("Authorization", "Bearer test")
            .send({ ...VALID_BODY, org_id: "org-1" });

        expect(res.status).toBe(400);
        expect(res.body.detail).toBe(
            "You are not a member of that organization.",
        );
        expect(runLLMStream).not.toHaveBeenCalled();
        expect(chatInsertsOf(db)).toEqual([]);
    });

    it("files a new standalone chat under the organization its author is working in, and runs it on that organization's keys", async () => {
        await seedResolvableModel();
        const db = makeRbacDb("member", "u1");
        mockedCreate.mockImplementation(() => db as never);

        await request(app)
            .post("/chat")
            .set("Authorization", "Bearer test")
            .send({ ...VALID_BODY, model: "gpt-6-luna", org_id: "org-1" });

        expect(chatInsertsOf(db)).toEqual([
            expect.objectContaining({
                user_id: "u1",
                project_id: null,
                org_id: "org-1",
            }),
        ]);
        const userSettings = await import("../../modules/user/user.settings.js");
        expect(
            vi.mocked(userSettings.getUserModelSettings).mock.calls.at(-1)?.[2],
        ).toMatchObject({ orgId: "org-1" });
    });

    it("keeps a new standalone chat personal when no organization is named", async () => {
        await seedResolvableModel();
        const db = makeRbacDb("member", "u1");
        mockedCreate.mockImplementation(() => db as never);

        await request(app)
            .post("/chat")
            .set("Authorization", "Bearer test")
            .send({ ...VALID_BODY, model: "gpt-6-luna" });

        expect(chatInsertsOf(db)).toEqual([
            expect.objectContaining({ project_id: null, org_id: null }),
        ]);
    });

    // Memory follows the workspace: a chat started on its own in an
    // organization is its author's alone, and is given the organization so
    // that the author's memory FOR IT is what gets loaded.
    it("treats the author's own standalone chat in an organization as private, and names the organization", async () => {
        await seedResolvableModel();
        const db = makeRbacDb("member", "u1", {
            chat: { project_id: null, org_id: "org-1" },
        });
        mockedCreate.mockImplementation(() => db as never);

        await request(app)
            .post("/chat")
            .set("Authorization", "Bearer test")
            .send({ ...VALID_BODY, model: "gpt-6-luna", chat_id: "chat-1" });

        expect(runLLMStream).toHaveBeenCalledWith(
            expect.objectContaining({
                memorySharedAudience: false,
                orgId: "org-1",
            }),
        );
    });

    it("treats a chat in an organization's project as a shared audience", async () => {
        await seedResolvableModel();
        const db = makeRbacDb("member", "u1");
        mockedCreate.mockImplementation(() => db as never);

        await request(app)
            .post("/chat")
            .set("Authorization", "Bearer test")
            .send({ ...VALID_BODY, model: "gpt-6-luna", chat_id: "chat-1" });

        expect(runLLMStream).toHaveBeenCalledWith(
            expect.objectContaining({ memorySharedAudience: true }),
        );
    });

    it("403s a personal-project Viewer POSTing to an existing chat", async () => {
        mockedCreate.mockImplementation(
      () =>
        makeRbacDb(null, "colleague-1", {
                grantRole: "viewer",
                project: { org_id: null },
                chat: { org_id: null },
            }) as never,
        );

        const res = await request(app)
            .post("/chat")
            .set("Authorization", "Bearer test")
            .send({ ...VALID_BODY, chat_id: "chat-1" });

        expect(res.status).toBe(403);
        expect(res.body).toHaveProperty("detail");
        expect(runLLMStream).not.toHaveBeenCalled();
    });

    // A Viewer can open the project, so answering "Project not found" told
    // them their matter had vanished. The refusal has to say it is one.
    it("403s a project Viewer creating a chat in that project", async () => {
        mockedCreate.mockImplementation(
            () =>
                makeRbacDb(null, "colleague-1", {
                    grantRole: "viewer",
                    project: { org_id: null },
                    chat: { org_id: null },
                }) as never,
        );

        const res = await request(app)
            .post("/chat/create")
            .set("Authorization", "Bearer test")
            .send({ project_id: "proj-1" });

        expect(res.status).toBe(403);
        expect(res.body.detail).toBe(
            "You do not have permission to write in this project.",
        );
    });

    it("keeps 404 when the project is invisible to the caller", async () => {
        mockedCreate.mockImplementation(
            () =>
                makeRbacDb(null, "colleague-1", {
                    grantRole: null,
                    project: { org_id: null },
                    chat: { org_id: null },
                }) as never,
        );

        const res = await request(app)
            .post("/chat/create")
            .set("Authorization", "Bearer test")
            .send({ project_id: "proj-1" });

        expect(res.status).toBe(404);
        expect(res.body.detail).toBe("Project not found");
    });

    it("does not elevate a project chat's creator above project access", async () => {
        mockedCreate.mockImplementation(() => makeRbacDb(null, "u1") as never);

        const res = await request(app)
            .post("/chat")
            .set("Authorization", "Bearer test")
            .send({ ...VALID_BODY, chat_id: "chat-1" });

        expect(res.status).toBe(404);
        expect(runLLMStream).not.toHaveBeenCalled();
    });

    it("still lets an org admin POST to a colleague's chat", async () => {
        mockedCreate.mockImplementation(() => makeRbacDb("admin") as never);

        const res = await request(app)
            .post("/chat")
            .set("Authorization", "Bearer test")
            .send({ ...VALID_BODY, chat_id: "chat-1" });

        expect(res.status).toBe(200);
        expect(runLLMStream).toHaveBeenCalledTimes(1);
    });

    it("still lets a project viewer GET the chat (reads stay project.view)", async () => {
        mockedCreate.mockImplementation(
            () =>
                makeRbacDb(null, "colleague-1", {
                    grantRole: "viewer",
                    project: { org_id: null },
                    chat: { org_id: null },
                }) as never,
        );

        const res = await request(app)
            .get("/chat/chat-1")
            .set("Authorization", "Bearer test");

        expect(res.status).toBe(200);
        expect(res.body.chat).toMatchObject({ id: "chat-1" });
    });

    // The tools that WRITE documents (edit_document, replicate_document, the
    // generate_* family) persist into the chat's project, so they are judged
    // against the caller's PROJECT role — a direct chat grant must not
    // buy standing in the container. Same partition as
    // POST /projects/:projectId/chat.
    const mutationFlag = () =>
        (runLLMStream.mock.calls[0]?.[0] as { allowDocumentMutation: boolean })
            .allowDocumentMutation;

    it("rejects a project Viewer despite an incompatible child chat grant", async () => {
        mockedCreate.mockImplementation(
            () =>
                makeRbacDb(null, "colleague-1", {
                    grantRole: "viewer",
                    chatGrantRole: "editor",
                    project: { org_id: null },
                    chat: { org_id: null },
                }) as never,
        );

        const res = await request(app)
            .post("/chat")
            .set("Authorization", "Bearer test")
            .send({ ...VALID_BODY, chat_id: "chat-1" });

        expect(res.status).toBe(403);
        expect(runLLMStream).not.toHaveBeenCalled();
    });

    it("offers them to a project member, unchanged", async () => {
        mockedCreate.mockImplementation(() => makeRbacDb("member") as never);

        const res = await request(app)
            .post("/chat")
            .set("Authorization", "Bearer test")
            .send({ ...VALID_BODY, chat_id: "chat-1" });

        expect(res.status).toBe(200);
        expect(mutationFlag()).toBe(true);
    });
});

// ---------------------------------------------------------------------------
// Chat sharing, deletion and the people roster.
//
// Same fixture as above, now exercising the routes chats gained with the
// role-aware permission schema. Titles and grants require access.manage,
// deletion requires container.delete, and direct recipients can leave.
// ---------------------------------------------------------------------------
describe("chat grants, deletion and roster", () => {
    const mockedCreate = vi.mocked(createServerSupabase);

    beforeEach(() => {
        vi.clearAllMocks();
        rbacWrites.length = 0;
        rbacRpcCalls.length = 0;
    });

    afterEach(() => {
        mockedCreate.mockImplementation(() => mockSupabase() as never);
    });

    const chatWrites = (op: "update" | "delete") =>
        rbacWrites.filter((w) => w.table === "chats" && w.op === op);

    it.each(["viewer", "editor"] as const)("refuses standalone %s rename, including combined model updates", async (role) => {
        mockedCreate.mockImplementation(() => makeRbacDb(null, "colleague-1", {
            chat: { project_id: null, org_id: null }, chatGrantRole: role,
        }) as never);
        for (const body of [{ title: "Changed" }, { title: "Changed", model: "gpt-6-luna" }]) {
            const res = await request(app).patch("/chat/chat-1").set("Authorization", "Bearer test").send(body);
            expect(res.status).toBe(403);
        }
        expect(chatWrites("update")).toEqual([]);
    });

    it("refuses a project editor rename even when they created the chat", async () => {
        mockedCreate.mockImplementation(() => makeRbacDb("member", "u1") as never);
        const res = await request(app).patch("/chat/chat-1").set("Authorization", "Bearer test").send({ title: "Changed" });
        expect(res.status).toBe(403);
        expect(chatWrites("update")).toEqual([]);
    });

    it.each(["viewer", "editor"] as const)("lets a directly shared %s leave only their own grant", async (role) => {
        mockedCreate.mockImplementation(() => makeRbacDb(null, "colleague-1", {
            chat: { project_id: null, org_id: null }, chatGrantRole: role,
        }) as never);
        const res = await request(app).post("/chat/chat-1/leave").set("Authorization", "Bearer test")
            .send({ email: "victim@example.com", userId: "someone-else" });
        expect(res.status).toBe(204);
        expect(rbacWrites).toEqual([expect.objectContaining({
            table: "chat_access_grants", op: "delete", filters: [
                { column: "chat_id", value: "chat-1" }, { column: "email", value: "u1@test.local" },
            ],
        })]);
    });

    it("serves direct-recipient Leave availability in both list and detail responses", async () => {
        const db = makeRbacDb(null, "colleague-1", {
            chat: { project_id: null, org_id: null }, chatGrantRole: "viewer",
        });
        db.rpc.mockResolvedValue({ data: [
            { id: "chat-1", project_id: null, access_role: "viewer" },
            { id: "project-chat", project_id: "p1", access_role: "editor" },
        ], error: null } as never);
        mockedCreate.mockImplementation(() => db as never);
        const list = await request(app).get("/chat").set("Authorization", "Bearer test");
        expect(list.status).toBe(200);
        expect(list.body).toMatchObject([
            { id: "chat-1", can_leave: true }, { id: "project-chat", can_leave: false },
        ]);
        const detail = await request(app).get("/chat/chat-1").set("Authorization", "Bearer test");
        expect(detail.status).toBe(200);
        expect(detail.body.chat.can_leave).toBe(true);
    });

    it("refuses leaving a project chat without removing membership or grants", async () => {
        mockedCreate.mockImplementation(() => makeRbacDb("member") as never);
        const res = await request(app).post("/chat/chat-1/leave").set("Authorization", "Bearer test");
        expect(res.status).toBe(409);
        expect(res.body.code).toBe("access_inherited");
        expect(rbacWrites).toEqual([]);
    });

    it.each([true, false])("refuses an owner leaving (creator=%s)", async (isCreator) => {
        mockedCreate.mockImplementation(() => makeRbacDb(null, isCreator ? "u1" : "colleague-1", {
            chat: { project_id: null, org_id: null }, chatGrantRole: "owner",
        }) as never);
        const res = await request(app).post("/chat/chat-1/leave").set("Authorization", "Bearer test");
        expect(res.status).toBe(403);
        expect(rbacWrites).toEqual([]);
    });

    it("does not disclose an inaccessible chat when leaving", async () => {
        mockedCreate.mockImplementation(() => makeRbacDb(null, "colleague-1", { chat: { project_id: null, org_id: null } }) as never);
        const res = await request(app).post("/chat/chat-1/leave").set("Authorization", "Bearer test");
        expect(res.status).toBe(404);
        expect(rbacWrites).toEqual([]);
    });

    it("lets a project owner rename a colleague's chat", async () => {
        mockedCreate.mockImplementation(() => makeRbacDb("owner") as never);

        const res = await request(app)
            .patch("/chat/chat-1")
            .set("Authorization", "Bearer test")
            .send({ title: "  Renamed  " });

        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ id: "chat-1", title: "Renamed" });
        const [update] = chatWrites("update");
        expect(update?.value).toEqual({ title: "Renamed" });
        // Scoped by chat id ALONE. With the old `.eq("user_id", userId)`
        // filter still in place this write would match zero rows and the
        // admin's rename would silently vanish.
        expect(update?.filters).toEqual([{ column: "id", value: "chat-1" }]);
    });

    it("reports a failed rename as a server error, not as a missing chat", async () => {
        // Authorization already passed, so the row is there and the caller
        // may write it: a database failure at this point is ours. Answering
        // "404 Chat not found" would tell the client the thread is gone and
        // have it drop the chat from the sidebar over a transient outage.
        mockedCreate.mockImplementation(
            () =>
                makeRbacDb("owner", "colleague-1", {
                    chatWriteError: "connection terminated unexpectedly",
                }) as never,
        );

        const res = await request(app)
            .patch("/chat/chat-1")
            .set("Authorization", "Bearer test")
            .send({ title: "Renamed" });

        expect(res.status).toBe(500);
        expect(res.body.detail).not.toBe("Chat not found");
        // Never the raw driver message — sendInternalError redacts.
    expect(JSON.stringify(res.body)).not.toContain("connection terminated");
    });

    it("403s a project viewer renaming a colleague's chat", async () => {
        mockedCreate.mockImplementation(
            () =>
                makeRbacDb(null, "colleague-1", {
                    grantRole: "viewer",
                    project: { org_id: null },
                    chat: { org_id: null },
                }) as never,
        );

        const res = await request(app)
            .patch("/chat/chat-1")
            .set("Authorization", "Bearer test")
            .send({ title: "Renamed" });

        expect(res.status).toBe(403);
        expect(res.body.detail).toBe(
            "You do not have permission to modify this chat",
        );
        expect(chatWrites("update")).toEqual([]);
    });

    it("lets an owner assign a normalized direct role grant", async () => {
        mockedCreate.mockImplementation(
            () =>
                makeRbacDb(null, "u1", {
                    chat: { project_id: null, org_id: null },
                    profiles: [
                        {
                            user_id: "u1",
                            email: "u1@test.local",
                            display_name: "Current user",
                        },
                        {
                            user_id: "mate",
                            email: "mate@example.com",
                            display_name: "Mate",
                        },
                    ],
                    chatGrants: [
                        {
                            id: "cg-mate",
                            chat_id: "chat-1",
                            email: "mate@example.com",
                            role: "viewer",
                            created_by: "u1",
                            created_at: "2026-09-02T00:00:00Z",
                            updated_at: "2026-09-02T00:00:00Z",
                        },
                    ],
                }) as never,
        );

        const res = await request(app)
            .post("/chat/chat-1/access")
            .set("Authorization", "Bearer test")
            .send({ email: " Mate@Example.com ", role: "viewer" });

        expect(res.status).toBe(201);
        expect(res.body).toMatchObject({
            email: "mate@example.com",
            role: "viewer",
        });
    });

    // The route needs exactly one fact about the creator: their email address,
    // so a grant is never handed to the person who already owns the chat. It
    // used to get that by reading EVERY user_profiles row in the deployment
    // into two maps and then looking up a single entry. On a firm-sized
    // deployment that is the whole address book crossing the wire on every
    // share click, and it is the only profile read in the file that carries
    // no predicate at all — which is what makes it visible to this test.
    it("reads the creator's profile row by id instead of scanning every profile", async () => {
        const profileQueries: {
            eq: { mock: { calls: unknown[][] } };
            in: { mock: { calls: unknown[][] } };
        }[] = [];
        mockedCreate.mockImplementation(() => {
            const db = makeRbacDb(null, "u1", {
                chat: { project_id: null, org_id: null },
                profiles: [
                    {
                        user_id: "u1",
                        email: "u1@test.local",
                        display_name: "Current user",
                    },
                    {
                        user_id: "mate",
                        email: "mate@example.com",
                        display_name: "Mate",
                    },
                ],
                chatGrants: [
                    {
                        id: "cg-mate",
                        chat_id: "chat-1",
                        email: "mate@example.com",
                        role: "viewer",
                        created_by: "u1",
                        created_at: "2026-09-02T00:00:00Z",
                        updated_at: "2026-09-02T00:00:00Z",
                    },
                ],
            });
            const originalFrom = db.from;
            db.from = vi.fn((table: string) => {
                const query = originalFrom(table);
                if (table === "user_profiles")
                    profileQueries.push(
                        query as unknown as (typeof profileQueries)[number],
                    );
                return query;
            }) as never;
            return db as never;
        });

        const res = await request(app)
            .post("/chat/chat-1/access")
            .set("Authorization", "Bearer test")
            .send({ email: "mate@example.com", role: "viewer" });

        // The grant still lands: this is about HOW the creator was resolved,
        // not about refusing the request.
        expect(res.status).toBe(201);

        const narrowedBy = profileQueries.map((query) => [
            ...query.eq.mock.calls.map((call) => call[0] as string),
            ...query.in.mock.calls.map((call) => call[0] as string),
        ]);
        expect(narrowedBy.length).toBeGreaterThan(0);
        // No read of the profile table may go out without a predicate.
        expect(
            narrowedBy.filter((columns) => columns.length === 0),
            "a user_profiles read went out with no eq/in predicate: that is a full-table scan",
        ).toEqual([]);
        // And the creator is fetched by the id the chat already carries,
        // rather than by reading everyone and filtering in Node.
        expect(
            narrowedBy.some((columns) => columns.includes("user_id")),
            "the creator's profile was never read by user_id",
        ).toBe(true);
    });

    it("400s when a direct grant targets an unknown user", async () => {
        mockedCreate.mockImplementation(
            () =>
                makeRbacDb(null, "u1", {
                    chat: { project_id: null, org_id: null },
                    profiles: [
                        {
                            user_id: "u1",
                            email: "u1@test.local",
                            display_name: "Current user",
                        },
                    ],
                }) as never,
        );

        const res = await request(app)
            .post("/chat/chat-1/access")
            .set("Authorization", "Bearer test")
            .send({ email: "future@example.com", role: "viewer" });

        expect(res.status).toBe(400);
        expect(res.body.detail).toBe(
            "future@example.com does not belong to a Mike user.",
        );
    });

    // The creator's email now comes from one filtered row instead of a scan
    // of every profile in the deployment; this pins that the row it reads is
    // still the right one, since the "creator already has access" refusal is
    // the only thing that email decides.
    it("400s when a grant targets the chat creator's own email", async () => {
        mockedCreate.mockImplementation(
            () =>
                makeRbacDb(null, "colleague-1", {
                    chat: { project_id: null, org_id: null },
                    chatGrantRole: "owner",
                    profiles: [
                        {
                            user_id: "decoy",
                            email: "decoy@example.com",
                            display_name: "Decoy",
                        },
                        {
                            user_id: "colleague-1",
                            email: "colleague@example.com",
                            display_name: "Creator",
                        },
                    ],
                }) as never,
        );

        const res = await request(app)
            .post("/chat/chat-1/access")
            .set("Authorization", "Bearer test")
            .send({ email: "Colleague@Example.com", role: "viewer" });

        expect(res.status).toBe(400);
        expect(res.body.detail).toBe(
            "The chat creator already has owner access",
        );
    });

    it("500s when the creator's profile read fails, without writing a grant", async () => {
        // A FAILED READ IS NOT "the creator has no email". Swallowing the
        // error sent `creatorEmail: null` into upsertContentGrant — and that
        // email is the only thing standing between the creator and a guest
        // grant on their own chat. So a transient database fault quietly
        // created exactly the row the check exists to prevent.
        const grantWrites: string[] = [];
        mockedCreate.mockImplementation(() => {
            const db = makeRbacDb(null, "colleague-1", {
                chat: { project_id: null, org_id: null },
                chatGrantRole: "owner",
                profiles: [
                    {
                        user_id: "colleague-1",
                        email: "colleague@example.com",
                        display_name: "Creator",
                    },
                ],
            });
            const originalFrom = db.from;
            db.from = vi.fn((table: string) => {
                if (table === "user_profiles") {
                    // ONLY the creator lookup fails — it is the read keyed by
                    // `user_id`. Every other profile read (the one that
                    // resolves the RECIPIENT's account) still works, so the
                    // request cannot fall into a 500 for some other reason.
                    const profiles = [
                        {
                            user_id: "colleague-1",
                            email: "colleague@example.com",
                            display_name: "Creator",
                        },
                        {
                            user_id: "mate",
                            email: "mate@example.com",
                            display_name: "Mate",
                        },
                    ];
                    const filters: Record<string, unknown> = {};
                    const q: Record<string, unknown> = {};
                    for (const method of ["select", "is", "order", "limit"])
                        q[method] = () => q;
                    q.eq = (column: string, value: unknown) => {
                        filters[column] = value;
                        return q;
                    };
                    q.in = (column: string, values: unknown[]) => {
                        filters[column] = values;
                        return q;
                    };
                    const settle = () =>
                        "user_id" in filters
                            ? {
                                  data: null,
                                  error: { message: "connection reset" },
                              }
                            : {
                                  data: profiles.filter((row) =>
                                      Object.entries(filters).every(
                                          ([column, value]) =>
                                              Array.isArray(value)
                                                  ? value.includes(
                                                        row[
                                                            column as keyof typeof row
                                                        ],
                                                    )
                                                  : row[
                                                        column as keyof typeof row
                                                    ] === value,
                                      ),
                                  ),
                                  error: null,
                              };
                    q.maybeSingle = () => {
                        const { data, error } = settle();
                        return Promise.resolve({
                            data: data?.[0] ?? null,
                            error,
                        });
                    };
                    q.single = q.maybeSingle;
                    q.then = (resolve: (v: unknown) => unknown) =>
                        Promise.resolve(settle()).then(resolve);
                    return q;
                }
                const query = originalFrom(table) as Record<string, unknown>;
                if (table === "chat_access_grants")
                    for (const method of ["upsert", "insert"] as const) {
                        const original = query[method] as (
                            ...args: unknown[]
                        ) => unknown;
                        query[method] = (...args: unknown[]) => {
                            grantWrites.push(method);
                            return original(...args);
                        };
                    }
                return query;
            }) as never;
            return db as never;
        });

        const res = await request(app)
            .post("/chat/chat-1/access")
            .set("Authorization", "Bearer test")
            .send({ email: "mate@example.com", role: "viewer" });

        expect.soft(res.status).toBe(500);
        expect.soft(res.body.detail).toBe(
            "Something went wrong. Please try again.",
        );
        // The internal message never reaches the client...
        expect.soft(JSON.stringify(res.body)).not.toContain("connection reset");
        // ...and nothing was written.
        expect.soft(grantWrites).toEqual([]);
    });

    it("403s a directly granted member trying to manage grants", async () => {
        mockedCreate.mockImplementation(
            () =>
                makeRbacDb(null, "colleague-1", {
                    chat: { project_id: null, org_id: null },
                    chatGrantRole: "editor",
                }) as never,
        );

        const res = await request(app)
            .post("/chat/chat-1/access")
            .set("Authorization", "Bearer test")
            .send({ email: "mate@example.com", role: "editor" });

        expect(res.status).toBe(403);
        expect(res.body.detail).toBe(
            "Only a chat owner can change who has access.",
        );
    });

    it("400s when sharing a chat with yourself", async () => {
        mockedCreate.mockImplementation(
            () =>
                makeRbacDb(null, "u1", {
                    chat: { project_id: null, org_id: null },
                }) as never,
        );

        const res = await request(app)
            .post("/chat/chat-1/access")
            .set("Authorization", "Bearer test")
            .send({ email: "U1@Test.Local", role: "editor" });

        expect(res.status).toBe(400);
        expect(res.body.detail).toBe("You cannot share a chat with yourself.");
    });

    it("400s when the grant role is invalid", async () => {
        mockedCreate.mockImplementation(
            () =>
                makeRbacDb(null, "u1", {
                    chat: { project_id: null, org_id: null },
                }) as never,
        );

        const res = await request(app)
            .post("/chat/chat-1/access")
            .set("Authorization", "Bearer test")
            .send({ email: "ghost@example.com", role: "manager" });

        expect(res.status).toBe(400);
    expect(res.body.detail).toBe("role must be owner, editor or viewer");
    });

    it("lets the chat's creator delete their chat (204)", async () => {
        mockedCreate.mockImplementation(
            () =>
                makeRbacDb(null, "u1", {
                    chat: { project_id: null, org_id: null },
                }) as never,
        );

        const res = await request(app)
            .delete("/chat/chat-1")
            .set("Authorization", "Bearer test");

        expect(res.status).toBe(204);
        expect(chatWrites("delete")[0]?.filters).toEqual([
            { column: "id", value: "chat-1" },
        ]);
    });

    it("lets an editor delete their own project chat", async () => {
        mockedCreate.mockImplementation(() => makeRbacDb("member", "u1") as never);
        const res = await request(app).delete("/chat/chat-1").set("Authorization", "Bearer test");
        expect(res.status).toBe(204);
    });

    it("403s an org member deleting a colleague's chat", async () => {
        // container.delete is the admin rung: a member may write in the chat
        // and rename it, but erasing a colleague's container is not theirs.
        mockedCreate.mockImplementation(() => makeRbacDb("member") as never);

        const res = await request(app)
            .delete("/chat/chat-1")
            .set("Authorization", "Bearer test");

        expect(res.status).toBe(403);
        expect(res.body.detail).toBe(
            "You do not have permission to delete this chat",
        );
        expect(chatWrites("delete")).toEqual([]);
    });

    it("lets an organization owner delete a colleague's chat in the org's project", async () => {
        // The other side of that rung: an organization owner is Owner of
        // every project in it, and someone who could delete the whole
        // project outright is not meaningfully restrained from deleting one
        // chat inside it.
        mockedCreate.mockImplementation(() => makeRbacDb("owner") as never);

        const res = await request(app)
            .delete("/chat/chat-1")
            .set("Authorization", "Bearer test");

        expect(res.status).toBe(204);
        expect(chatWrites("delete")[0]?.filters).toEqual([
            { column: "id", value: "chat-1" },
        ]);
    });

    it("403s an org admin deleting a colleague's chat, like any other editor", async () => {
        // Administering the organization gives no standing on its content:
        // on a public project an admin is an Editor, and deleting another
        // person's chat is an Owner's call.
        mockedCreate.mockImplementation(() => makeRbacDb("admin") as never);

        const res = await request(app)
            .delete("/chat/chat-1")
            .set("Authorization", "Bearer test");

        expect(res.status).toBe(403);
        expect(chatWrites("delete")).toEqual([]);
    });

    it("404s a member reaching for a chat in a private project they were not given", async () => {
        // Private by default: the chat inherits the project's verdict, and
        // membership of the organization is no longer one.
        for (const role of ["admin", "member"] as const) {
            mockedCreate.mockImplementation(
                () =>
                    makeRbacDb(role, "colleague-1", {
                        project: { visibility: "private" },
                    }) as never,
            );
            const res = await request(app)
                .get("/chat/chat-1")
                .set("Authorization", "Bearer test");
            expect(res.status).toBe(404);
        }
    });

    it("404s a delete from someone with no access at all", async () => {
        mockedCreate.mockImplementation(() => makeRbacDb(null) as never);

        const res = await request(app)
            .delete("/chat/chat-1")
            .set("Authorization", "Bearer test");

        expect(res.status).toBe(404);
        expect(res.body.detail).toBe("Chat not found");
        expect(chatWrites("delete")).toEqual([]);
    });

    it("reports the caller's derived role on GET /chat/:chatId", async () => {
        mockedCreate.mockImplementation(
            () =>
                makeRbacDb(null, "colleague-1", {
                    grantRole: "viewer",
                    project: { org_id: null },
                    chat: { org_id: null },
                }) as never,
        );

        const viewer = await request(app)
            .get("/chat/chat-1")
            .set("Authorization", "Bearer test");

        expect(viewer.status).toBe(200);
        expect(viewer.body.access_role).toBe("viewer");
        expect(viewer.body.is_owner).toBe(false);
        expect(viewer.body.messages).toEqual([]);

        mockedCreate.mockImplementation(() => makeRbacDb("member") as never);

        const member = await request(app)
            .get("/chat/chat-1")
            .set("Authorization", "Bearer test");

        expect(member.status).toBe(200);
        expect(member.body.access_role).toBe("editor");
        expect(member.body.is_owner).toBe(false);

        mockedCreate.mockImplementation(
            () =>
                makeRbacDb(null, "u1", {
                    chat: { project_id: null, org_id: null },
                }) as never,
        );

        const creator = await request(app)
            .get("/chat/chat-1")
            .set("Authorization", "Bearer test");

        expect(creator.status).toBe(200);
        // The creator is always Owner; is_owner separately records provenance.
        expect(creator.body.access_role).toBe("owner");
        expect(creator.body.is_owner).toBe(true);
    });

    it("returns the creator and direct-grant roster from GET /chat/:chatId/people", async () => {
        const photo = "data:image/png;base64,iVBORw0KGgo=";
        mockedCreate.mockImplementation(
            () =>
                makeRbacDb(null, "colleague-1", {
                    chat: { project_id: null, org_id: null },
                    chatGrants: [
                        {
                            id: "cg-current",
                            chat_id: "chat-1",
                            email: "u1@test.local",
                            role: "editor",
                            created_by: "colleague-1",
                            created_at: "2026-09-02T00:00:00Z",
                            updated_at: "2026-09-02T00:00:00Z",
                        },
                        {
                            id: "cg-mate",
                            chat_id: "chat-1",
                            email: "mate@example.com",
                            role: "viewer",
                            created_by: "colleague-1",
                            created_at: "2026-09-02T00:00:00Z",
                            updated_at: "2026-09-02T00:00:00Z",
                        },
                    ],
                    profiles: [
                        {
                            user_id: "u1",
                            email: "u1@test.local",
                            display_name: "Current User",
                            profile_photo: photo,
                        },
                        {
                            user_id: "colleague-1",
                            email: "colleague@example.com",
                            display_name: "Colleague One",
                            profile_photo: photo,
                        },
                        {
                            user_id: "mate-1",
                            email: "mate@example.com",
                            display_name: "Mate",
                        },
                    ],
                }) as never,
        );

        const res = await request(app)
            .get("/chat/chat-1/people")
            .set("Authorization", "Bearer test");

        expect(res.status).toBe(200);
        expect(res.body.owner).toEqual({
            user_id: "colleague-1",
            email: "colleague@example.com",
            display_name: "Colleague One",
            profile_photo: photo,
            role: "owner",
        });
        expect(res.body.members).toEqual([
            {
                user_id: "u1",
                email: "u1@test.local",
                display_name: "Current User",
                profile_photo: photo,
                role: "editor",
            },
            {
                user_id: "mate-1",
                email: "mate@example.com",
                display_name: "Mate",
                profile_photo: null,
                role: "viewer",
            },
        ]);
    });

    it("404s the people roster for a caller with no access", async () => {
        mockedCreate.mockImplementation(() => makeRbacDb(null) as never);

        const res = await request(app)
            .get("/chat/chat-1/people")
            .set("Authorization", "Bearer test");

        expect(res.status).toBe(404);
        expect(res.body.detail).toBe("Chat not found");
    });

    it("passes the caller's normalized email to get_chats_overview", async () => {
        // The RPC's direct-grant arm compares against a lowercased email.
        mockedCreate.mockImplementation(() => makeRbacDb("member") as never);

        const res = await request(app)
            .get("/chat")
            .set("Authorization", "Bearer test");

        expect(res.status).toBe(200);
        expect(rbacRpcCalls).toEqual([
            {
                fn: "get_chats_overview",
                args: {
                    p_user_id: "u1",
                    p_user_email: "u1@test.local",
                    p_limit: null,
                    p_offset: 0,
                    p_before_updated_at: null,
                    p_before_id: null,
                },
            },
        ]);
    });

    it("passes a validated activity cursor to get_chats_overview", async () => {
        mockedCreate.mockImplementation(() => makeRbacDb("member") as never);

        const res = await request(app)
            .get(
                "/chat?before_updated_at=2026-09-21T12%3A00%3A00.000Z&before_id=6f783e59-35c4-4ddc-896a-94aa4d05a768",
            )
            .set("Authorization", "Bearer test");

        expect(res.status).toBe(200);
        expect(rbacRpcCalls[0]?.args).toMatchObject({
            p_before_updated_at: "2026-09-21T12:00:00.000Z",
            p_before_id: "6f783e59-35c4-4ddc-896a-94aa4d05a768",
        });
    });

    it("rejects incomplete or malformed activity cursors", async () => {
        mockedCreate.mockImplementation(() => makeRbacDb("member") as never);

        const incomplete = await request(app)
            .get("/chat?before_updated_at=2026-09-21T12%3A00%3A00.000Z")
            .set("Authorization", "Bearer test");
        const malformed = await request(app)
            .get("/chat?before_updated_at=not-a-date&before_id=not-a-uuid")
            .set("Authorization", "Bearer test");

        expect(incomplete.status).toBe(400);
        expect(malformed.status).toBe(400);
        expect(rbacRpcCalls).toHaveLength(0);
    });

    describe("a standalone chat directly granted to the caller", () => {
        // No project at all — access exists only through the chat grant. The
        // member tier may read and write the
        // content, but never re-share or delete the container.
        const directShare = () =>
            makeRbacDb(null, "colleague-1", {
                chat: {
                    project_id: null,
                    org_id: null,
                },
                chatGrantRole: "editor",
            }) as never;

        it("reads as a member", async () => {
            mockedCreate.mockImplementation(directShare);

            const res = await request(app)
                .get("/chat/chat-1")
                .set("Authorization", "Bearer test");

            expect(res.status).toBe(200);
            expect(res.body.access_role).toBe("editor");
            expect(res.body.is_owner).toBe(false);
        });

        it("marks a collaborator's generated turn as shared memory context", async () => {
            mockedCreate.mockImplementation(directShare);

            const res = await request(app)
                .post("/chat")
                .set("Authorization", "Bearer test")
                .send({ ...VALID_BODY, chat_id: "chat-1" });

            expect(res.status).toBe(200);
            expect(runLLMStream).toHaveBeenCalledWith(
                expect.objectContaining({ memorySharedAudience: true }),
            );
        });

        it("may not delete the chat (container.delete)", async () => {
            mockedCreate.mockImplementation(directShare);

            const res = await request(app)
                .delete("/chat/chat-1")
                .set("Authorization", "Bearer test");

            expect(res.status).toBe(403);
            expect(res.body.detail).toBe(
                "You do not have permission to delete this chat",
            );
            expect(chatWrites("delete")).toEqual([]);
        });
    });
});


/**
 * Server-owned turns. The generation is a run registered in
 * lib/assistantTurnRuns: it survives the requesting socket closing, any
 * response can attach to it (a reload, a second tab) and replay from a
 * sequence number, and only the Stop endpoint aborts it.
 */
describe("server-owned turns: resume, stop, concurrency", () => {
    type StreamParams = { write: (s: string) => void; signal?: AbortSignal };
    const emitFrom = (params: StreamParams) => (frame: object) =>
        params.write(`data: ${JSON.stringify(frame)}\n\n`);
    const records = (text: string) =>
        text.split("\n\n").filter((record) => record.includes("data: "));

    beforeEach(() => {
        vi.clearAllMocks();
        runLLMStream.mockReset();
        dbInserts.length = 0;
        dbUpdates.length = 0;
        dbRpcCalls.length = 0;
        // GET /chat/:chatId reads rows through this list.
        dbControl.assistantMessageRows = [];
        resetAssistantTurnRunsForTests();
    });

    /** A generation the test releases by hand. */
    function heldGeneration() {
        const held = {
            release: () => {},
            started: new Promise<StreamParams>((resolve) => {
                runLLMStream.mockImplementation(async (params: unknown) => {
                    const p = params as StreamParams;
                    resolve(p);
                    emitFrom(p)({ type: "content_delta", text: "First" });
                    await new Promise<void>((done) => {
                        held.release = done;
                    });
                    emitFrom(p)({ type: "content_delta", text: " second" });
                    return {
                        fullText: "First second",
                        events: [{ type: "content", text: "First second" }],
                        citations: [],
                    };
                });
            }),
        };
        return held;
    }

    it("keeps generating after the requesting socket closes, and a reload attaches from where it left off", async () => {
        const held = heldGeneration();
        const first = request(app)
            .post("/chat")
            .set("Authorization", "Bearer test")
            .send(VALID_BODY);
        const firstSettled = first.then(
            () => "ended",
            () => "aborted",
        );
        const params = await held.started;

        // The refresh: the caller's socket goes away mid-answer.
        first.abort();
        expect(await firstSettled).toBe("aborted");
        expect(params.signal?.aborted).toBe(false);

        // What a reloaded page sees: the transcript plus the live turn.
        const loaded = await request(app)
            .get("/chat/chat-1")
            .set("Authorization", "Bearer test");
        expect(loaded.status).toBe(200);
        const turnId = findAssistantReservation()?.value as { id: string };
        // chat_id (1) and the first delta (2) are out; the generated title
        // frame lands whenever its mocked call resolves.
        expect(loaded.body.active_turn).toMatchObject({
            id: turnId.id,
            assistant_message_id: turnId.id,
        });
        expect(loaded.body.active_turn.seq).toBeGreaterThanOrEqual(2);

        // Attach from the second frame: the replay skips chat_id, then the
        // live tail arrives once the generation is released.
        const tail = request(app)
            .get(`/chat/chat-1/turn/${turnId.id}/stream?from=2`)
            .set("Authorization", "Bearer test");
        setTimeout(() => held.release(), 30);
        const resumed = await tail;
        expect(resumed.status).toBe(200);
        expect(resumed.headers["content-type"]).toContain("text/event-stream");
        const lines = records(resumed.text);
        expect(lines[0]).toBe('id: 2\ndata: {"type":"content_delta","text":"First"}');
        const second = lines.findIndex((line) => line.includes('"text":" second"'));
        expect(second).toBeGreaterThan(0);
        expect(lines[second]).toMatch(/^id: \d+\ndata: /);
        expect(resumed.text).toContain("data: [DONE]");
        expect(resumed.text).not.toContain('"type":"chat_id"');

        // The whole answer was stored: nothing was cancelled.
        expect(findAssistantUpdate()?.value).toMatchObject({
            content: [{ type: "content", text: "First second" }],
        });
        const after = await request(app)
            .get("/chat/chat-1")
            .set("Authorization", "Bearer test");
        expect(after.body.active_turn).toBeNull();
    });

    it("refuses a second turn while one is generating into the chat", async () => {
        const held = heldGeneration();
        const first = request(app)
            .post("/chat")
            .set("Authorization", "Bearer test")
            .send({ ...VALID_BODY, chat_id: "chat-1" });
        const firstDone = first.then((res) => res);
        await held.started;
        const second = await request(app)
            .post("/chat")
            .set("Authorization", "Bearer test")
            .send({ ...VALID_BODY, chat_id: "chat-1" });
        expect(second.status).toBe(409);
        expect(second.body).toEqual({
            code: "turn_in_progress",
            detail: "A response is already being generated for this chat.",
        });
        expect(dbInserts.filter(entry => entry.table === "chat_messages" &&
            (entry.value as { role?: string }).role === "user")).toHaveLength(1);
        held.release();
        expect((await firstDone).text).toContain("data: [DONE]");
        expect(runLLMStream).toHaveBeenCalledTimes(1);
    });

    describe("a stop while the finished answer is being saved", () => {
        const answer = {
            fullText: "Done",
            events: [{ type: "content", text: "Done" }],
            citations: [],
        };
        const appends = () =>
            dbRpcCalls.filter(({ name }) => name.startsWith("append_chat_"));
        const occurrences = (text: string, needle: string) =>
            text.split(needle).length - 1;
        let releaseSave: () => void = () => {};

        beforeEach(() => {
            dbControl.terminalUpdateAttempts = 0;
            dbControl.terminalUpdateFailures = 0;
            dbControl.terminalUpdateGate = new Promise<void>((resolve) => {
                releaseSave = resolve;
            });
            runLLMStream.mockResolvedValue(answer);
        });

        afterEach(() => {
            releaseSave();
            dbControl.terminalUpdateGate = null;
            dbControl.appendEventsGate = null;
            vi.useRealTimers();
        });

        /** Starts a turn and waits until its answer is being saved. */
        async function turnInSave() {
            const response = request(app)
                .post("/chat")
                .set("Authorization", "Bearer test")
                .send(VALID_BODY)
                .then((res) => res);
            await vi.waitFor(() => {
                expect(dbControl.terminalUpdateAttempts).toBe(1);
            });
            const id = (findAssistantReservation()?.value as { id: string }).id;
            return { response, id };
        }

        it.each([
            ["user", { type: "content", text: "Cancelled by user." }, '"type":"cancelled"'],
            ["idle", { type: "error", safe_to_display: true }, '"type":"error"'],
        ] as const)(
            "ends the turn as stopped (%s) and marks the saved answer, without consolidating memory",
            async (reason, label, outcome) => {
                const { getAssistantTurnRun } =
                    await import("../../lib/assistantTurnRuns.js");
                const { response, id } = await turnInSave();

                getAssistantTurnRun(id)!.stop(reason);
                releaseSave();
                const text = (await response).text;

                expect(text).toContain(outcome);
                expect(occurrences(text, "data: [DONE]")).toBe(1);
                // Saved once as the finished answer, then marked as stopped.
                expect(
                    dbUpdates.filter(({ table }) => table === "chat_messages"),
                ).toHaveLength(1);
                expect(appends()).toEqual([
                    {
                        name: "append_chat_assistant_events",
                        args: expect.objectContaining({
                            p_message_id: id,
                            p_events: [expect.objectContaining(label)],
                            p_citations: [],
                        }),
                    },
                ]);
                expect(scheduleMemoryConsolidation).not.toHaveBeenCalled();
            },
        );

        it("audits a document the stopped turn edited once, with the turn marked cancelled", async () => {
            const { getAssistantTurnRun } =
                await import("../../lib/assistantTurnRuns.js");
            runLLMStream.mockResolvedValue({
                ...answer,
                events: [
                    {
                        type: "doc_edited",
                        filename: "Lease.docx",
                        document_id: "doc-1",
                        version_id: "ver-2",
                        version_number: 2,
                        download_url: "",
                        annotations: [],
                    },
                    ...answer.events,
                ],
            });
            const { response, id } = await turnInSave();

            getAssistantTurnRun(id)!.stop();
            releaseSave();
            expect((await response).text).toContain('"type":"cancelled"');

            const jobs = dbInserts.filter(({ table }) => table === "db_jobs");
            expect(jobs).toHaveLength(1);
            const { base, events } = (
                jobs[0].value as { payload: { base: ChatTurnAuditBase; events: unknown[] } }
            ).payload;
            expect(chatTurnAuditEvents(base, events)).toEqual([
                expect.objectContaining({ action: "chat.message", status: "cancelled" }),
                expect.objectContaining({ action: "document.edited", documentId: "doc-1" }),
            ]);
        });

        it("ends a turn stopped during a save that then fails as stopped, not as a save error", async () => {
            const { getAssistantTurnRun } =
                await import("../../lib/assistantTurnRuns.js");
            // The answer's three save attempts fail; the stop path's save succeeds.
            dbControl.terminalUpdateFailures = 3;
            const { response, id } = await turnInSave();

            getAssistantTurnRun(id)!.stop();
            releaseSave();
            const text = (await response).text;

            expect(text).toContain('"type":"cancelled"');
            expect(text).not.toContain("could not be saved");
            expect(
                dbUpdates.filter(({ table }) => table === "chat_messages").at(-1)?.value,
            ).toMatchObject({
                content: [
                    { type: "content", text: "Done" },
                    { type: "content", text: "Cancelled by user." },
                ],
            });
            expect(scheduleMemoryConsolidation).not.toHaveBeenCalled();
        });

        it("gives a turn stopped during its save no fallback title", async () => {
            const { generateAssistantChatTitle } =
                await import("../../modules/chat/chat.title.js");
            // The title is still generating, so only the fallback could name it.
            vi.mocked(generateAssistantChatTitle).mockImplementationOnce(
                () => new Promise<string>(() => {}),
            );
            const { getAssistantTurnRun } =
                await import("../../lib/assistantTurnRuns.js");
            const { response, id } = await turnInSave();

            getAssistantTurnRun(id)!.stop();
            releaseSave();
            expect((await response).text).toContain('"type":"cancelled"');
            expect(
                dbUpdates.filter(({ table }) => table === "chats"),
            ).toEqual([]);
        });

        it("adds only the stop label to a continuation whose answer was already appended", async () => {
            const { getAssistantTurnRun, getActiveAssistantTurn } =
                await import("../../lib/assistantTurnRuns.js");
            dbControl.assistantMessageRows = [
                {
                    id: "assistant-real",
                    chat_id: "chat-1",
                    role: "assistant",
                    content: [
                        {
                            type: "ask_inputs",
                            event_id: "ask-1",
                            items: [
                                {
                                    id: "choice-1",
                                    kind: "choice",
                                    question: "Continue?",
                                    options: [{ value: "Yes" }, { value: "No" }],
                                    allow_other: false,
                                    other_label: "Other",
                                },
                            ],
                        },
                    ],
                    citations: null,
                    author_user_id: "u1",
                    created_at: "2026-01-01T00:00:00Z",
                },
            ];
            dbControl.appendEventsGate = new Promise<void>((resolve) => {
                releaseSave = resolve;
            });
            const eventAppends = () =>
                appends().filter(({ name }) => name === "append_chat_assistant_events");

            const response = request(app)
                .post("/chat")
                .set("Authorization", "Bearer test")
                .send({
                    ...VALID_BODY,
                    chat_id: "chat-1",
                    ask_inputs_response: {
                        assistant_message_id: "assistant-real",
                        ask_event_id: "ask-1",
                        responses: [
                            {
                                id: "choice-1",
                                kind: "choice",
                                question: "Continue?",
                                answer: "Yes",
                            },
                        ],
                    },
                })
                .then((res) => res);
            await vi.waitFor(() => {
                expect(eventAppends()).toHaveLength(1);
            });
            getAssistantTurnRun(getActiveAssistantTurn("chat-1")!.id)!.stop();
            releaseSave();
            const text = (await response).text;

            expect(text).toContain('"type":"cancelled"');
            // The answer is appended once; the stop adds only its label.
            expect(eventAppends().map(({ args }) => (args as { p_events: unknown }).p_events)).toEqual([
                [{ type: "content", text: "Done" }],
                [{ type: "content", text: "Cancelled by user." }],
            ]);
            expect(dbControl.assistantMessageRows?.[0].content).toEqual([
                expect.objectContaining({ type: "ask_inputs" }),
                expect.objectContaining({ type: "ask_inputs_response" }),
                { type: "content", text: "Done" },
                { type: "content", text: "Cancelled by user." },
            ]);
            expect(scheduleMemoryConsolidation).not.toHaveBeenCalled();
        });

        it("stores an answer whose save outlasts the stop grace as stopped, as its readers were told", async () => {
            const { getAssistantTurnRun } =
                await import("../../lib/assistantTurnRuns.js");
            const { deadlineMessage, STOPPED_RUN_GRACE_MS } =
                await import("../../lib/streamRuns.js");
            const { response, id } = await turnInSave();

            vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
            getAssistantTurnRun(id)!.stop("idle");
            await vi.advanceTimersByTimeAsync(STOPPED_RUN_GRACE_MS);
            const text = (await response).text;

            // Readers got the deadline from the registry while the save hung.
            expect(occurrences(text, '"type":"error"')).toBe(1);
            expect(text).toContain(JSON.stringify(deadlineMessage("idle")));
            expect(occurrences(text, "data: [DONE]")).toBe(1);
            expect(appends()).toEqual([]);

            releaseSave();
            await vi.waitFor(() => {
                expect(appends()).toHaveLength(1);
            });
            expect(appends()[0].args).toMatchObject({
                p_message_id: id,
                p_events: [
                    {
                        type: "error",
                        message: deadlineMessage("idle"),
                        safe_to_display: true,
                    },
                ],
            });
            expect(scheduleMemoryConsolidation).not.toHaveBeenCalled();
        });
    });

    it.each(["idle", "max_lifetime"] as const)(
        "persists %s as a deadline error and failed audit",
        async (reason) => {
            const { AssistantStreamAbortError } =
                await import("../../modules/chat/engine/index.js");
            const { getAssistantTurnRun } =
                await import("../../lib/assistantTurnRuns.js");
            const started = new Promise<StreamParams>((resolve) => {
                runLLMStream.mockImplementation(async (params: unknown) => {
                    const p = params as StreamParams;
                    resolve(p);
                    emitFrom(p)({ type: "content_delta", text: "Partial" });
                    await new Promise<void>((done) =>
                        p.signal?.addEventListener("abort", () => done(), {
                            once: true,
                        }),
                    );
                    throw new AssistantStreamAbortError("Partial", [
                        { type: "content", text: "Partial" },
                    ]);
                });
            });
            const firstDone = request(app)
                .post("/chat")
                .set("Authorization", "Bearer test")
                .send(VALID_BODY)
                .then((res) => res);
            await started;
            const turnId = (findAssistantReservation()?.value as { id: string }).id;
            getAssistantTurnRun(turnId)!.stop(reason);
            const text = (await firstDone).text;
            expect(text).toContain('"type":"error"');
            expect(text).not.toContain('"type":"cancelled"');
            expect(findAssistantUpdate()?.value).toMatchObject({
                content: [
                    { type: "content", text: "Partial" },
                    {
                        type: "error",
                        message: expect.any(String),
                        safe_to_display: true,
                    },
                ],
            });
            expect(
                dbInserts.find(({ table }) => table === "db_jobs")?.value,
            ).toMatchObject({
                kind: "audit.chat_turn",
                payload: { base: { status: "failed" } },
            });
        },
    );

    it("user Stop persists partial history while title generation is pending", async () => {
        const { generateAssistantChatTitle } =
            await import("../../modules/chat/chat.title.js");
        const { AssistantStreamAbortError } =
            await import("../../modules/chat/engine/index.js");
        const { getAssistantTurnRun } =
            await import("../../lib/assistantTurnRuns.js");
        let releaseTitle!: (title: string) => void;
        vi.mocked(generateAssistantChatTitle).mockImplementationOnce(
            () =>
                new Promise<string>((resolve) => {
                    releaseTitle = resolve;
                }),
        );
        const started = new Promise<StreamParams>((resolve) => {
            runLLMStream.mockImplementation(async (params: unknown) => {
                const p = params as StreamParams;
                resolve(p);
                emitFrom(p)({ type: "content_delta", text: "Partial before stop" });
                await new Promise<void>((done) =>
                    p.signal?.addEventListener("abort", () => done(), {
                        once: true,
                    }),
                );
                throw new AssistantStreamAbortError("Partial before stop", [
                    { type: "content", text: "Partial before stop" },
                ]);
            });
        });
        const response = request(app)
            .post("/chat")
            .set("Authorization", "Bearer test")
            .send(VALID_BODY)
            .then((r) => r);
        await started;
        const id = (findAssistantReservation()?.value as { id: string }).id;
        vi.useFakeTimers();
        getAssistantTurnRun(id)!.stop();
        await vi.advanceTimersByTimeAsync(30001);
        vi.useRealTimers();
        const terminal = await response;
        const savedBeforeTitleResolved = findAssistantUpdate()?.value;
        releaseTitle("Late title");
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(terminal.text).toContain('"type":"cancelled"');
        expect(savedBeforeTitleResolved).toMatchObject({
            content: [
                { type: "content", text: "Partial before stop" },
                { type: "content", text: "Cancelled by user." },
            ],
        });
    });

    it("stops a run through the endpoint: readers see cancelled then [DONE], the partial answer is stored", async () => {
        const { AssistantStreamAbortError } = await import("../../modules/chat/engine/index.js");
        const started = new Promise<StreamParams>((resolve) => {
            runLLMStream.mockImplementation(async (params: unknown) => {
                const p = params as StreamParams;
                resolve(p);
                emitFrom(p)({ type: "content_delta", text: "Partial" });
                await new Promise<void>((done) =>
                    p.signal?.addEventListener("abort", () => done(), { once: true }),
                );
                throw new AssistantStreamAbortError("Partial", [
                    { type: "content", text: "Partial" },
                ]);
            });
        });
        const first = request(app)
            .post("/chat")
            .set("Authorization", "Bearer test")
            .send(VALID_BODY);
        const firstDone = first.then((res) => res);
        await started;
        const turnId = (findAssistantReservation()?.value as { id: string }).id;

        const unknown = await request(app)
            .post(`/chat/chat-1/turn/not-a-turn/stop`)
            .set("Authorization", "Bearer test");
        expect(unknown.status).toBe(404);
        expect(unknown.body.code).toBe("turn_not_found");

        const stopped = await request(app)
            .post(`/chat/chat-1/turn/${turnId}/stop`)
            .set("Authorization", "Bearer test");
        expect(stopped.status).toBe(200);
        expect(stopped.body).toEqual({ stopped: true, finished: false });

        const text = (await firstDone).text;
        expect(text).toContain('"type":"cancelled"');
        expect(text).toContain("data: [DONE]");
        expect(findAssistantUpdate()?.value).toMatchObject({
            content: [
                { type: "content", text: "Partial" },
                { type: "content", text: "Cancelled by user." },
            ],
        });

        // Stopping again is a no-op that says so; the run is kept briefly
        // for late readers, and a replay of it ends at once.
        const again = await request(app)
            .post(`/chat/chat-1/turn/${turnId}/stop`)
            .set("Authorization", "Bearer test");
        expect(again.body).toEqual({ stopped: false, finished: true });
        const replay = await request(app)
            .get(`/chat/chat-1/turn/${turnId}/stream`)
            .set("Authorization", "Bearer test");
        expect(replay.status).toBe(200);
        expect(records(replay.text)[0]).toContain('"type":"chat_id"');
        expect(replay.text).toContain("data: [DONE]");
    });

    it("answers 404 for a turn that belongs to another chat or is unknown", async () => {
        const held = heldGeneration();
        const first = request(app)
            .post("/chat")
            .set("Authorization", "Bearer test")
            .send(VALID_BODY);
        const firstDone = first.then((res) => res);
        await held.started;
        const turnId = (findAssistantReservation()?.value as { id: string }).id;
        const wrongChat = await request(app)
            .get(`/chat/chat-2/turn/${turnId}/stream`)
            .set("Authorization", "Bearer test");
        expect(wrongChat.status).toBe(404);
        const unknown = await request(app)
            .get(`/chat/chat-1/turn/nope/stream`)
            .set("Authorization", "Bearer test");
        expect(unknown.status).toBe(404);
        expect(unknown.body.code).toBe("turn_not_found");
        held.release();
        await firstDone;
    });
});
