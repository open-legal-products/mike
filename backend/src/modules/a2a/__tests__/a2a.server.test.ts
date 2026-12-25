import { beforeEach, describe, expect, it, vi } from "vitest";

const runs = vi.hoisted(() => ({
    startAgentRun: vi.fn(),
    getAgentRun: vi.fn(),
    refreshAgentRun: vi.fn(async (_db: unknown, run: unknown) => run),
    cancelAgentRun: vi.fn(),
    runOwnerEmail: vi.fn(async () => "owner@example.test"),
    settleWaitingRuns: vi.fn(async () => undefined),
}));
/** Chats the token's person can no longer read; every other chat is readable. */
const unreadable = vi.hoisted(() => new Set<string>());
vi.mock("../../../lib/access", () => ({
    readableChatIds: vi.fn(async (_db: unknown, ids: Iterable<string>) => new Set([...ids].filter((id) => !unreadable.has(id)))),
}));
const chats = vi.hoisted(() => ({
    assistantMessageContent: vi.fn(),
    assistantAnswerText: vi.fn((content: unknown) => String(content)),
}));

vi.mock("../../runs/runs.service", () => runs);
vi.mock("../../../lib/agentRunChats", () => chats);

import { A2A_ERRORS } from "../../../lib/a2a/protocol";
import type { Db } from "../../../lib/supabase";
import type { AgentRunRow } from "../../runs/runs.service";
import type { A2aClientRow } from "../a2a.clients";
import { A2aRpcError, handleA2aRpc, mikeAgentCard } from "../a2a.server";

const RUN_ID = "11111111-2222-4333-8444-555555555555";

const client: A2aClientRow = {
    id: "client-1",
    user_id: "user-1",
    org_id: null,
    project_id: null,
    name: "Intake bot",
    token_prefix: "mike_a2a_abc",
    last_used_at: null,
    created_at: "2026-12-01T00:00:00Z",
};

function run(overrides: Partial<AgentRunRow> = {}): AgentRunRow {
    return {
        id: RUN_ID,
        user_id: "user-1",
        org_id: null,
        chat_id: "chat-1",
        source: "a2a",
        schedule_id: null,
        a2a_client_id: "client-1",
        a2a_context_id: "ctx-1",
        prompt: "hello",
        status: "queued",
        error_code: null,
        assistant_message_id: null,
        answer_excerpt: null,
        waiting_since: null,
        expires_at: null,
        started_at: null,
        finished_at: null,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-01T00:00:00Z",
        ...overrides,
    };
}

/** A database whose every query answers `row` (used for the context lookup and the chat's project). */
function dbAnswering(row: unknown): Db {
    const chain: Record<string, unknown> = {};
    for (const method of ["select", "eq", "order", "limit"]) chain[method] = () => chain;
    chain.maybeSingle = async () => ({ data: row, error: null });
    return { from: () => chain } as unknown as Db;
}

const signal = new AbortController().signal;

/** A 1.0 SendMessage request; it returns at once unless `wait` is set. */
function userMessage(text: string, extra: Record<string, unknown> = {}, wait = false) {
    return {
        message: { messageId: "m-1", role: "ROLE_USER", parts: [{ text }], ...extra },
        ...(wait ? {} : { configuration: { returnImmediately: true } }),
    };
}

type Task = {
    id: string;
    status: { state: string; message?: { role: string; parts: { text: string }[] } };
    artifacts?: { parts: { text: string }[] }[];
};

async function rpcError(promise: Promise<unknown>): Promise<A2aRpcError> {
    const error = await promise.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(A2aRpcError);
    return error as A2aRpcError;
}

beforeEach(() => {
    vi.clearAllMocks();
    unreadable.clear();
});

describe("handleA2aRpc", () => {
    it("starts a run as the token's owner in a fresh context", async () => {
        runs.startAgentRun.mockResolvedValueOnce({ ok: true, data: run() });
        const result = (await handleA2aRpc(dbAnswering(null), client, "SendMessage", userMessage("Summarise X"), signal)) as {
            task: Task;
        };

        expect(runs.startAgentRun).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({
                owner: { userId: "user-1", orgId: null },
                prompt: "Summarise X",
                source: "a2a",
                a2aClientId: "client-1",
                chatId: null,
                a2aContextId: expect.stringMatching(/^[0-9a-f-]{36}$/),
            }),
        );
        expect(result.task).toMatchObject({ id: RUN_ID, status: { state: "TASK_STATE_SUBMITTED" } });
    });

    it("waits for the answer when the caller did not ask to return at once", async () => {
        vi.useFakeTimers();
        try {
            runs.startAgentRun.mockResolvedValueOnce({ ok: true, data: run() });
            runs.getAgentRun
                .mockResolvedValueOnce(run({ status: "running" }))
                .mockResolvedValueOnce(run({ status: "completed", assistant_message_id: "msg-run" }));
            chats.assistantMessageContent.mockResolvedValueOnce("The answer.");
            const pending = handleA2aRpc(dbAnswering(null), client, "SendMessage", userMessage("Q", {}, true), signal);
            await vi.advanceTimersByTimeAsync(2_500);
            const { task } = (await pending) as { task: Task };
            expect(task.status.state).toBe("TASK_STATE_COMPLETED");
            expect(task.artifacts?.[0].parts[0].text).toBe("The answer.");
        } finally {
            vi.useRealTimers();
        }
    });

    it("continues the chat of a finished task in the same context", async () => {
        runs.startAgentRun.mockResolvedValueOnce({ ok: true, data: run() });
        const db = dbAnswering(run({ status: "completed", chat_id: "chat-earlier" }));
        await handleA2aRpc(db, client, "SendMessage", userMessage("And Y?", { contextId: "ctx-1" }), signal);
        expect(runs.startAgentRun).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({ chatId: "chat-earlier", a2aContextId: "ctx-1" }),
        );
    });

    it.each(["waiting_for_user", "waiting_for_agents"] as const)(
        "refuses a new message while the context's previous task is %s",
        async (status) => {
            const db = dbAnswering(run({ status }));
            const error = await rpcError(
                handleA2aRpc(db, client, "SendMessage", userMessage("again", { contextId: "ctx-1" }), signal),
            );
            expect(error.code).toBe(A2A_ERRORS.unsupportedOperation);
            expect(runs.startAgentRun).not.toHaveBeenCalled();
        },
    );

    it("never lets the caller answer a task the person is reviewing", async () => {
        runs.getAgentRun.mockResolvedValueOnce(run({ status: "waiting_for_user" }));
        const error = await rpcError(
            handleA2aRpc(dbAnswering(null), client, "SendMessage", userMessage("Approve it", { taskId: RUN_ID }), signal),
        );
        expect(error.code).toBe(A2A_ERRORS.unsupportedOperation);
        expect(error.message).toContain("answered by the person in Mike");
        expect(runs.startAgentRun).not.toHaveBeenCalled();
    });

    it("refuses messages without text, from an agent role, or asking for push", async () => {
        const noText = await rpcError(
            handleA2aRpc(
                dbAnswering(null),
                client,
                "SendMessage",
                { message: { role: "ROLE_USER", parts: [{ url: "https://x", mediaType: "application/pdf" }] } },
                signal,
            ),
        );
        expect(noText.code).toBe(A2A_ERRORS.contentTypeNotSupported);

        const agentRole = await rpcError(
            handleA2aRpc(dbAnswering(null), client, "SendMessage", { message: { role: "ROLE_AGENT", parts: [{ text: "hi" }] } }, signal),
        );
        expect(agentRole.code).toBe(A2A_ERRORS.invalidParams);

        const push = await rpcError(
            handleA2aRpc(
                dbAnswering(null),
                client,
                "SendMessage",
                { ...userMessage("hi"), configuration: { taskPushNotificationConfig: { url: "https://caller.example/hook" } } },
                signal,
            ),
        );
        expect(push.code).toBe(A2A_ERRORS.pushNotificationNotSupported);
        expect(runs.startAgentRun).not.toHaveBeenCalled();
    });

    it("hides another client's task", async () => {
        runs.getAgentRun.mockResolvedValueOnce(run({ a2a_client_id: "client-2" }));
        const error = await rpcError(handleA2aRpc(dbAnswering(null), client, "GetTask", { id: RUN_ID }, signal));
        expect(error.code).toBe(A2A_ERRORS.taskNotFound);
        const malformed = await rpcError(handleA2aRpc(dbAnswering(null), client, "GetTask", { id: "nope" }, signal));
        expect(malformed.code).toBe(A2A_ERRORS.taskNotFound);
        expect(runs.getAgentRun).toHaveBeenCalledTimes(1);
    });

    it("hides a task whose chat the token's person can no longer read", async () => {
        unreadable.add("chat-1");
        runs.getAgentRun.mockResolvedValueOnce(run({ status: "completed", assistant_message_id: "msg-run" }));
        const error = await rpcError(handleA2aRpc(dbAnswering(null), client, "GetTask", { id: RUN_ID }, signal));
        expect(error.code).toBe(A2A_ERRORS.taskNotFound);
        expect(chats.assistantMessageContent).not.toHaveBeenCalled();
    });

    it("reports a run waiting for review as working, with a link to the chat", async () => {
        runs.getAgentRun.mockResolvedValueOnce(run({ status: "waiting_for_user" }));
        const task = (await handleA2aRpc(dbAnswering({ project_id: null }), client, "GetTask", { id: RUN_ID }, signal)) as Task;
        expect(task.status.state).toBe("TASK_STATE_WORKING");
        expect(task.status.message?.role).toBe("ROLE_AGENT");
        expect(task.status.message?.parts[0].text).toMatch(/review the run in Mike: http.*\/assistant\/chat\/chat-1$/);
    });

    it("reports a run waiting for remote agents as working", async () => {
        runs.getAgentRun.mockResolvedValueOnce(run({ status: "waiting_for_agents" }));
        const task = (await handleA2aRpc(dbAnswering(null), client, "GetTask", { id: RUN_ID }, signal)) as Task;
        expect(task.status.state).toBe("TASK_STATE_WORKING");
        expect(task.status.message?.parts[0].text).toContain("other agents");
        expect(task.artifacts).toBeUndefined();
    });

    it("attaches the answer to a completed run and a static reason to a failed one", async () => {
        runs.getAgentRun.mockResolvedValueOnce(run({ status: "completed", assistant_message_id: "msg-run" }));
        chats.assistantMessageContent.mockResolvedValueOnce("The answer.");
        const done = (await handleA2aRpc(dbAnswering(null), client, "GetTask", { id: RUN_ID }, signal)) as Task;
        expect(done.status.state).toBe("TASK_STATE_COMPLETED");
        expect(done.artifacts?.[0].parts[0].text).toBe("The answer.");
        // The answer the run completed with: the chat's latest when it came to rest.
        expect(chats.assistantMessageContent).toHaveBeenCalledWith(expect.anything(), "msg-run");

        runs.getAgentRun.mockResolvedValueOnce(run({ status: "failed", error_code: "model_required" }));
        const failed = (await handleA2aRpc(dbAnswering(null), client, "GetTask", { id: RUN_ID }, signal)) as Task;
        expect(failed.status.state).toBe("TASK_STATE_FAILED");
        expect(failed.status.message?.parts[0].text).toContain("no chat model");
    });

    it("cancels an open task and refuses to cancel a finished one", async () => {
        runs.getAgentRun.mockResolvedValueOnce(run({ status: "running" })).mockResolvedValueOnce(run({ status: "canceled" }));
        runs.cancelAgentRun.mockResolvedValueOnce({ ok: true, data: undefined });
        const task = await handleA2aRpc(dbAnswering(null), client, "CancelTask", { id: RUN_ID }, signal);
        expect(task).toMatchObject({ status: { state: "TASK_STATE_CANCELED" } });

        runs.getAgentRun.mockResolvedValueOnce(run({ status: "completed" }));
        runs.cancelAgentRun.mockResolvedValueOnce({ ok: false, kind: "conflict", detail: "done", code: "run_finished" });
        const error = await rpcError(handleA2aRpc(dbAnswering(null), client, "CancelTask", { id: RUN_ID }, signal));
        expect(error.code).toBe(A2A_ERRORS.taskNotCancelable);
    });

    it("lists the client's own tasks, newest first, a page at a time", async () => {
        const calls: [string, ...unknown[]][] = [];
        const rows = [run({ id: "a1111111-2222-4333-8444-555555555555", status: "completed" }), run({ status: "running" })];
        const chain: Record<string, unknown> = {};
        for (const method of ["select", "eq", "in", "order", "range"])
            chain[method] = (...args: unknown[]) => (calls.push([method, ...args]), chain);
        chain.then = (resolve: (value: unknown) => unknown) => resolve({ data: rows, count: 3, error: null });
        const db = { from: () => chain } as unknown as Db;

        const page = (await handleA2aRpc(
            db,
            client,
            "ListTasks",
            { contextId: "ctx-1", status: "TASK_STATE_WORKING", pageSize: 2, pageToken: "0" },
            signal,
        )) as { tasks: Task[]; nextPageToken: string; pageSize: number; totalSize: number };
        expect(page).toMatchObject({ nextPageToken: "2", pageSize: 2, totalSize: 3 });
        expect(page.tasks.map((task) => task.status.state)).toEqual(["TASK_STATE_COMPLETED", "TASK_STATE_WORKING"]);
        // No answers unless asked for.
        expect(page.tasks[0].artifacts).toBeUndefined();
        expect(calls).toContainEqual(["eq", "a2a_client_id", "client-1"]);
        expect(calls).toContainEqual(["eq", "a2a_context_id", "ctx-1"]);
        expect(calls).toContainEqual(["in", "status", ["running", "waiting_for_user", "waiting_for_agents"]]);
        expect(calls).toContainEqual(["range", 0, 1]);
        // The client's waiting runs are settled before the filtered page is read.
        expect(runs.settleWaitingRuns).toHaveBeenCalledTimes(1);
        expect(runs.refreshAgentRun).not.toHaveBeenCalled();
    });

    it("leaves out listed tasks whose chat the person can no longer read, paging past them", async () => {
        unreadable.add("chat-hidden");
        const rows = [run({ status: "completed" }), run({ id: "b1111111-2222-4333-8444-555555555555", chat_id: "chat-hidden", status: "completed" })];
        const chain: Record<string, unknown> = {};
        for (const method of ["select", "eq", "in", "order", "range"]) chain[method] = () => chain;
        chain.then = (resolve: (value: unknown) => unknown) => resolve({ data: rows, count: 3, error: null });
        const db = { from: () => chain } as unknown as Db;
        const page = (await handleA2aRpc(db, client, "ListTasks", { pageSize: 2 }, signal)) as { tasks: Task[]; nextPageToken: string };
        expect(page.tasks.map((task) => task.id)).toEqual([RUN_ID]);
        expect(page.nextPageToken).toBe("2");
    });

    it("refuses streaming, push notifications, other methods and 0.3 method names", async () => {
        for (const [method, code] of [
            ["SendStreamingMessage", A2A_ERRORS.unsupportedOperation],
            ["SubscribeToTask", A2A_ERRORS.unsupportedOperation],
            ["CreateTaskPushNotificationConfig", A2A_ERRORS.pushNotificationNotSupported],
            ["GetExtendedAgentCard", A2A_ERRORS.unsupportedOperation],
            ["message/send", A2A_ERRORS.methodNotFound],
            ["tasks/get", A2A_ERRORS.methodNotFound],
        ] as const) {
            const error = await rpcError(handleA2aRpc(dbAnswering(null), client, method, {}, signal));
            expect(error.code, method).toBe(code);
        }
    });
});

describe("mikeAgentCard", () => {
    it("is a 1.0 card: the JSON-RPC interface, bearer auth, and no streaming or push", () => {
        const card = mikeAgentCard("https://mike.example/api");
        expect(card.supportedInterfaces).toEqual([
            { url: "https://mike.example/api/a2a", protocolBinding: "JSONRPC", protocolVersion: "1.0" },
        ]);
        expect(card.capabilities).toEqual({ streaming: false, pushNotifications: false, extendedAgentCard: false });
        expect(card.securitySchemes).toEqual({ bearer: { httpAuthSecurityScheme: { scheme: "Bearer" } } });
        expect(card.securityRequirements).toEqual([{ schemes: { bearer: { list: [] } } }]);
        for (const field of ["name", "description", "version", "skills", "defaultInputModes", "defaultOutputModes"] as const)
            expect(card[field], field).toBeTruthy();
    });
});
