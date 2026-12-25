import { beforeEach, describe, expect, it, vi } from "vitest";

const turn = vi.hoisted(() => ({ runUnattendedChatTurn: vi.fn() }));
const store = vi.hoisted(() => ({
    startAgentRun: vi.fn(),
    runOwnerEmail: vi.fn(async () => "owner@example.test"),
}));
vi.mock("../../chat/chat.service", () => turn);
vi.mock("../runs.store", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../runs.store")>()),
    startAgentRun: store.startAgentRun,
    runOwnerEmail: store.runOwnerEmail,
}));
vi.mock("../../../lib/observability/sentry", () => ({ reportError: vi.fn() }));
const remote = vi.hoisted(() => ({
    takeReadyRemoteResults: vi.fn(async () => [] as { id: string }[]),
    returnTakenRemoteResults: vi.fn(async () => undefined),
    countOpenRemoteTasks: vi.fn(async () => 0),
}));
vi.mock("../../../lib/a2a/remoteTasks", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../../lib/a2a/remoteTasks")>()),
    ...remote,
}));
vi.mock("../runs.wake", () => ({ wakeChatForRemoteResults: vi.fn(async () => "nothing") }));

import type { Db } from "../../../lib/supabase";
import type { DbJob } from "../../../lib/dbq/types";
import { handleAgentRun, runAgentRunSweep } from "../runs.execute";
import { startDueSchedules } from "../runs.schedules";

type Query = {
    table: string;
    op: "select" | "update" | "insert" | "delete";
    values?: Record<string, unknown>;
    filters: [string, string, unknown][];
};

/**
 * A database that records every query and answers each with `respond`. A
 * query is answered when awaited, or at maybeSingle().
 */
function recordingDb(respond: (query: Query) => unknown) {
    const queries: Query[] = [];
    const db = {
        from(table: string) {
            const query: Query = { table, op: "select", filters: [] };
            const builder: Record<string, unknown> = {};
            const answer = () => {
                queries.push(query);
                return Promise.resolve({ data: respond(query) ?? null, error: null });
            };
            builder.select = () => builder;
            builder.update = (values: Record<string, unknown>) => ((query.op = "update"), (query.values = values), builder);
            builder.insert = (values: Record<string, unknown>) => ((query.op = "insert"), (query.values = values), builder);
            builder.delete = () => ((query.op = "delete"), builder);
            for (const method of ["eq", "lte", "lt", "gte", "is", "in", "order", "limit", "filter", "range"])
                builder[method] = (column: string, ...rest: unknown[]) => (query.filters.push([method, column, rest[0]]), builder);
            builder.maybeSingle = answer;
            builder.then = (resolve: (value: unknown) => unknown, reject: (error: unknown) => unknown) =>
                answer().then(resolve, reject);
            return builder;
        },
    } as unknown as Db;
    return { db, queries };
}

const has = (query: Query, column: string, value: unknown) =>
    query.filters.some(([method, name, given]) => method === "eq" && name === column && given === value);

function job(runId: unknown): DbJob {
    return { payload: { runId } } as unknown as DbJob;
}

const runRow = {
    id: "run-1",
    user_id: "user-1",
    org_id: null,
    chat_id: "chat-1",
    schedule_id: null,
    prompt: "Do it",
    status: "running",
};

beforeEach(() => vi.clearAllMocks());

describe("handleAgentRun", () => {
    it("does nothing when the run was already claimed", async () => {
        const { db } = recordingDb(() => []);
        await expect(handleAgentRun(db, job("run-1"))).resolves.toEqual({ skipped: "not_queued" });
        expect(turn.runUnattendedChatTurn).not.toHaveBeenCalled();
    });

    it("keeps the start of the run's answer on the run", async () => {
        const { db, queries } = recordingDb((query) => {
            if (query.op === "update" && has(query, "status", "queued")) return [runRow];
            if (query.table === "chat_messages" && has(query, "id", "msg-1"))
                return { content: [{ type: "content", text: "**Done.** Two cases changed." }] };
            return null;
        });
        turn.runUnattendedChatTurn.mockResolvedValueOnce({ status: "waiting_for_user", assistantMessageId: "msg-1" });
        await handleAgentRun(db, job("run-1"));
        const finish = queries.find((query) => query.op === "update" && has(query, "status", "running"));
        expect(finish?.values).toMatchObject({ assistant_message_id: "msg-1", answer_excerpt: "Done. Two cases changed." });
    });

    it("records a paused turn as waiting for the person, with an expiry", async () => {
        const { db, queries } = recordingDb((query) =>
            query.op === "update" && has(query, "status", "queued") ? [runRow] : null,
        );
        turn.runUnattendedChatTurn.mockResolvedValueOnce({ status: "waiting_for_user", assistantMessageId: "msg-1" });
        await expect(handleAgentRun(db, job("run-1"))).resolves.toEqual({ status: "waiting_for_user" });

        const finish = queries.find((query) => query.op === "update" && has(query, "status", "running"));
        expect(finish?.values).toMatchObject({ status: "waiting_for_user", assistant_message_id: "msg-1" });
        expect(finish?.values?.finished_at).toBeUndefined();
        const expires = Date.parse(finish?.values?.expires_at as string) - Date.parse(finish?.values?.waiting_since as string);
        expect(expires).toBe(7 * 24 * 60 * 60_000);
    });

    it("fails the run with a static code when the turn throws, and never retries it", async () => {
        const { db, queries } = recordingDb((query) =>
            query.op === "update" && has(query, "status", "queued") ? [runRow] : null,
        );
        turn.runUnattendedChatTurn.mockRejectedValueOnce(new Error("provider said something private"));
        await expect(handleAgentRun(db, job("run-1"))).resolves.toEqual({ status: "failed" });
        const finish = queries.find((query) => query.op === "update" && has(query, "status", "running"));
        expect(finish?.values).toMatchObject({ status: "failed", error_code: "internal_error" });
    });
});

describe("handleAgentRun, a turn that takes remote agents' results in", () => {
    const woken = { ...runRow, assistant_message_id: "msg-0", source: "a2a" };
    const taken = [{ id: "row-1", agent_name: "Legal Twin", remote_task_id: "t", state: "completed", result_text: "Done." }];
    const claimDb = (extra: (query: Query) => unknown = () => null) =>
        recordingDb((query) => (query.op === "update" && has(query, "status", "queued") ? [woken] : extra(query)));
    const finishOf = (queries: Query[]) => queries.find((query) => query.op === "update" && has(query, "status", "running"));

    it("brings the results in as the turn's message, from remote agents", async () => {
        remote.takeReadyRemoteResults.mockResolvedValueOnce(taken);
        const { db } = claimDb();
        turn.runUnattendedChatTurn.mockResolvedValueOnce({ status: "completed", assistantMessageId: "msg-2" });
        await handleAgentRun(db, job("run-1"));
        expect(remote.takeReadyRemoteResults).toHaveBeenCalledWith(db, "chat-1", "run-1", "user-1");
        expect(turn.runUnattendedChatTurn).toHaveBeenCalledWith(
            db,
            expect.objectContaining({ source: "remote_agents", prompt: expect.stringContaining("Legal Twin") }),
        );
        expect(remote.returnTakenRemoteResults).not.toHaveBeenCalled();
    });

    it("waits on, and gives the results back, when the person's own turn got there first", async () => {
        remote.takeReadyRemoteResults.mockResolvedValueOnce(taken);
        const { db, queries } = claimDb();
        turn.runUnattendedChatTurn.mockResolvedValueOnce({ status: "failed", assistantMessageId: null, code: "chat_busy" });
        await handleAgentRun(db, job("run-1"));
        expect(finishOf(queries)?.values).toMatchObject({ status: "waiting_for_agents" });
        expect(remote.returnTakenRemoteResults).toHaveBeenCalledWith(db, "run-1", ["row-1"]);
    });

    it("fails on another refusal, still giving the results back", async () => {
        remote.takeReadyRemoteResults.mockResolvedValueOnce(taken);
        const { db, queries } = claimDb();
        turn.runUnattendedChatTurn.mockResolvedValueOnce({ status: "failed", assistantMessageId: null, code: "model_required" });
        await handleAgentRun(db, job("run-1"));
        expect(finishOf(queries)?.values).toMatchObject({ status: "failed", error_code: "model_required" });
        expect(remote.returnTakenRemoteResults).toHaveBeenCalledWith(db, "run-1", ["row-1"]);
    });

    it("gives the results back when the turn throws before storing them", async () => {
        remote.takeReadyRemoteResults.mockResolvedValueOnce(taken);
        // No remote_results message was stored since the turn began.
        const { db, queries } = claimDb((query) => (query.table === "chat_messages" ? [] : null));
        turn.runUnattendedChatTurn.mockRejectedValueOnce(new Error("boom"));
        await expect(handleAgentRun(db, job("run-1"))).resolves.toEqual({ status: "failed" });
        expect(remote.returnTakenRemoteResults).toHaveBeenCalledWith(db, "run-1", ["row-1"]);
        expect(finishOf(queries)?.values).toMatchObject({ status: "failed", error_code: "internal_error" });
    });

    it("keeps them delivered when the turn threw after storing them", async () => {
        remote.takeReadyRemoteResults.mockResolvedValueOnce(taken);
        const { db } = claimDb((query) => (query.table === "chat_messages" ? [{ id: "user-msg" }] : null));
        turn.runUnattendedChatTurn.mockRejectedValueOnce(new Error("boom"));
        await handleAgentRun(db, job("run-1"));
        expect(remote.returnTakenRemoteResults).not.toHaveBeenCalled();
    });

    it("goes back to waiting when another run took the results first", async () => {
        const { db, queries } = claimDb();
        await expect(handleAgentRun(db, job("run-1"))).resolves.toEqual({ skipped: "no_results" });
        expect(finishOf(queries)?.values).toMatchObject({ status: "waiting_for_agents" });
        expect(turn.runUnattendedChatTurn).not.toHaveBeenCalled();
    });
});

describe("runAgentRunSweep, results a failed run lost", () => {
    const failedRuns = [
        { id: "run-lost", chat_id: "chat-1", started_at: "2026-12-25T10:00:00Z" },
        { id: "run-stored", chat_id: "chat-2", started_at: "2026-12-25T10:00:00Z" },
    ];
    it("gives back results a failed run never stored in its chat, and keeps those it stored", async () => {
        const { db } = recordingDb((query) => {
            if (query.table === "agent_runs" && query.op === "select" && has(query, "status", "failed")) return failedRuns;
            if (query.table === "a2a_remote_tasks" && query.op === "select" && has(query, "status", "delivered"))
                return [
                    { id: "row-1", delivered_run_id: "run-lost", delivered_at: "2026-12-25T10:00:05Z" },
                    { id: "row-2", delivered_run_id: "run-stored", delivered_at: "2026-12-25T10:00:05Z" },
                ];
            if (query.table === "chat_messages") return has(query, "chat_id", "chat-2") ? [{ id: "results" }] : [];
            return [];
        });
        const counts = await runAgentRunSweep(db, new Date("2026-12-25T12:00:00Z"));
        expect(remote.returnTakenRemoteResults).toHaveBeenCalledTimes(1);
        expect(remote.returnTakenRemoteResults).toHaveBeenCalledWith(db, "run-lost", ["row-1"]);
        expect(counts.recoveredResults).toBe(1);
    });

    it("gives back only the results the failed turn took, not those an earlier turn stored", async () => {
        const { db } = recordingDb((query) => {
            if (query.table === "agent_runs" && query.op === "select" && has(query, "status", "failed"))
                return [failedRuns[0]];
            if (query.table === "a2a_remote_tasks" && query.op === "select" && has(query, "status", "delivered"))
                return [
                    { id: "earlier", delivered_run_id: "run-lost", delivered_at: "2026-12-25T09:00:00Z" },
                    { id: "this-turn", delivered_run_id: "run-lost", delivered_at: "2026-12-25T10:00:05Z" },
                ];
            return [];
        });
        await runAgentRunSweep(db, new Date("2026-12-25T12:00:00Z"));
        expect(remote.returnTakenRemoteResults).toHaveBeenCalledWith(db, "run-lost", ["this-turn"]);
    });

    it("reads past a full page of newer failures to reach an older one", async () => {
        const newer = Array.from({ length: 50 }, (_, i) => ({
            id: `newer-${i}`,
            chat_id: `chat-n${i}`,
            started_at: "2026-12-25T11:00:00Z",
        }));
        const older = { id: "older", chat_id: "chat-o", started_at: "2026-12-25T08:00:00Z" };
        const { db } = recordingDb((query) => {
            if (query.table === "agent_runs" && query.op === "select" && has(query, "status", "failed")) {
                // range(from, to) is recorded with `from` in the column slot.
                const from = Number(query.filters.find(([method]) => method === "range")?.[1]);
                return from === 0 ? newer : from === 50 ? [older] : [];
            }
            if (query.table === "a2a_remote_tasks" && query.op === "select" && has(query, "status", "delivered")) {
                const ids = query.filters.find(([method, column]) => method === "in" && column === "delivered_run_id")?.[2];
                return Array.isArray(ids) && ids.includes("older")
                    ? [{ id: "lost", delivered_run_id: "older", delivered_at: "2026-12-25T08:00:05Z" }]
                    : [];
            }
            return [];
        });
        const counts = await runAgentRunSweep(db, new Date("2026-12-25T12:00:00Z"));
        expect(remote.returnTakenRemoteResults).toHaveBeenCalledWith(db, "older", ["lost"]);
        expect(counts.recoveredResults).toBe(1);
    });
});

describe("startDueSchedules", () => {
    const due = {
        id: "sched-1",
        user_id: "user-1",
        org_id: null,
        project_id: null,
        name: "Briefing",
        prompt: "Brief me",
        cron: "0 8 * * *",
        time_zone: "Europe/Berlin",
        model: null,
        enabled: true,
        next_run_at: "2026-12-23T07:00:00.000Z",
    };
    const now = new Date("2026-12-23T07:00:30Z");

    it("claims a due schedule by moving its next run forward, then starts it", async () => {
        const { db, queries } = recordingDb((query) => {
            if (query.table === "agent_run_schedules" && query.op === "select") return [due];
            if (query.table === "agent_run_schedules" && query.op === "update" && has(query, "next_run_at", due.next_run_at))
                return [{ id: due.id }];
            if (query.table === "agent_runs") return [];
            return null;
        });
        store.startAgentRun.mockResolvedValueOnce({ ok: true, data: { id: "run-1" } });
        await expect(startDueSchedules(db, now)).resolves.toEqual({ started: 1, skipped: 0, failed: 0 });

        const claim = queries.find((query) => has(query, "next_run_at", due.next_run_at));
        expect(claim?.values).toEqual({ next_run_at: "2026-12-24T07:00:00.000Z" });
        expect(store.startAgentRun).toHaveBeenCalledWith(
            db,
            expect.objectContaining({ prompt: "Brief me", source: "schedule", scheduleId: "sched-1" }),
        );
    });

    it("starts nothing when another worker claimed the schedule first", async () => {
        const { db } = recordingDb((query) =>
            query.table === "agent_run_schedules" && query.op === "select" ? [due] : [],
        );
        await expect(startDueSchedules(db, now)).resolves.toEqual({ started: 0, skipped: 0, failed: 0 });
        expect(store.startAgentRun).not.toHaveBeenCalled();
    });

    it("skips this time while the schedule's last run is still open", async () => {
        const { db, queries } = recordingDb((query) => {
            if (query.table === "agent_run_schedules" && query.op === "select") return [due];
            if (query.table === "agent_run_schedules" && query.op === "update" && has(query, "next_run_at", due.next_run_at))
                return [{ id: due.id }];
            if (query.table === "agent_runs") return [{ id: "run-open" }];
            return null;
        });
        await expect(startDueSchedules(db, now)).resolves.toEqual({ started: 0, skipped: 1, failed: 0 });
        expect(store.startAgentRun).not.toHaveBeenCalled();
        expect(queries.some((query) => query.values?.last_skipped_at === now.toISOString())).toBe(true);
    });

    it("keeps going after one schedule fails to start", async () => {
        const second = { ...due, id: "sched-2" };
        const { db } = recordingDb((query) => {
            if (query.table === "agent_run_schedules" && query.op === "select") return [due, second];
            if (query.table === "agent_run_schedules" && query.op === "update" && has(query, "next_run_at", due.next_run_at))
                return [{ id: "claimed" }];
            if (query.table === "agent_runs") return [];
            return null;
        });
        store.startAgentRun
            .mockRejectedValueOnce(new Error("insert failed"))
            .mockResolvedValueOnce({ ok: true, data: { id: "run-2" } });
        await expect(startDueSchedules(db, now)).resolves.toEqual({ started: 1, skipped: 0, failed: 1 });
    });

    it("turns off a schedule whose time zone no longer parses", async () => {
        const broken = { ...due, time_zone: "Mars/Olympus" };
        const { db, queries } = recordingDb((query) => {
            if (query.table === "agent_run_schedules" && query.op === "select") return [broken];
            return [];
        });
        await startDueSchedules(db, now);
        const claim = queries.find((query) => has(query, "next_run_at", due.next_run_at));
        expect(claim?.values).toEqual({ next_run_at: null, enabled: false });
    });
});
