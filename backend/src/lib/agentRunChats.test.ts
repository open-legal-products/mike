import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("./dbq/enqueue", () => ({ enqueueDbJob: vi.fn(async () => undefined) }));

import { enqueueDbJob } from "./dbq/enqueue";
import {
    answerExcerpt,
    afterChatTurn,
    assistantAnswerText,
    chatActivity,
    checkRunChatTurn,
    openRunStatus,
    remoteAnswersHeld,
    runChatStateOf,
    settleRunsForChat,
} from "./agentRunChats";

type Row = Record<string, unknown>;

/**
 * A small database for these helpers. Filters are applied to the table's
 * rows; `order` sorts by created_at (ISO strings compare as text). Updates
 * change the matched rows in place and are recorded.
 */
function fakeDb(tables: { agent_runs?: Row[]; chat_messages?: Row[]; a2a_remote_tasks?: Row[] }) {
    const updates: { table: string; id: unknown; values: Row }[] = [];
    const db = {
        from(table: string) {
            const all = (tables as Record<string, Row[] | undefined>)[table] ?? [];
            const tests: ((row: Row) => boolean)[] = [];
            let values: Row | null = null;
            let descending = false;
            let limit = Infinity;
            let head = false;
            const rows = () => {
                const found = all.filter((row) => tests.every((test) => test(row)));
                const sorted = [...found].sort((a, b) => String(a.created_at ?? "").localeCompare(String(b.created_at ?? "")));
                if (descending) sorted.reverse();
                return sorted.slice(0, limit);
            };
            const query: Record<string, unknown> = {
                select: (_columns?: string, options?: { head?: boolean }) => ((head = !!options?.head), query),
                order: (_column: string, options?: { ascending?: boolean }) => ((descending = options?.ascending === false), query),
                limit: (count: number) => ((limit = count), query),
                update: (next: Row) => ((values = next), query),
                eq: (key: string, value: unknown) => (tests.push((row) => row[key] === value), query),
                in: (key: string, list: unknown[]) => (tests.push((row) => list.includes(row[key])), query),
                is: (key: string, value: unknown) => (tests.push((row) => (row[key] ?? null) === value), query),
                not: (key: string, _op: string, value: unknown) => (tests.push((row) => (row[key] ?? null) !== value), query),
                gte: (key: string, value: string) => (tests.push((row) => typeof row[key] === "string" && (row[key] as string) >= value), query),
                lte: (key: string, value: string) => (tests.push((row) => typeof row[key] === "string" && (row[key] as string) <= value), query),
                maybeSingle: async () => ({ data: rows()[0] ?? null, error: null }),
                then: (resolve: (value: unknown) => unknown) => {
                    if (values) {
                        const matched = rows();
                        for (const row of matched) {
                            updates.push({ table, id: row.id, values });
                            Object.assign(row, values);
                        }
                        return Promise.resolve({ data: matched.map((row) => ({ id: row.id })), error: null }).then(resolve);
                    }
                    const found = rows();
                    return Promise.resolve({ data: head ? null : found, count: found.length, error: null }).then(resolve);
                },
            };
            return query;
        },
    };
    return { db: db as never, updates };
}

const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();

const ask = { type: "ask_inputs", event_id: "ask-1", items: [] };
const answered = [ask, { type: "ask_inputs_response", ask_event_id: "ask-1", responses: [] }, { type: "content", text: "Done." }];

describe("runChatStateOf", () => {
    const ask = { type: "ask_inputs", event_id: "ask-1", items: [] };

    it("waits while a question is unanswered", () => {
        expect(runChatStateOf([{ type: "content", text: "Before I send it:" }, ask])).toBe("waiting");
    });

    it("is continuing between the answer and its continuation", () => {
        expect(runChatStateOf([ask, { type: "ask_inputs_response", ask_event_id: "ask-1", responses: [] }])).toBe(
            "continuing",
        );
    });

    it("is settled once the continuation is stored", () => {
        expect(
            runChatStateOf([
                ask,
                { type: "ask_inputs_response", ask_event_id: "ask-1", responses: [] },
                { type: "content", text: "Sent." },
            ]),
        ).toBe("settled");
    });

    it("waits for a second question asked in the continuation", () => {
        expect(
            runChatStateOf([
                ask,
                { type: "ask_inputs_response", ask_event_id: "ask-1", responses: [] },
                { type: "ask_inputs", event_id: "ask-2", items: [] },
            ]),
        ).toBe("waiting");
    });

    it("is settled for an answer with no question, or no events", () => {
        expect(runChatStateOf([{ type: "content", text: "Done." }])).toBe("settled");
        // A continuation that never wrote anything back counts as lost once
        // it is older than any turn, so the run and the chat do not hang.
        const answeredAt = "2026-12-23T10:00:00Z";
        const pending = [ask, { type: "ask_inputs_response", ask_event_id: "ask-1", responses: [], recorded_at: answeredAt }];
        expect(runChatStateOf(pending, Date.parse(answeredAt) + 60_000)).toBe("continuing");
        expect(runChatStateOf(pending, Date.parse(answeredAt) + 16 * 60_000)).toBe("settled");
        expect(runChatStateOf(null)).toBe("settled");
    });
});

describe("assistantAnswerText", () => {
    it("joins prose", () => {
        expect(assistantAnswerText([{ type: "content", text: "A" }, { type: "reasoning", text: "x" }, { type: "content", text: "B" }])).toBe("AB");
    });

    it("includes cards with their titles when the answer wrote cards", () => {
        expect(
            assistantAnswerText([
                { type: "content", text: "Intro" },
                { type: "text_card", title: "Draft", text: "Body" },
            ]),
        ).toBe("Intro\n\nDraft\nBody");
    });
});

describe("answerExcerpt", () => {
    it("keeps blocks apart and drops Markdown marks", () => {
        expect(answerExcerpt([
            { type: "reasoning", text: "Think." },
            { type: "content", text: "Now I'll create the case:" },
            { type: "mcp_tool_call", tool_name: "stp_ltck_create_case" },
            { type: "content", text: "## Result\n\n**Cancelled.** See [the case](https://x.test/c) and `get_case`.\n\n- one\n- _two_" },
        ])).toBe("Now I'll create the case: Result Cancelled. See the case and get_case. one two");
    });

    it("includes text cards and flattens tables", () => {
        expect(answerExcerpt([
            { type: "text_card", title: "Draft", text: "| A | B |\n|---|---|\n| 1 | 2 |" },
        ])).toBe("A B 1 2");
    });

    it("cuts a long answer at a word", () => {
        const excerpt = answerExcerpt([{ type: "content", text: "word ".repeat(100) }]);
        expect(excerpt?.endsWith("word…")).toBe(true);
        expect(excerpt!.length).toBeLessThanOrEqual(241);
    });

    it("stays fast on long runs of blank lines", () => {
        const started = Date.now();
        expect(answerExcerpt([{ type: "content", text: `Intro${"\n".repeat(5000)}Done` }])).toBe("Intro Done");
        expect(Date.now() - started).toBeLessThan(200);
    });

    it("is null without text", () => {
        expect(answerExcerpt([{ type: "ask_inputs", items: [] }])).toBeNull();
        expect(answerExcerpt(null)).toBeNull();
    });
});

describe("checkRunChatTurn", () => {
    it("lets an ordinary chat through", async () => {
        expect(await checkRunChatTurn(fakeDb({}).db, "chat", { answeringMessageId: null })).toEqual({
            ok: true,
            forceConnectorApproval: false,
        });
    });

    it.each(["queued", "running"])("refuses a turn while the run is %s", async (status) => {
        const { db } = fakeDb({ agent_runs: [{ id: "r", chat_id: "chat", status, created_at: at(1) }] });
        expect(await checkRunChatTurn(db, "chat", { answeringMessageId: null })).toMatchObject({
            ok: false,
            status: 409,
            code: "turn_in_progress",
        });
    });

    it.each(["expired", "canceled"])("refuses answers to a question asked while a run that is now %s was open", async (status) => {
        const { db } = fakeDb({
            agent_runs: [{ id: "r", chat_id: "chat", status, created_at: at(30), finished_at: at(5) }],
            chat_messages: [{ id: "m-1", chat_id: "chat", role: "assistant", created_at: at(20) }],
        });
        expect(await checkRunChatTurn(db, "chat", { answeringMessageId: "m-1" })).toMatchObject({
            ok: false,
            code: "run_closed",
        });
        // A new message in the chat is still allowed, and its writes wait for approval.
        expect(await checkRunChatTurn(db, "chat", { answeringMessageId: null })).toEqual({
            ok: true,
            forceConnectorApproval: true,
        });
    });

    it("keeps an older run's questions closed after a later run finished, and leaves the later run's open", async () => {
        const { db } = fakeDb({
            agent_runs: [
                { id: "old", chat_id: "chat", status: "canceled", created_at: at(60), finished_at: at(40) },
                { id: "new", chat_id: "chat", status: "completed", created_at: at(30), finished_at: at(10) },
            ],
            chat_messages: [
                { id: "m-1", chat_id: "chat", role: "assistant", created_at: at(50) },
                { id: "m-2", chat_id: "chat", role: "assistant", created_at: at(20) },
            ],
        });
        expect(await checkRunChatTurn(db, "chat", { answeringMessageId: "m-1" })).toMatchObject({ code: "run_closed" });
        expect(await checkRunChatTurn(db, "chat", { answeringMessageId: "m-2" })).toMatchObject({ ok: true });
    });

    it("lets the person answer a waiting run's question, and every connector write in its chat waits for approval", async () => {
        const { db } = fakeDb({
            agent_runs: [{ id: "r", chat_id: "chat", status: "waiting_for_user", created_at: at(5) }],
            chat_messages: [{ id: "m-1", chat_id: "chat", role: "assistant", created_at: at(4) }],
        });
        expect(await checkRunChatTurn(db, "chat", { answeringMessageId: "m-1" })).toEqual({
            ok: true,
            forceConnectorApproval: true,
        });
    });
});

describe("chatActivity", () => {
    it("is generating while a young reserved answer has no content yet", async () => {
        const { db } = fakeDb({ chat_messages: [{ id: "m", chat_id: "chat", role: "assistant", content: null, created_at: at(1) }] });
        expect(await chatActivity(db, "chat")).toEqual({ state: "generating" });
    });

    it("ignores a reservation old enough to belong to a crashed turn", async () => {
        const { db } = fakeDb({ chat_messages: [{ id: "m", chat_id: "chat", role: "assistant", content: null, created_at: at(60) }] });
        expect(await chatActivity(db, "chat")).toEqual({ state: "idle", latest: null });
    });

    it("is waiting when the latest answer asks something, and idle once it is answered", async () => {
        const messages: Row[] = [{ id: "m", chat_id: "chat", role: "assistant", content: [ask], created_at: at(2) }];
        const { db } = fakeDb({ chat_messages: messages });
        expect(await chatActivity(db, "chat")).toMatchObject({ state: "waiting", latest: { id: "m" } });
        messages[0].content = answered;
        expect(await chatActivity(db, "chat")).toMatchObject({ state: "idle", latest: { id: "m" } });
    });
});

describe("settleRunsForChat", () => {
    const run = (status: string): Row => ({ id: "r", chat_id: "chat", status, assistant_message_id: "m-1", created_at: at(30) });

    it("completes a run with the chat's latest answer once nothing waits", async () => {
        const waiting = run("waiting_for_user");
        const { db } = fakeDb({
            agent_runs: [waiting],
            chat_messages: [
                { id: "m-1", chat_id: "chat", role: "assistant", content: answered, created_at: at(20) },
                { id: "m-2", chat_id: "chat", role: "assistant", content: [{ type: "content", text: "Other topic." }], created_at: at(10) },
            ],
        });
        expect(await settleRunsForChat(db, "chat")).toBe(1);
        // The person moving on does not cancel the run: its answer is the chat's latest.
        expect(waiting).toMatchObject({ status: "completed", assistant_message_id: "m-2", answer_excerpt: "Other topic." });
    });

    it("keeps a run waiting while its question is open", async () => {
        const waiting = run("waiting_for_user");
        const { db } = fakeDb({
            agent_runs: [waiting],
            chat_messages: [{ id: "m-1", chat_id: "chat", role: "assistant", content: [ask], created_at: at(20) }],
        });
        expect(await settleRunsForChat(db, "chat")).toBe(0);
        expect(waiting.status).toBe("waiting_for_user");
    });

    it("moves to a new question and restarts the wait", async () => {
        const waiting = run("waiting_for_agents");
        const { db } = fakeDb({
            agent_runs: [waiting],
            chat_messages: [{ id: "m-3", chat_id: "chat", role: "assistant", content: [ask], created_at: at(1) }],
        });
        expect(await settleRunsForChat(db, "chat")).toBe(1);
        expect(waiting).toMatchObject({ status: "waiting_for_user", assistant_message_id: "m-3", answer_excerpt: null });
        expect(typeof waiting.expires_at).toBe("string");
    });

    it("restarts the wait for a follow-up question appended to the same answer", async () => {
        const waiting = { ...run("waiting_for_user"), waiting_since: at(60), expires_at: at(-60) };
        const followUp = [
            ask,
            { type: "ask_inputs_response", ask_event_id: "ask-1", responses: [], recorded_at: at(5) },
            { type: "ask_inputs", event_id: "ask-2", items: [] },
        ];
        const { db } = fakeDb({
            agent_runs: [waiting],
            chat_messages: [{ id: "m-1", chat_id: "chat", role: "assistant", content: followUp, created_at: at(20) }],
        });
        expect(await settleRunsForChat(db, "chat")).toBe(1);
        expect(Date.parse(waiting.waiting_since as string)).toBeGreaterThan(Date.parse(at(1)));
        // Polling the same unanswered question keeps its deadline.
        expect(await settleRunsForChat(db, "chat")).toBe(0);
    });

    it("waits for remote agents while they hold tasks, then completes", async () => {
        const waiting = run("waiting_for_user");
        const tasks: Row[] = [{ id: "t", chat_id: "chat", status: "waiting" }];
        const { db } = fakeDb({
            agent_runs: [waiting],
            chat_messages: [{ id: "m-1", chat_id: "chat", role: "assistant", content: answered, created_at: at(20) }],
            a2a_remote_tasks: tasks,
        });
        await settleRunsForChat(db, "chat");
        expect(waiting).toMatchObject({ status: "waiting_for_agents", expires_at: null });
        tasks[0].status = "delivered";
        await settleRunsForChat(db, "chat");
        expect(waiting.status).toBe("completed");
    });

    it("leaves runs alone while a turn generates", async () => {
        const waiting = run("waiting_for_user");
        const { db } = fakeDb({
            agent_runs: [waiting],
            chat_messages: [{ id: "m-2", chat_id: "chat", role: "assistant", content: null, created_at: at(1) }],
        });
        expect(await settleRunsForChat(db, "chat")).toBe(0);
        expect(waiting.status).toBe("waiting_for_user");
    });
});

describe("afterChatTurn", () => {
    it("asks the worker to wake the chat when results wait, once per chat", async () => {
        vi.mocked(enqueueDbJob).mockClear();
        const { db } = fakeDb({ a2a_remote_tasks: [{ id: "t", chat_id: "chat", status: "ready" }] });
        await afterChatTurn(db, "chat");
        expect(enqueueDbJob).toHaveBeenCalledWith(db, expect.objectContaining({
            kind: "agent.wake_chat",
            payload: { chatId: "chat" },
            dedupeKey: "agent.wake_chat:chat",
        }));
    });

    it("does not wake a chat with nothing ready", async () => {
        vi.mocked(enqueueDbJob).mockClear();
        await afterChatTurn(fakeDb({ a2a_remote_tasks: [{ id: "t", chat_id: "chat", status: "waiting" }] }).db, "chat");
        expect(enqueueDbJob).not.toHaveBeenCalled();
    });
});

describe("openRunStatus", () => {
    it("reports the open run, or remote agents' tasks in a chat without one", async () => {
        expect(await openRunStatus(fakeDb({}).db, "chat")).toBeNull();
        expect(
            await openRunStatus(fakeDb({ agent_runs: [{ id: "r", chat_id: "chat", status: "running", created_at: at(1) }] }).db, "chat"),
        ).toBe("running");
        expect(
            await openRunStatus(fakeDb({ a2a_remote_tasks: [{ id: "t", chat_id: "chat", status: "waiting" }] }).db, "chat"),
        ).toBe("waiting_for_agents");
        expect(
            await openRunStatus(
                fakeDb({
                    agent_runs: [{ id: "r", chat_id: "chat", status: "completed", created_at: at(1) }],
                    a2a_remote_tasks: [{ id: "t", chat_id: "chat", status: "delivered" }],
                }).db,
                "chat",
            ),
        ).toBeNull();
    });

    it("counts answers about to be taken in, not answers held for the person", async () => {
        const ready = [{ id: "t", chat_id: "chat", status: "ready" }];
        const asking = { id: "m", chat_id: "chat", role: "assistant", content: [ask], created_at: at(1) };
        // Idle chat: the wake is on its way, so the tab keeps following.
        expect(await openRunStatus(fakeDb({ a2a_remote_tasks: ready }).db, "chat")).toBe("waiting_for_agents");
        // The chat asks the person: nothing comes until they reply.
        expect(await openRunStatus(fakeDb({ chat_messages: [asking], a2a_remote_tasks: ready }).db, "chat")).toBeNull();
        expect(
            await openRunStatus(
                fakeDb({
                    agent_runs: [{ id: "r", chat_id: "chat", status: "waiting_for_user", created_at: at(1) }],
                    chat_messages: [asking],
                    a2a_remote_tasks: ready,
                }).db,
                "chat",
            ),
        ).toBe("waiting_for_user");
    });
});

describe("remoteAnswersHeld", () => {
    const asking = { id: "m", chat_id: "chat", role: "assistant", content: [ask], created_at: at(1) };
    const done = { ...asking, content: answered };

    it("holds answers that are in while the chat asks the person something", async () => {
        const tasks = (status: string) => [{ id: "t", chat_id: "chat", status }];
        expect(await remoteAnswersHeld(fakeDb({ chat_messages: [asking], a2a_remote_tasks: tasks("ready") }).db, "chat")).toBe(true);
        // Answered chat: the answers are taken in now, nothing is held.
        expect(await remoteAnswersHeld(fakeDb({ chat_messages: [done], a2a_remote_tasks: tasks("ready") }).db, "chat")).toBe(false);
        // Still working, or already taken in: nothing to hold.
        expect(await remoteAnswersHeld(fakeDb({ chat_messages: [asking], a2a_remote_tasks: tasks("waiting") }).db, "chat")).toBe(false);
        expect(await remoteAnswersHeld(fakeDb({ chat_messages: [asking], a2a_remote_tasks: tasks("delivered") }).db, "chat")).toBe(false);
    });
});

describe("the answer's single-use claim", () => {
    const backendRoot = resolve(__dirname, "../..");
    const claimIn = (file: string) => {
        const sql = readFileSync(resolve(backendRoot, file), "utf8");
        const marker = "create or replace function public.append_chat_ask_inputs_response(";
        const start = sql.lastIndexOf(marker);
        expect(start).toBeGreaterThanOrEqual(0);
        return sql.slice(start, sql.indexOf("\n$$;", start));
    };

    it("refuses a question of a run cancelled or expired since it was asked, in the claim itself", () => {
        const fresh = claimIn("schema.sql");
        expect(fresh).toBe(claimIn("migrations/20261225_03_agent_runs_and_a2a.sql"));
        expect(fresh).toContain("return 'run_canceled'");
        expect(fresh).toContain("return 'run_expired'");
        // Checked under the message's row lock, before the append.
        expect(fresh.indexOf("for update")).toBeLessThan(fresh.indexOf("run_canceled"));
        expect(fresh.indexOf("run_canceled")).toBeLessThan(fresh.indexOf("update public.chat_messages"));
    });
});
