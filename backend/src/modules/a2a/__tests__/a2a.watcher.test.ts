import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const agents = vi.hoisted(() => ({
    agentForRemoteTask: vi.fn(),
    a2aAuthHeaders: vi.fn(async (): Promise<Record<string, string>> => ({ Authorization: "Bearer agent-token" })),
    // The renew-on-401 retry is tested with the real helper in agents.test.ts.
    withA2aCredentials: vi.fn(
        async <T>(_db: unknown, _row: unknown, call: (h: Record<string, string>) => Promise<T>, headers?: Record<string, string>) =>
            call(headers ?? {}),
    ),
}));
const client = vi.hoisted(() => ({
    awaitA2aTaskChange: vi.fn(),
    cancelA2aTask: vi.fn(),
    getA2aTask: vi.fn(),
}));
const tasks = vi.hoisted(() => ({
    markRemoteTaskReady: vi.fn(),
    recordRemoteTaskCheck: vi.fn(),
    renewRemoteTaskLease: vi.fn(),
}));
const runs = vi.hoisted(() => ({ wakeChatForRemoteResults: vi.fn() }));

vi.mock("../../../lib/a2a/agents", () => agents);
vi.mock("../../../lib/a2a/client", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../../lib/a2a/client")>()),
    ...client,
}));
vi.mock("../../../lib/a2a/remoteTasks", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../../lib/a2a/remoteTasks")>()),
    ...tasks,
}));
vi.mock("../../runs/runs.service", () => runs);
vi.mock("../../../lib/observability/sentry", () => ({ reportError: vi.fn() }));

import { A2aRemoteError } from "../../../lib/a2a/client";
import { A2aSignInRequiredError } from "../../../lib/a2a/oauth";
import { PUSH_SAFETY_CHECK_MS, pollDelayMs, type RemoteTaskRow } from "../../../lib/a2a/remoteTasks";
import type { Db } from "../../../lib/supabase";
import { watchRemoteTask } from "../a2a.watcher";

const db = {} as Db;
const NOW = Date.parse("2026-12-23T10:00:00.000Z");
const agent = { id: "agent-1", endpoint_url: "https://agent.example/a2a" };

function row(overrides: Partial<RemoteTaskRow> = {}): RemoteTaskRow {
    return {
        id: "row-1",
        user_id: "user-1",
        org_id: null,
        chat_id: "chat-1",
        agent_id: "agent-1",
        agent_name: "Research agent",
        endpoint_url: "https://agent.example/a2a",
        remote_task_id: "task-1",
        remote_context_id: "ctx-1",
        delivery: "poll",
        push_secret_hash: null,
        state: "working",
        status: "waiting",
        result_text: null,
        next_check_at: new Date(NOW).toISOString(),
        lease_until: new Date(NOW + 60_000).toISOString(),
        check_count: 2,
        expires_at: new Date(NOW + 60 * 60_000).toISOString(),
        ready_at: null,
        delivered_at: null,
        delivered_run_id: null,
        created_at: new Date(NOW - 60_000).toISOString(),
        updated_at: new Date(NOW - 60_000).toISOString(),
        ...overrides,
    };
}

/** The delay the watcher scheduled the next check after, relative to the clock. */
function scheduledDelay(): number {
    expect(tasks.recordRemoteTaskCheck).toHaveBeenCalledTimes(1);
    const [, , update] = tasks.recordRemoteTaskCheck.mock.calls[0] as [Db, RemoteTaskRow, { nextCheckAt: string }];
    return Date.parse(update.nextCheckAt) - clock;
}

let clock = NOW;

beforeEach(() => {
    vi.clearAllMocks();
    clock = NOW;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    agents.agentForRemoteTask.mockResolvedValue(agent);
    tasks.markRemoteTaskReady.mockResolvedValue(true);
    tasks.recordRemoteTaskCheck.mockResolvedValue(undefined);
    tasks.renewRemoteTaskLease.mockResolvedValue(undefined);
    runs.wakeChatForRemoteResults.mockResolvedValue("woken");
    client.cancelA2aTask.mockResolvedValue(undefined);
    client.awaitA2aTaskChange.mockResolvedValue(undefined);
    client.getA2aTask.mockResolvedValue({ state: "working", taskId: "task-1", text: "" });
});

afterEach(() => vi.restoreAllMocks());

const live = () => new AbortController().signal;

describe("watchRemoteTask", () => {
    it("stops waiting with 'canceled' when the agent was removed or changed", async () => {
        agents.agentForRemoteTask.mockResolvedValue(null);

        await watchRemoteTask(db, row(), live(), NOW);

        expect(tasks.markRemoteTaskReady).toHaveBeenCalledWith(db, "row-1", {
            state: "canceled",
            text: expect.stringMatching(/removed or changed/),
        });
        expect(runs.wakeChatForRemoteResults).toHaveBeenCalledWith(db, "chat-1");
        expect(client.getA2aTask).not.toHaveBeenCalled();
        expect(client.cancelA2aTask).not.toHaveBeenCalled();
    });

    it("cancels an expired task at the agent, then marks it 'expired'", async () => {
        const expired = row({ expires_at: new Date(NOW).toISOString() });

        await watchRemoteTask(db, expired, live(), NOW);

        expect(client.cancelA2aTask).toHaveBeenCalledWith(
            "https://agent.example/a2a",
            { Authorization: "Bearer agent-token" },
            "task-1",
        );
        expect(tasks.markRemoteTaskReady).toHaveBeenCalledWith(db, "row-1", { state: "expired", text: "" });
        expect(runs.wakeChatForRemoteResults).toHaveBeenCalledWith(db, "chat-1");
        expect(client.getA2aTask).not.toHaveBeenCalled();
    });

    it("still marks an expired task when the agent refuses to cancel it", async () => {
        client.cancelA2aTask.mockRejectedValue(new A2aRemoteError("unreachable"));

        await watchRemoteTask(db, row({ expires_at: new Date(NOW - 1).toISOString() }), live(), NOW);

        expect(tasks.markRemoteTaskReady).toHaveBeenCalledWith(db, "row-1", { state: "expired", text: "" });
    });

    it.each(["completed", "failed", "canceled", "rejected", "input-required", "auth-required"])(
        "marks a task ready and wakes the chat when it is %s",
        async (state) => {
            client.getA2aTask.mockResolvedValue({ state, taskId: "task-1", text: "The answer." });

            await watchRemoteTask(db, row(), live(), NOW);

            expect(client.getA2aTask).toHaveBeenCalledWith(
                "https://agent.example/a2a",
                { Authorization: "Bearer agent-token" },
                "task-1",
                expect.any(AbortSignal),
            );
            expect(tasks.markRemoteTaskReady).toHaveBeenCalledWith(db, "row-1", { state, text: "The answer." });
            expect(runs.wakeChatForRemoteResults).toHaveBeenCalledWith(db, "chat-1");
            expect(tasks.recordRemoteTaskCheck).not.toHaveBeenCalled();
        },
    );

    it("does not wake the chat when another process marked the row first", async () => {
        client.getA2aTask.mockResolvedValue({ state: "completed", taskId: "task-1", text: "Done." });
        tasks.markRemoteTaskReady.mockResolvedValue(false);

        await watchRemoteTask(db, row(), live(), NOW);

        expect(runs.wakeChatForRemoteResults).not.toHaveBeenCalled();
    });

    it("schedules a pushed task's safety check when it still works", async () => {
        await watchRemoteTask(db, row({ delivery: "push" }), live(), NOW);

        expect(scheduledDelay()).toBe(PUSH_SAFETY_CHECK_MS);
        expect(tasks.recordRemoteTaskCheck).toHaveBeenCalledWith(db, expect.objectContaining({ id: "row-1" }), {
            state: "working",
            nextCheckAt: expect.any(String),
        });
        expect(tasks.markRemoteTaskReady).not.toHaveBeenCalled();
        expect(client.awaitA2aTaskChange).not.toHaveBeenCalled();
    });

    it("backs off a polled task by its check count", async () => {
        await watchRemoteTask(db, row({ delivery: "poll", check_count: 3 }), live(), NOW);

        expect(scheduledDelay()).toBe(pollDelayMs(3));
        expect(client.awaitA2aTaskChange).not.toHaveBeenCalled();
    });

    it("opens a streamed task's stream again at once after a long stream", async () => {
        client.awaitA2aTaskChange.mockImplementation(async () => {
            clock += 60_000;
        });

        await watchRemoteTask(db, row({ delivery: "stream" }), live(), NOW);

        expect(client.awaitA2aTaskChange).toHaveBeenCalledWith(
            "https://agent.example/a2a",
            { Authorization: "Bearer agent-token" },
            "task-1",
            expect.any(AbortSignal),
        );
        expect(client.getA2aTask).toHaveBeenCalledTimes(1);
        expect(scheduledDelay()).toBe(0);
    });

    it("backs off after a stream that ended quickly", async () => {
        client.awaitA2aTaskChange.mockImplementation(async () => {
            clock += 1_000;
        });

        await watchRemoteTask(db, row({ delivery: "stream", check_count: 1 }), live(), NOW);

        expect(scheduledDelay()).toBe(pollDelayMs(1));
    });

    it("reads the task when the agent refuses the stream", async () => {
        client.awaitA2aTaskChange.mockRejectedValue(new A2aRemoteError("no streaming"));
        client.getA2aTask.mockResolvedValue({ state: "completed", taskId: "task-1", text: "Done." });

        await watchRemoteTask(db, row({ delivery: "stream" }), live(), NOW);

        expect(tasks.markRemoteTaskReady).toHaveBeenCalledWith(db, "row-1", { state: "completed", text: "Done." });
    });

    it("lets go without a check when stopped while a stream is open", async () => {
        const controller = new AbortController();
        client.awaitA2aTaskChange.mockImplementation(async () => {
            controller.abort();
        });

        await watchRemoteTask(db, row({ delivery: "stream" }), controller.signal, NOW);

        expect(client.getA2aTask).not.toHaveBeenCalled();
        expect(tasks.recordRemoteTaskCheck).not.toHaveBeenCalled();
        expect(tasks.markRemoteTaskReady).not.toHaveBeenCalled();
    });

    it.each([401, 403])("marks 'auth-required' when the agent answers %s", async (code) => {
        client.getA2aTask.mockRejectedValue(new A2aRemoteError("refused", code));

        await watchRemoteTask(db, row(), live(), NOW);

        expect(tasks.markRemoteTaskReady).toHaveBeenCalledWith(db, "row-1", {
            state: "auth-required",
            text: expect.stringMatching(/credentials/),
        });
        expect(runs.wakeChatForRemoteResults).toHaveBeenCalledWith(db, "chat-1");
        expect(tasks.recordRemoteTaskCheck).not.toHaveBeenCalled();
    });

    it("marks 'auth-required' when Mike's sign-in to the agent has ended, without asking the agent", async () => {
        agents.a2aAuthHeaders.mockRejectedValueOnce(new A2aSignInRequiredError());

        await watchRemoteTask(db, row(), live(), NOW);

        expect(client.getA2aTask).not.toHaveBeenCalled();
        expect(tasks.markRemoteTaskReady).toHaveBeenCalledWith(db, "row-1", {
            state: "auth-required",
            text: expect.stringMatching(/no longer signed in.*Sign in to it again/),
        });
        expect(runs.wakeChatForRemoteResults).toHaveBeenCalledWith(db, "chat-1");
    });

    it("tries again later when the agent's sign-in server cannot be reached", async () => {
        agents.a2aAuthHeaders.mockRejectedValueOnce(new A2aRemoteError("The agent's sign-in server could not be reached."));

        await watchRemoteTask(db, row(), live(), NOW);

        expect(tasks.markRemoteTaskReady).not.toHaveBeenCalled();
        expect(tasks.recordRemoteTaskCheck).toHaveBeenCalled();
    });

    it("marks 'failed' when the agent no longer knows the task (-32001)", async () => {
        client.getA2aTask.mockRejectedValue(new A2aRemoteError("task not found", -32001));

        await watchRemoteTask(db, row(), live(), NOW);

        expect(tasks.markRemoteTaskReady).toHaveBeenCalledWith(db, "row-1", {
            state: "failed",
            text: expect.stringMatching(/no longer knows/),
        });
    });

    it.each([
        ["an unreachable agent", new Error("ECONNREFUSED")],
        ["another JSON-RPC error", new A2aRemoteError("internal", -32603)],
        ["an error without a code", new A2aRemoteError("bad answer")],
    ])("backs off after %s", async (_label, error) => {
        client.getA2aTask.mockRejectedValue(error);

        await watchRemoteTask(db, row({ delivery: "push", check_count: 4 }), live(), NOW);

        expect(tasks.markRemoteTaskReady).not.toHaveBeenCalled();
        expect(scheduledDelay()).toBe(pollDelayMs(4));
        const [, , update] = tasks.recordRemoteTaskCheck.mock.calls[0] as [Db, RemoteTaskRow, Record<string, unknown>];
        expect(update).not.toHaveProperty("state");
    });

    it("records nothing for a check that failed because the watcher stopped", async () => {
        const controller = new AbortController();
        client.getA2aTask.mockImplementation(async () => {
            controller.abort();
            throw new Error("aborted");
        });

        await watchRemoteTask(db, row(), controller.signal, NOW);

        expect(tasks.recordRemoteTaskCheck).not.toHaveBeenCalled();
        expect(tasks.markRemoteTaskReady).not.toHaveBeenCalled();
    });
});
