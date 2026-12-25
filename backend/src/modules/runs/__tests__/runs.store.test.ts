import { beforeEach, describe, expect, it, vi } from "vitest";

const chat = vi.hoisted(() => ({
    createChat: vi.fn(async () => ({ ok: true, id: "chat-new" })),
    deleteChat: vi.fn(async () => undefined),
    updateChatTitle: vi.fn(async () => ({ ok: true })),
}));
const enqueue = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../../chat/chat.service", () => chat);
vi.mock("../../../lib/dbq/enqueue", () => ({ enqueueDbJob: enqueue }));
const cancelTasks = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../../../lib/a2a/agents", () => ({ cancelChatRemoteTasks: cancelTasks }));
/** Chats the owner can no longer read; every other chat is readable. */
const unreadable = vi.hoisted(() => new Set<string>());
vi.mock("../../../lib/access", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../../lib/access")>()),
    readableChatIds: vi.fn(async (_db: unknown, ids: Iterable<string>) => new Set([...ids].filter((id) => !unreadable.has(id)))),
}));

import type { Db } from "../../../lib/supabase";
import { cancelAgentRun, countWaitingRuns, listAgentRuns, startAgentRun, viewAgentRun } from "../runs.store";

type Answers = {
    deletionRequested?: boolean;
    openForClient?: number;
    activeForUser?: number;
    insertError?: { code: string; message?: string } | null;
};

function db(answers: Answers): Db {
    return {
        from(table: string) {
            const query: Record<string, unknown> = {};
            let counting = false;
            let filters: Record<string, unknown> = {};
            let inserting = false;
            for (const method of ["eq", "in", "filter", "order", "limit"])
                query[method] = (key: string, value: unknown) => ((filters = { ...filters, [key]: value }), query);
            query.select = (_columns: string, options?: { count?: string }) => ((counting = !!options?.count), query);
            query.insert = () => ((inserting = true), query);
            query.update = () => query;
            query.maybeSingle = async () => ({
                data: table === "user_profiles" && answers.deletionRequested ? { account_deletion_requested_at: "2026-12-01" } : null,
                error: null,
            });
            query.single = async () =>
                inserting && answers.insertError
                    ? { data: null, error: answers.insertError }
                    : { data: { id: "run-1", chat_id: "chat-new", status: "queued" }, error: null };
            query.then = (resolve: (value: unknown) => unknown) => {
                const count = counting
                    ? filters.a2a_client_id
                        ? (answers.openForClient ?? 0)
                        : (answers.activeForUser ?? 0)
                    : null;
                return Promise.resolve({ data: [], count, error: null }).then(resolve);
            };
            return query;
        },
    } as unknown as Db;
}

const base = {
    owner: { userId: "user-1", orgId: null },
    userEmail: "owner@example.test",
    prompt: "Do it",
    title: "Do it",
    projectId: null,
};

beforeEach(() => {
    vi.clearAllMocks();
    unreadable.clear();
});

describe("startAgentRun", () => {
    it("starts a run in a new chat and enqueues its job once", async () => {
        const started = await startAgentRun(db({}), { ...base, source: "schedule", scheduleId: "s-1" });
        expect(started).toMatchObject({ ok: true, data: { id: "run-1" } });
        expect(enqueue).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ dedupeKey: "agent.run:run-1" }));
    });

    it("refuses an account that asked to be deleted", async () => {
        const started = await startAgentRun(db({ deletionRequested: true }), { ...base, source: "a2a", a2aClientId: "c-1" });
        expect(started).toMatchObject({ ok: false, code: "account_deletion_pending" });
        expect(chat.createChat).not.toHaveBeenCalled();
    });

    it("caps the unfinished runs of one incoming agent, waiting ones included", async () => {
        const started = await startAgentRun(db({ openForClient: 20 }), { ...base, source: "a2a", a2aClientId: "c-1" });
        expect(started).toMatchObject({ ok: false, code: "run_limit_reached" });
    });

    it("turns a limit a concurrent start reached first into run_limit_reached and removes the new chat", async () => {
        const started = await startAgentRun(db({ insertError: { code: "23514", message: "run_limit_reached" } }), {
            ...base,
            source: "schedule",
            scheduleId: "s-1",
        });
        expect(started).toMatchObject({ ok: false, kind: "conflict", code: "run_limit_reached" });
        expect(chat.deleteChat).toHaveBeenCalledWith(expect.anything(), { chatId: "chat-new" });
        expect(enqueue).not.toHaveBeenCalled();
    });

    it("turns a lost race for the open-run slot into a conflict and removes the new chat", async () => {
        const schedule = await startAgentRun(db({ insertError: { code: "23505" } }), {
            ...base,
            source: "schedule",
            scheduleId: "s-1",
        });
        expect(schedule).toMatchObject({ ok: false, kind: "conflict", code: "schedule_run_active" });
        expect(chat.deleteChat).toHaveBeenCalledWith(expect.anything(), { chatId: "chat-new" });

        const context = await startAgentRun(db({ insertError: { code: "23505" } }), {
            ...base,
            source: "a2a",
            a2aClientId: "c-1",
            chatId: "chat-old",
        });
        expect(context).toMatchObject({ ok: false, kind: "conflict", code: "turn_in_progress" });
        expect(enqueue).not.toHaveBeenCalled();
    });
});

describe("listAgentRuns", () => {
    type Read = { table: string; calls: [string, unknown[]][]; select?: string };

    const row = (id: string, status = "completed", createdAt = "2026-12-24T08:00:00.123456+00:00") => ({
        id,
        chat_id: `chat-${id}`,
        source: "schedule",
        prompt: "What was asked",
        status,
        error_code: null,
        assistant_message_id: null,
        answer_excerpt: `Answer of ${id}`,
        expires_at: null,
        started_at: null,
        finished_at: null,
        created_at: createdAt,
        chats: { title: "Briefing", project_id: null },
        agent_run_schedules: { name: "Briefing" },
        a2a_clients: null,
    });

    /** Answers the waiting-for-the-person read with `waiting` and the page read with `page`. */
    function pageDb(waiting: unknown[], page: unknown[]) {
        const reads: Read[] = [];
        const db = {
            from(table: string) {
                const read: Read = { table, calls: [] };
                reads.push(read);
                const query: Record<string, unknown> = {};
                for (const method of ["select", "eq", "neq", "in", "or", "filter", "order", "limit", "range", "gt"])
                    query[method] = (...args: unknown[]) => (read.calls.push([method, args]), query);
                const called = (method: string, first?: unknown) =>
                    read.calls.some(([name, args]) => name === method && (first === undefined || args[0] === first));
                query.then = (resolve: (value: unknown) => unknown) => {
                    // The settle read (status in the waiting statuses) finds nothing to settle;
                    // the waiting runs are read in pages until an empty one.
                    const offset = read.calls.find(([name]) => name === "range")?.[1][0] as number | undefined;
                    const data = called("in", "status") ? [] : called("neq") ? page : offset ? [] : waiting;
                    return Promise.resolve({ data, error: null }).then(resolve);
                };
                return query;
            },
        } as unknown as Db;
        return { db, reads };
    }
    const owner = { userId: "user-1", orgId: null };

    it("starts the first page with every run that waits for the person, then pages the rest", async () => {
        const { db } = pageDb([row("w-1", "waiting_for_user")], [row("r-1"), row("r-2"), row("r-3")]);
        const result = await listAgentRuns(db, owner, { before: null, limit: 2 });
        expect(result.ok && result.data.runs.map((run) => [run.id, run.answer_excerpt])).toEqual([
            ["w-1", "Answer of w-1"],
            ["r-1", "Answer of r-1"],
            ["r-2", "Answer of r-2"],
        ]);
        // Three came back for a page of two: another page follows from r-2.
        expect(result.ok && result.data.next).toEqual({ createdAt: "2026-12-24T08:00:00.123456+00:00", id: "r-2" });
    });

    it("leaves out runs whose chat the owner can no longer read, keeping the cursor on the rows read", async () => {
        unreadable.add("chat-w-1");
        unreadable.add("chat-r-2");
        const { db } = pageDb([row("w-1", "waiting_for_user")], [row("r-1"), row("r-2"), row("r-3")]);
        const result = await listAgentRuns(db, owner, { before: null, limit: 2 });
        expect(result.ok && result.data.runs.map((run) => run.id)).toEqual(["r-1"]);
        expect(result.ok && result.data.next).toMatchObject({ id: "r-2" });
    });

    it("counts only the waiting runs whose chat the owner can still read", async () => {
        unreadable.add("chat-w-2");
        const { db } = pageDb([row("w-1", "waiting_for_user"), row("w-2", "waiting_for_user")], []);
        expect(await countWaitingRuns(db, owner)).toEqual({ ok: true, data: { waiting: 1 } });
    });

    it("ends without a next page when the rest fits", async () => {
        const { db } = pageDb([], [row("r-1")]);
        const result = await listAgentRuns(db, owner, { before: null, limit: 2 });
        expect(result.ok && result.data.next).toBeNull();
    });

    it("reads a later page after the cursor, without the waiting runs again", async () => {
        const { db, reads } = pageDb([row("w-1", "waiting_for_user")], [row("r-3")]);
        const before = { createdAt: "2026-12-24T08:00:00.123456+00:00", id: "00000000-0000-4000-8000-000000000002" };
        const result = await listAgentRuns(db, owner, { before, limit: 2 });
        expect(result.ok && result.data.runs.map((run) => run.id)).toEqual(["r-3"]);
        expect(reads).toHaveLength(1);
        expect(reads[0].calls).toContainEqual([
            "or",
            [`created_at.lt."${before.createdAt}",and(created_at.eq."${before.createdAt}",id.lt.${before.id})`],
        ]);
        expect(reads[0].calls).toContainEqual(["limit", [3]]);
    });
});

describe("viewAgentRun", () => {
    const RUN_ID = "4df573e3-1280-4738-a379-7e7529a767a0";
    const owner = { userId: "user-1", orgId: null };

    /** Finds the run only when the read is scoped to its owner. */
    function viewDb(stored: Record<string, unknown> | null) {
        const reads: [string, unknown[]][][] = [];
        const db = {
            from() {
                const calls: [string, unknown[]][] = [];
                reads.push(calls);
                const query: Record<string, unknown> = {};
                for (const method of ["select", "eq", "in", "filter"])
                    query[method] = (...args: unknown[]) => (calls.push([method, args]), query);
                query.maybeSingle = async () => ({ data: stored, error: null });
                return query;
            },
        } as unknown as Db;
        return { db, reads };
    }

    it("reads the run only among the owner's runs in the workspace", async () => {
        const stored = {
            id: RUN_ID,
            chat_id: "chat-1",
            source: "schedule",
            prompt: "What was asked",
            status: "completed",
            error_code: null,
            assistant_message_id: "answer-1",
            answer_excerpt: "The answer",
            expires_at: null,
            started_at: null,
            finished_at: null,
            created_at: "2026-11-20T08:00:00Z",
            chats: { title: "Briefing", project_id: null },
            agent_run_schedules: { name: "Briefing" },
            a2a_clients: null,
        };
        const { db, reads } = viewDb(stored);
        const result = await viewAgentRun(db, owner, RUN_ID);
        expect(result.ok && [result.data.id, result.data.chat_title, result.data.answer_excerpt]).toEqual([
            RUN_ID,
            "Briefing",
            "The answer",
        ]);
        expect(reads[0]).toContainEqual(["eq", ["user_id", "user-1"]]);
        expect(reads[0].some(([method]) => method === "filter")).toBe(true);
    });

    it("answers not found for a run whose chat the owner can no longer read", async () => {
        unreadable.add("chat-1");
        const stored = { id: RUN_ID, chat_id: "chat-1", status: "completed", created_at: "2026-11-20T08:00:00Z", chats: null };
        expect(await viewAgentRun(viewDb(stored).db, owner, RUN_ID)).toMatchObject({ ok: false, kind: "not_found" });
    });

    it("answers not found for an id that is not a UUID or not the owner's", async () => {
        expect(await viewAgentRun(viewDb(null).db, owner, "run-1)")).toMatchObject({ ok: false, kind: "not_found" });
        expect(await viewAgentRun(viewDb(null).db, owner, RUN_ID)).toMatchObject({ ok: false, kind: "not_found" });
    });
});

describe("cancelAgentRun", () => {
    const RUN_ID = "4df573e3-1280-4738-a379-7e7529a767a0";
    const owner = { userId: "user-1", orgId: null };
    const CANCELLED_AT = "2026-12-25T09:00:00.000Z";

    /** The run as stored; the cancel update matches only while it is open. */
    function cancelDb(status: string): Db {
        return {
            from() {
                const query: Record<string, unknown> = {};
                let updating = false;
                for (const method of ["select", "eq", "in", "filter"]) query[method] = () => query;
                query.update = () => ((updating = true), query);
                query.maybeSingle = async () => ({
                    data: { id: RUN_ID, chat_id: "chat-1", status, finished_at: status === "canceled" ? CANCELLED_AT : null },
                    error: null,
                });
                query.then = (resolve: (value: unknown) => unknown) =>
                    Promise.resolve({
                        data: updating && ["queued", "running", "waiting_for_user", "waiting_for_agents"].includes(status) ? [{ id: RUN_ID }] : [],
                        error: null,
                    }).then(resolve);
                return query;
            },
        } as unknown as Db;
    }

    it("cancels an open run and its chat's remote tasks", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        try {
            vi.setSystemTime(new Date("2026-12-25T10:00:00.000Z"));
            const db = cancelDb("waiting_for_agents");
            // The update takes a moment to commit; a task inserted meanwhile is covered.
            const from = db.from.bind(db);
            (db as unknown as { from: typeof from }).from = (table: string) => {
                const query = from(table) as unknown as Record<string, unknown>;
                const update = query.update as (...args: unknown[]) => unknown;
                query.update = (...args: unknown[]) => (vi.setSystemTime(new Date("2026-12-25T10:00:00.250Z")), update(...args));
                return query as never;
            };
            expect(await cancelAgentRun(db, owner, RUN_ID)).toEqual({ ok: true, data: { status: "canceled" } });
            expect(cancelTasks).toHaveBeenCalledWith(expect.anything(), "chat-1", { createdBy: "2026-12-25T10:00:00.250Z" });
        } finally {
            vi.useRealTimers();
        }
    });

    it("finishes the remote-task step again when the run is already cancelled, for the tasks recorded by then", async () => {
        expect(await cancelAgentRun(cancelDb("canceled"), owner, RUN_ID)).toEqual({ ok: true, data: { status: "canceled" } });
        // A later run's tasks in the same chat are left alone.
        expect(cancelTasks).toHaveBeenCalledWith(expect.anything(), "chat-1", { createdBy: CANCELLED_AT });
    });

    it("refuses a run that finished otherwise", async () => {
        expect(await cancelAgentRun(cancelDb("completed"), owner, RUN_ID)).toMatchObject({ ok: false, code: "run_finished" });
        expect(cancelTasks).not.toHaveBeenCalled();
    });
});
