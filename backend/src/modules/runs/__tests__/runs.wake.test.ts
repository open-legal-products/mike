import { beforeEach, describe, expect, it, vi } from "vitest";

const remote = vi.hoisted(() => ({
    hasReadyRemoteResults: vi.fn(),
    readyRemoteResults: vi.fn(),
}));
const chats = vi.hoisted(() => ({
    chatActivity: vi.fn(),
    settleRunsForChat: vi.fn(),
}));
const queue = vi.hoisted(() => ({ enqueueDbJob: vi.fn() }));
const store = vi.hoisted(() => ({
    startAgentRun: vi.fn(),
    runOwnerEmail: vi.fn(async () => "owner@example.test"),
}));

vi.mock("../../../lib/a2a/remoteTasks", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../../lib/a2a/remoteTasks")>()),
    ...remote,
}));
vi.mock("../../../lib/agentRunChats", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../../lib/agentRunChats")>()),
    ...chats,
}));
vi.mock("../../../lib/dbq/enqueue", () => queue);
vi.mock("../runs.store", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../runs.store")>()),
    startAgentRun: store.startAgentRun,
    runOwnerEmail: store.runOwnerEmail,
}));

import type { DbJob } from "../../../lib/dbq/types";
import type { Db } from "../../../lib/supabase";
import { handleWakeChat, WAKE_RETRY_AFTER_FAILURE_MS, wakeChatForRemoteResults } from "../runs.wake";

type Row = Record<string, unknown>;

/**
 * An `agent_runs` table. Reads honour eq and the newest-first order; an
 * update is applied to the rows its filters match and answers with their ids.
 * `beforeWrite` runs just before an update, to let another process act.
 */
function fakeDb(runs: Row[], hooks: { beforeWrite?: () => void } = {}) {
    const updates: { id: unknown; values: Row }[] = [];
    const db = {
        from(table: string) {
            expect(table).toBe("agent_runs");
            const tests: ((row: Row) => boolean)[] = [];
            let values: Row | null = null;
            let limit = Infinity;
            const matched = () =>
                runs
                    .filter((row) => tests.every((test) => test(row)))
                    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
                    .slice(0, limit);
            const query: Record<string, unknown> = {
                select: () => query,
                update: (next: Row) => ((values = next), query),
                eq: (key: string, value: unknown) => (tests.push((row) => row[key] === value), query),
                order: () => query,
                limit: (count: number) => ((limit = count), query),
                maybeSingle: async () => ({ data: matched()[0] ?? null, error: null }),
                then: (resolve: (value: unknown) => unknown) => {
                    if (!values) return Promise.resolve({ data: matched(), error: null }).then(resolve);
                    hooks.beforeWrite?.();
                    const hit = matched();
                    for (const row of hit) {
                        updates.push({ id: row.id, values });
                        Object.assign(row, values);
                    }
                    return Promise.resolve({ data: hit.map((row) => ({ id: row.id })), error: null }).then(resolve);
                },
            };
            return query;
        },
    };
    return { db: db as unknown as Db, updates };
}

const NOW = Date.parse("2026-12-23T10:00:00.000Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();

function run(overrides: Row = {}): Row {
    return {
        id: "run-1",
        user_id: "user-1",
        org_id: null,
        chat_id: "chat-1",
        source: "manual",
        status: "waiting_for_agents",
        created_at: ago(60 * 60_000),
        updated_at: ago(30 * 60_000),
        ...overrides,
    };
}

const readyRow = (agent: string, overrides: Row = {}) => ({
    id: `row-${agent}`,
    user_id: "user-1",
    org_id: "org-1",
    chat_id: "chat-1",
    agent_name: agent,
    status: "ready",
    ...overrides,
});

beforeEach(() => {
    vi.clearAllMocks();
    remote.hasReadyRemoteResults.mockResolvedValue(true);
    remote.readyRemoteResults.mockResolvedValue([readyRow("Research agent")]);
    chats.settleRunsForChat.mockResolvedValue(0);
    chats.chatActivity.mockResolvedValue({ state: "idle", latest: null });
    queue.enqueueDbJob.mockResolvedValue(undefined);
    store.startAgentRun.mockResolvedValue({ ok: true, data: run({ id: "run-new", status: "queued" }) });
});

describe("wakeChatForRemoteResults", () => {
    it("does nothing when no results are ready", async () => {
        remote.hasReadyRemoteResults.mockResolvedValue(false);
        const { db, updates } = fakeDb([run()]);

        expect(await wakeChatForRemoteResults(db, "chat-1", NOW)).toBe("nothing");

        expect(chats.settleRunsForChat).not.toHaveBeenCalled();
        expect(updates).toEqual([]);
        expect(queue.enqueueDbJob).not.toHaveBeenCalled();
        expect(store.startAgentRun).not.toHaveBeenCalled();
    });

    it.each([
        ["generating", { state: "generating" }],
        ["waiting for the person", { state: "waiting", latest: { id: "m1", content: [] } }],
    ])("is busy while the chat is %s", async (_label, activity) => {
        chats.chatActivity.mockResolvedValue(activity);
        const { db, updates } = fakeDb([run()]);

        expect(await wakeChatForRemoteResults(db, "chat-1", NOW)).toBe("busy");

        expect(chats.settleRunsForChat).toHaveBeenCalledWith(db, "chat-1");
        expect(chats.chatActivity).toHaveBeenCalledWith(db, "chat-1", NOW);
        expect(updates).toEqual([]);
        expect(queue.enqueueDbJob).not.toHaveBeenCalled();
        expect(store.startAgentRun).not.toHaveBeenCalled();
    });

    it("settles the chat's runs before reading its activity", async () => {
        const order: string[] = [];
        chats.settleRunsForChat.mockImplementation(async () => void order.push("settle"));
        chats.chatActivity.mockImplementation(async () => (order.push("activity"), { state: "generating" }));
        const { db } = fakeDb([]);

        await wakeChatForRemoteResults(db, "chat-1", NOW);

        expect(order).toEqual(["settle", "activity"]);
    });

    it("defers while the newest run failed within the retry window", async () => {
        const { db } = fakeDb([
            run({ id: "old", status: "completed", created_at: ago(120 * 60_000) }),
            run({ id: "failed", status: "failed", updated_at: ago(WAKE_RETRY_AFTER_FAILURE_MS - 60_000) }),
        ]);

        expect(await wakeChatForRemoteResults(db, "chat-1", NOW)).toBe("deferred");

        expect(store.startAgentRun).not.toHaveBeenCalled();
        expect(queue.enqueueDbJob).not.toHaveBeenCalled();
    });

    it("starts a new run once the failure is older than the retry window", async () => {
        const { db } = fakeDb([run({ status: "failed", updated_at: ago(WAKE_RETRY_AFTER_FAILURE_MS + 1) })]);

        expect(await wakeChatForRemoteResults(db, "chat-1", NOW)).toBe("woken");

        expect(store.startAgentRun).toHaveBeenCalledTimes(1);
    });

    it("re-queues the open run that waits for agents, and enqueues its job once", async () => {
        const waiting = run();
        const { db, updates } = fakeDb([waiting]);

        expect(await wakeChatForRemoteResults(db, "chat-1", NOW)).toBe("woken");

        expect(waiting.status).toBe("queued");
        expect(updates).toEqual([{ id: "run-1", values: { status: "queued", updated_at: expect.any(String) } }]);
        expect(queue.enqueueDbJob).toHaveBeenCalledWith(db, {
            kind: "agent.run",
            payload: { runId: "run-1" },
            // One key per requeue: the previous turn's job may still hold "agent.run:run-1".
            dedupeKey: expect.stringMatching(/^agent\.run:run-1:\d{4}-/),
            maxAttempts: 3,
        });
        expect(store.startAgentRun).not.toHaveBeenCalled();
    });

    it("puts the run back to waiting for the agents when its job cannot be queued", async () => {
        const waiting = run();
        const { db } = fakeDb([waiting]);
        queue.enqueueDbJob.mockRejectedValueOnce(new Error("queue down"));

        await expect(wakeChatForRemoteResults(db, "chat-1", NOW)).rejects.toThrow("queue down");

        expect(waiting.status).toBe("waiting_for_agents");
    });

    it("is busy when another caller re-queued the run first (compare-and-swap lost)", async () => {
        const waiting = run();
        const { db } = fakeDb([waiting], { beforeWrite: () => void (waiting.status = "queued") });

        expect(await wakeChatForRemoteResults(db, "chat-1", NOW)).toBe("busy");

        expect(queue.enqueueDbJob).not.toHaveBeenCalled();
        expect(store.startAgentRun).not.toHaveBeenCalled();
    });

    it.each(["queued", "running", "waiting_for_user"])("is busy when the open run is %s", async (status) => {
        const { db, updates } = fakeDb([run({ status })]);

        expect(await wakeChatForRemoteResults(db, "chat-1", NOW)).toBe("busy");

        expect(updates).toEqual([]);
        expect(queue.enqueueDbJob).not.toHaveBeenCalled();
        expect(store.startAgentRun).not.toHaveBeenCalled();
    });

    it("starts a remote_agents run in the chat when no run is open", async () => {
        remote.readyRemoteResults.mockResolvedValue([
            readyRow("Research agent"),
            readyRow("Billing agent"),
            readyRow("Research agent"),
        ]);
        const { db } = fakeDb([run({ status: "completed" })]);

        expect(await wakeChatForRemoteResults(db, "chat-1", NOW)).toBe("woken");

        expect(store.runOwnerEmail).toHaveBeenCalledWith(db, "user-1");
        expect(store.startAgentRun).toHaveBeenCalledWith(db, {
            owner: { userId: "user-1", orgId: "org-1" },
            userEmail: "owner@example.test",
            prompt: "Results from Research agent, Billing agent",
            source: "remote_agents",
            title: "",
            projectId: null,
            chatId: "chat-1",
        });
        expect(queue.enqueueDbJob).not.toHaveBeenCalled();
    });

    it("starts a run in a chat that never had one, naming at most three agents", async () => {
        remote.readyRemoteResults.mockResolvedValue(["A", "B", "C", "D"].map((name) => readyRow(name)));
        const { db } = fakeDb([]);

        expect(await wakeChatForRemoteResults(db, "chat-1", NOW)).toBe("woken");

        expect(store.startAgentRun.mock.calls[0][1].prompt).toBe("Results from A, B, C and others");
    });

    it("is nothing when the results were taken between the check and the read", async () => {
        remote.readyRemoteResults.mockResolvedValue([]);
        const { db } = fakeDb([]);

        expect(await wakeChatForRemoteResults(db, "chat-1", NOW)).toBe("nothing");
        expect(store.startAgentRun).not.toHaveBeenCalled();
    });

    it("is busy when another start won the race for the chat", async () => {
        store.startAgentRun.mockResolvedValue({ ok: false, kind: "conflict", code: "turn_in_progress", detail: "x" });
        const { db } = fakeDb([]);

        expect(await wakeChatForRemoteResults(db, "chat-1", NOW)).toBe("busy");
    });

    it("defers when the person cannot start a run now", async () => {
        store.startAgentRun.mockResolvedValue({ ok: false, kind: "conflict", code: "run_limit_reached", detail: "x" });
        const { db } = fakeDb([]);

        expect(await wakeChatForRemoteResults(db, "chat-1", NOW)).toBe("deferred");
    });

    it("throws when starting the run failed unexpectedly", async () => {
        const boom = new Error("insert failed");
        store.startAgentRun.mockResolvedValue({ ok: false, kind: "error", error: boom });
        const { db } = fakeDb([]);

        await expect(wakeChatForRemoteResults(db, "chat-1", NOW)).rejects.toBe(boom);
    });
});

describe("handleWakeChat", () => {
    it("skips a job without a chat", async () => {
        const { db } = fakeDb([]);
        expect(await handleWakeChat(db, { payload: {} } as unknown as DbJob)).toEqual({ skipped: "no_chat" });
        expect(remote.hasReadyRemoteResults).not.toHaveBeenCalled();
    });

    it("reports the wake outcome for the job's chat", async () => {
        remote.hasReadyRemoteResults.mockResolvedValue(false);
        const { db } = fakeDb([]);
        expect(await handleWakeChat(db, { payload: { chatId: "chat-1" } } as unknown as DbJob)).toEqual({ outcome: "nothing" });
        expect(remote.hasReadyRemoteResults).toHaveBeenCalledWith(db, "chat-1");
    });
});
