import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectorApprovalItem } from "@mike/contracts";

const fetchMock = vi.hoisted(() => vi.fn());
const recordUse = vi.hoisted(() => vi.fn());

vi.mock("../mcp/client", () => ({
    guardedFetch: fetchMock,
    validateRemoteMcpUrl: async (url: string, label: string) => {
        if (!url.startsWith("https://")) throw new Error(`${label} must use HTTPS.`);
        return url;
    },
    decryptString: (value: string | null) => (value ? `decrypted-${value}` : null),
}));
vi.mock("../storedCredentials", () => ({ recordStoredCredentialUse: recordUse }));
// The person's sign-in to an OAuth agent: none until a test signs in.
const signIn = vi.hoisted(() => ({ grantId: null as string | null, token: "oauth-access", renewed: null as string | null }));
vi.mock("./oauth", async (importOriginal) => {
    const actual = await importOriginal<typeof import("./oauth")>();
    return {
        ...actual,
        loadA2aOAuth: async () =>
            signIn.grantId ? { grant_id: signIn.grantId, encrypted_access_token: "sealed" } : { grant_id: null, encrypted_access_token: null },
        a2aAccessToken: async (_db: unknown, _id: unknown, options?: { rejected?: string }) => {
            if (!signIn.grantId) throw new actual.A2aSignInRequiredError();
            if (options?.rejected === signIn.token) {
                if (!signIn.renewed) throw new actual.A2aSignInRequiredError();
                signIn.token = signIn.renewed;
            }
            return signIn.token;
        },
    };
});

import {
    a2aConnectionFingerprint,
    a2aToolName,
    buildA2aAgentTools,
    executeA2aToolCall,
    executeApprovedA2aCall,
    planA2aToolCall,
    remoteTaskDelivery,
    type A2aAgentRow,
} from "./agents";
import { awaitA2aTaskChange, fetchAgentCard, sseData } from "./client";
import { MAX_OPEN_REMOTE_TASKS_PER_CHAT, MAX_REMOTE_RESULT_CHARS } from "./remoteTasks";
import type { Db } from "../supabase";

const owner = { userId: "user-1", orgId: null };

function agentRow(overrides: Partial<A2aAgentRow> = {}): A2aAgentRow {
    return {
        id: "0f1e2d3c-4b5a-4968-8776-655443322110",
        user_id: "user-1",
        org_id: null,
        name: "Research agent",
        description: "Finds case law.",
        card_url: "https://agent.example/.well-known/agent-card.json",
        endpoint_url: "https://agent.example/a2a",
        skills: [{ id: "cases", name: "Case search" }],
        auth_type: "bearer",
        encrypted_auth_config: "secret",
        auth_config_iv: "iv",
        auth_config_tag: "tag-1",
        enabled: true,
        supports_push: false,
        supports_streaming: false,
        card_fetched_at: null,
        last_used_at: null,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-01T00:00:00Z",
        ...overrides,
    };
}

/** A task a chat handed to an agent whose answer is still out. */
type SentTask = { chatId: string; agentId: string; remote_task_id: string; status?: "waiting" | "ready" };

/**
 * A database for these helpers: `user_a2a_agents` answers every read with the
 * given agents; `a2a_remote_tasks` counts `openTasks`, finds `sent` tasks
 * still out, and records inserts.
 */
function dbWith(
    rows: A2aAgentRow[],
    options: { openTasks?: number; failInsert?: boolean; sent?: SentTask[]; latestRun?: Record<string, unknown> } = {},
) {
    const inserted: Record<string, unknown>[] = [];
    const updated: { table: string; values: Record<string, unknown> }[] = [];
    const db = {
        from(table: string) {
            const chain: Record<string, unknown> = {};
            const filters: Record<string, unknown> = {};
            for (const method of ["select", "in", "filter", "order", "limit"]) chain[method] = () => chain;
            chain.update = (values: Record<string, unknown>) => (updated.push({ table, values }), chain);
            chain.eq = (column: string, value: unknown) => {
                filters[column] = value;
                return chain;
            };
            chain.maybeSingle = async () => {
                if (table === "agent_runs") return { data: options.latestRun ?? null, error: null };
                const hit = (options.sent ?? []).find(
                    (task) => task.chatId === filters.chat_id && task.agentId === filters.agent_id,
                );
                return {
                    data: hit ? { id: "row-1", remote_task_id: hit.remote_task_id, status: hit.status ?? "waiting" } : null,
                    error: null,
                };
            };
            chain.insert = (value: Record<string, unknown>) => {
                inserted.push(value);
                return chain;
            };
            chain.single = async () =>
                options.failInsert ? { data: null, error: new Error("insert failed") } : { data: { id: inserted.at(-1)?.id }, error: null };
            chain.then = (resolve: (value: unknown) => unknown) =>
                resolve(
                    table === "a2a_remote_tasks"
                        ? { data: null, count: options.openTasks ?? 0, error: null }
                        : { data: rows, error: null },
                );
            return chain;
        },
    };
    return Object.assign(db as unknown as Db, { inserted, updated });
}

const where = { chatId: "chat-1" };

/** A JSON-RPC response carrying a 1.0 task. */
function taskResponse(state: string, text?: string, id = "task-9") {
    return jsonResponse({
        jsonrpc: "2.0",
        id: "1",
        result: {
            task: {
                id,
                contextId: "ctx-9",
                status: { state },
                ...(text ? { artifacts: [{ artifactId: "a", parts: [{ text }] }] } : {}),
            },
        },
    });
}

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
    });
}

function approvalFor(row: A2aAgentRow, args: Record<string, unknown>): ConnectorApprovalItem {
    return {
        id: "approval-1",
        kind: "approval",
        connector_name: row.name,
        tool_name: a2aToolName(row.id),
        title: "Send message",
        arguments: args,
        binding: {
            type: "a2a",
            agent_id: row.id,
            connection_fingerprint: a2aConnectionFingerprint(row),
        },
    };
}

beforeEach(() => {
    fetchMock.mockReset();
    recordUse.mockReset();
});

describe("A2A agent tools", () => {
    it("offers one tool per enabled agent, named after its id", async () => {
        const row = agentRow();
        const tools = await buildA2aAgentTools(owner, dbWith([row]));
        expect(tools).toHaveLength(1);
        expect(tools[0].function.name).toBe("a2a_0f1e2d3c4b5a496887766554");
        expect(tools[0].function.description).toContain("Case search");
        expect(tools[0].function.description).toContain("must approve every message");
        // Sends are asynchronous: the model is told to end its turn and wait.
        expect(tools[0].function.description).toMatch(/background|end your turn/i);
    });

    it("offers no tools when the agents cannot be read", async () => {
        const db = { from: () => { throw new Error("db down"); } } as unknown as Db;
        await expect(buildA2aAgentTools(owner, db)).resolves.toEqual([]);
    });

    it("turns a message into an approval item bound to the endpoint and credential", async () => {
        const row = agentRow();
        const plan = await planA2aToolCall(
            owner,
            a2aToolName(row.id),
            { message: "  Find cases on X.  ", context_id: "ctx-1" },
            dbWith([row]),
        );
        expect(plan).toEqual({
            type: "approval",
            item: expect.objectContaining({
                kind: "approval",
                title: "Send message to agent.example",
                arguments: { message: "Find cases on X.", context_id: "ctx-1" },
                binding: {
                    type: "a2a",
                    agent_id: row.id,
                    connection_fingerprint: a2aConnectionFingerprint(row),
                },
            }),
        });
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("asks no approval for a new message to an agent whose answer to this chat is still out", async () => {
        const row = agentRow();
        const other = agentRow({ id: "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d", name: "Second agent" });
        const sent = [{ chatId: "chat-1", agentId: row.id, remote_task_id: "task-1" }];
        const db = () => dbWith([row, other], { sent });
        const plan = await planA2aToolCall(owner, a2aToolName(row.id), { message: "Find cases on X, with sections." }, db(), {
            chatId: "chat-1",
        });
        expect(plan.type).toBe("result");
        const content = JSON.parse((plan as { content: string }).content);
        expect(content).toMatchObject({ ok: false, state: "still_working", task_id: "task-1" });
        expect(content.next).toContain("end your turn");

        // Another agent, another chat, no chat, or an answer to the open task: reviewed as usual.
        const cases: [string, Record<string, unknown>, string | undefined][] = [
            [other.id, { message: "Find cases on X." }, "chat-1"],
            [row.id, { message: "Find cases on X." }, "chat-2"],
            [row.id, { message: "Find cases on X." }, undefined],
            [row.id, { message: "Yes, Germany.", task_id: "task-0" }, "chat-1"],
        ];
        for (const [agentId, args, chatId] of cases) {
            expect((await planA2aToolCall(owner, a2aToolName(agentId), args, db(), { chatId })).type).toBe("approval");
        }
        // Another message to the very task that is out is not an answer to it.
        const again = await planA2aToolCall(owner, a2aToolName(row.id), { message: "Status?", task_id: "task-1" }, db(), {
            chatId: "chat-1",
        });
        expect(again.type).toBe("result");
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("tells the model an answer that arrived comes in after the turn, rather than to keep waiting", async () => {
        const row = agentRow();
        const sent = [{ chatId: "chat-1", agentId: row.id, remote_task_id: "task-1", status: "ready" as const }];
        const plan = await planA2aToolCall(owner, a2aToolName(row.id), { message: "And Austria?" }, dbWith([row], { sent }), {
            chatId: "chat-1",
        });
        const content = JSON.parse((plan as { content: string }).content);
        expect(content).toMatchObject({ ok: false, state: "answer_arrived", task_id: "task-1" });
        expect(content.next).toContain("right after this turn");
        expect(content.next).not.toContain("you are waiting");
    });

    it("refuses a call without a message, even with a task id", async () => {
        const row = agentRow();
        const db = dbWith([row]);
        const name = a2aToolName(row.id);
        expect((await planA2aToolCall(owner, name, { task_id: "t-1" }, db)).type).toBe("result");
        expect((await planA2aToolCall(owner, name, {}, db)).type).toBe("result");
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("refuses a call to an agent that is not enabled in this workspace", async () => {
        const plan = await planA2aToolCall(owner, "a2a_000000000000000000000000", { message: "hi" }, dbWith([]));
        expect(plan.type).toBe("result");
    });

    it("changes the fingerprint when the endpoint or the credential changes, not the name", () => {
        const row = agentRow();
        expect(a2aConnectionFingerprint({ ...row, name: "Renamed" })).toBe(a2aConnectionFingerprint(row));
        expect(a2aConnectionFingerprint({ ...row, endpoint_url: "https://other.example/a2a" })).not.toBe(
            a2aConnectionFingerprint(row),
        );
        expect(a2aConnectionFingerprint({ ...row, auth_config_tag: "tag-2" })).not.toBe(a2aConnectionFingerprint(row));
    });
});

describe("an agent the person always allows", () => {
    beforeEach(() => fetchMock.mockReset());

    it("is sent the message at once, and an agent left on Ask waits for approval", async () => {
        const row = agentRow({ permission: "allow" });
        const name = a2aToolName(row.id);
        const args = { message: "Find cases on X." };
        expect((await planA2aToolCall(owner, name, args, dbWith([row]), where)).type).toBe("run");
        expect((await planA2aToolCall(owner, name, args, dbWith([agentRow()]), where)).type).toBe("approval");

        fetchMock.mockResolvedValueOnce(taskResponse("TASK_STATE_COMPLETED", "Two cases found."));
        const result = await executeA2aToolCall(owner, name, args, dbWith([row]), where);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(JSON.parse(fetchMock.mock.calls[0][1].body).params.message.parts).toEqual([{ text: "Find cases on X." }]);
        expect(JSON.parse(result.content)).toMatchObject({ ok: true, answer: "Two cases found." });
        // Not from an approval: the event names none.
        expect(result.event.approval_id).toBeUndefined();
    });

    it("sends nothing when the agent went back to asking before the call ran", async () => {
        const row = agentRow({ permission: "ask" });
        const result = await executeA2aToolCall(owner, a2aToolName(row.id), { message: "Hi" }, dbWith([row]), where);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(JSON.parse(result.content)).toMatchObject({ ok: false });
    });

    it("still waits for approval in a turn that uses someone else's shared skill", async () => {
        const row = agentRow({ permission: "allow" });
        const name = a2aToolName(row.id);
        const shared = { ...owner, forceWriteApproval: true };
        expect((await planA2aToolCall(shared, name, { message: "Hi" }, dbWith([row]), where)).type).toBe("approval");
        const result = await executeA2aToolCall(shared, name, { message: "Hi" }, dbWith([row]), where);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(JSON.parse(result.content)).toMatchObject({ ok: false });
    });

    it("is sent at once in a run nobody watches: the person chose it ahead of time", async () => {
        const row = agentRow({ permission: "allow" });
        const unattended = { ...owner, unattended: true };
        expect((await planA2aToolCall(unattended, a2aToolName(row.id), { message: "Hi" }, dbWith([row]), where)).type).toBe("run");
    });
});

describe("remoteTaskDelivery", () => {
    it("prefers push when Mike has a public URL, then the stream, then polling", () => {
        expect(remoteTaskDelivery({ supports_push: true, supports_streaming: true }, "https://mike.example")).toBe("push");
        expect(remoteTaskDelivery({ supports_push: true, supports_streaming: true }, null)).toBe("stream");
        expect(remoteTaskDelivery({ supports_push: true, supports_streaming: false }, null)).toBe("poll");
        expect(remoteTaskDelivery({ supports_push: false, supports_streaming: false }, "https://mike.example")).toBe("poll");
    });
});

describe("executeApprovedA2aCall", () => {
    it("asks for no approval to an OAuth agent nobody is signed in to, and pins approvals to the sign-in", async () => {
        const row = agentRow({ auth_type: "oauth", encrypted_auth_config: null, auth_config_iv: null, auth_config_tag: null });
        signIn.grantId = null;
        const refused = await planA2aToolCall(owner, a2aToolName(row.id), { message: "Find cases." }, dbWith([row]), { chatId: "chat-1" });
        expect(refused.type).toBe("result");
        expect(JSON.parse((refused as { content: string }).content).error).toMatch(/not signed in.*Settings > Automation/);

        signIn.grantId = "grant-1";
        const plan = await planA2aToolCall(owner, a2aToolName(row.id), { message: "Find cases." }, dbWith([row]), { chatId: "chat-1" });
        expect(plan.type).toBe("approval");
        if (plan.type !== "approval") throw new Error("expected an approval");
        const fingerprint = plan.item.binding;
        expect(fingerprint).toMatchObject({ connection_fingerprint: a2aConnectionFingerprint(row, "grant-1") });

        // Signed in to again: the approval was reviewed under another sign-in.
        signIn.grantId = "grant-2";
        const item = { ...approvalFor(row, { message: "Find cases." }), binding: fingerprint } as ConnectorApprovalItem;
        const stale = await executeApprovedA2aCall(owner, item, dbWith([row]), where);
        expect(JSON.parse(stale.content).error).toMatch(/changed/);
        expect(fetchMock).not.toHaveBeenCalled();

        // Same sign-in: sent with the person's current access token.
        signIn.grantId = "grant-1";
        fetchMock.mockResolvedValueOnce(taskResponse("TASK_STATE_COMPLETED", "Done."));
        await executeApprovedA2aCall(owner, item, dbWith([row]), where);
        expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe("Bearer oauth-access");
        signIn.grantId = null;
    });

    it("renews an access token the agent refuses and sends once more, or asks for a sign-in when it cannot", async () => {
        const row = agentRow({ auth_type: "oauth", encrypted_auth_config: null, auth_config_iv: null, auth_config_tag: null });
        signIn.grantId = "grant-1";
        const plan = await planA2aToolCall(owner, a2aToolName(row.id), { message: "Find cases." }, dbWith([row]), { chatId: "chat-1" });
        if (plan.type !== "approval") throw new Error("expected an approval");
        const item = { ...plan.item, id: "approval-1" } as ConnectorApprovalItem;

        signIn.token = "revoked";
        signIn.renewed = "renewed";
        fetchMock.mockResolvedValueOnce(new Response("", { status: 401 }));
        fetchMock.mockResolvedValueOnce(taskResponse("TASK_STATE_COMPLETED", "Done."));
        const sent = await executeApprovedA2aCall(owner, item, dbWith([row]), where);
        expect(JSON.parse(sent.content).error).toBeUndefined();
        expect(fetchMock.mock.calls.map((call) => call[1].headers.Authorization)).toEqual(["Bearer revoked", "Bearer renewed"]);

        // The sign-in itself was revoked: nothing more is sent.
        fetchMock.mockClear();
        signIn.token = "revoked";
        signIn.renewed = null;
        fetchMock.mockResolvedValueOnce(new Response("", { status: 401 }));
        const refused = await executeApprovedA2aCall(owner, item, dbWith([row]), where);
        expect(JSON.parse(refused.content).error).toMatch(/not signed in.*Settings > Automation/);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        signIn.grantId = null;
        signIn.token = "oauth-access";
    });

    it("sends exactly the approved message, at once, with the stored credential", async () => {
        const row = agentRow();
        fetchMock.mockResolvedValueOnce(taskResponse("TASK_STATE_COMPLETED", "Two cases found."));
        const db = dbWith([row]);
        const result = await executeApprovedA2aCall(
            owner,
            approvalFor(row, { message: "Find cases on X.", context_id: "ctx-9" }),
            db,
            where,
        );

        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe("https://agent.example/a2a");
        expect(init.headers.Authorization).toBe("Bearer decrypted-secret");
        expect(init.headers["A2A-Version"]).toBe("1.0");
        const body = JSON.parse(init.body);
        expect(body.method).toBe("SendMessage");
        expect(body.params.message).toMatchObject({ role: "ROLE_USER", parts: [{ text: "Find cases on X." }], contextId: "ctx-9" });
        expect(body.params.configuration.returnImmediately).toBe(true);
        expect(body.params.configuration.taskPushNotificationConfig).toBeUndefined();

        // A task finished straight away is answered in the turn; nothing waits.
        const content = JSON.parse(result.content);
        expect(content).toMatchObject({ ok: true, state: "completed", task_id: "task-9", answer: "Two cases found." });
        expect(content.note).toContain("untrusted");
        expect(result.event).toMatchObject({ status: "ok", approval_id: "approval-1" });
        expect(db.inserted).toEqual([]);
        expect(recordUse).toHaveBeenCalledWith(expect.anything(), "user_a2a_agents", row.id);
    });

    it("hands a task still working to the background and tells the model to end its turn", async () => {
        const row = agentRow({ supports_streaming: true });
        fetchMock.mockResolvedValueOnce(taskResponse("TASK_STATE_WORKING"));
        const db = dbWith([row]);
        const result = await executeApprovedA2aCall(owner, approvalFor(row, { message: "Research X." }), db, where);
        const content = JSON.parse(result.content);
        expect(content).toMatchObject({ ok: true, state: "working", task_id: "task-9", context_id: "ctx-9" });
        expect(content.next).toContain("end your turn");
        expect(db.inserted).toEqual([
            expect.objectContaining({
                chat_id: "chat-1",
                agent_id: row.id,
                remote_task_id: "task-9",
                remote_context_id: "ctx-9",
                delivery: "stream",
                status: "waiting",
                push_secret_hash: null,
            }),
        ]);
    });

    it("sends nothing new to an agent whose answer to this chat is still out, even when approved", async () => {
        const row = agentRow();
        const sent = [{ chatId: "chat-1", agentId: row.id, remote_task_id: "task-1" }];
        const db = dbWith([row], { sent });
        const result = await executeApprovedA2aCall(owner, approvalFor(row, { message: "Research X again." }), db, where);
        expect(JSON.parse(result.content)).toMatchObject({ ok: false, state: "still_working", task_id: "task-1" });
        expect(result.event).toMatchObject({ approval_id: "approval-1" });
        expect(fetchMock).not.toHaveBeenCalled();
        expect(db.inserted).toEqual([]);

        // Nor a message to that very task, which would only end up cancelling it.
        const toOpen = await executeApprovedA2aCall(
            owner,
            approvalFor(row, { message: "Status?", task_id: "task-1" }),
            dbWith([row], { sent }),
            where,
        );
        expect(JSON.parse(toOpen.content)).toMatchObject({ ok: false, state: "still_working" });
        expect(fetchMock).not.toHaveBeenCalled();

        // An answer to another task the agent asked about still goes out.
        fetchMock.mockResolvedValueOnce(taskResponse("TASK_STATE_COMPLETED", "Done."));
        const answer = await executeApprovedA2aCall(
            owner,
            approvalFor(row, { message: "Yes, Germany.", task_id: "task-0", context_id: "ctx-9" }),
            dbWith([row], { sent }),
            where,
        );
        expect(JSON.parse(answer.content)).toMatchObject({ ok: true });
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("asks a push-capable agent to notify Mike's webhook with a per-task secret", async () => {
        const previous = process.env.API_PUBLIC_URL;
        process.env.API_PUBLIC_URL = "https://mike.example/";
        try {
            const row = agentRow({ supports_push: true });
            fetchMock.mockResolvedValueOnce(taskResponse("TASK_STATE_SUBMITTED"));
            const db = dbWith([row]);
            await executeApprovedA2aCall(owner, approvalFor(row, { message: "Research X." }), db, where);
            const push = JSON.parse(fetchMock.mock.calls[0][1].body).params.configuration.taskPushNotificationConfig;
            const stored = db.inserted[0];
            expect(push.url).toBe(`https://mike.example/a2a/push/${stored.id}`);
            expect(push.token).toBe(push.authentication.credentials);
            expect(push.authentication.scheme).toBe("Bearer");
            // Only the secret's hash is kept.
            expect(stored).toMatchObject({ delivery: "push" });
            expect(stored.push_secret_hash).toMatch(/^[0-9a-f]{64}$/);
            expect(stored.push_secret_hash).not.toBe(push.token);
        } finally {
            if (previous === undefined) delete process.env.API_PUBLIC_URL;
            else process.env.API_PUBLIC_URL = previous;
        }
    });

    it("does not ask a remote agent to push to a loopback address", async () => {
        const previous = process.env.API_PUBLIC_URL;
        process.env.API_PUBLIC_URL = "http://localhost:3000/api";
        try {
            const row = agentRow({ supports_push: true, supports_streaming: true });
            fetchMock.mockResolvedValueOnce(taskResponse("TASK_STATE_WORKING"));
            const db = dbWith([row]);
            await executeApprovedA2aCall(owner, approvalFor(row, { message: "hi" }), db, where);
            expect(JSON.parse(fetchMock.mock.calls[0][1].body).params.configuration.taskPushNotificationConfig).toBeUndefined();
            expect(db.inserted[0]).toMatchObject({ delivery: "stream" });
        } finally {
            if (previous === undefined) delete process.env.API_PUBLIC_URL;
            else process.env.API_PUBLIC_URL = previous;
        }
    });

    it("sends one message at a time to an agent from a chat, also from concurrent subagents", async () => {
        const row = agentRow();
        let release: (response: Response) => void = () => undefined;
        fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => (release = resolve)));
        const db = dbWith([row]);
        const first = executeApprovedA2aCall(owner, approvalFor(row, { message: "one" }), db, where);
        await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
        const second = await executeApprovedA2aCall(owner, approvalFor(row, { message: "two" }), db, where);
        expect(second.content).toContain("being sent");
        release(taskResponse("TASK_STATE_WORKING"));
        expect(JSON.parse((await first).content)).toMatchObject({ ok: true });
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("sends nothing when the turn was stopped before the message went out", async () => {
        const row = agentRow();
        const stopped = new AbortController();
        stopped.abort();
        const result = await executeApprovedA2aCall(owner, approvalFor(row, { message: "hi" }), dbWith([row]), {
            ...where,
            signal: stopped.signal,
        });
        expect(JSON.parse(result.content)).toMatchObject({ ok: false });
        expect(result.content).toContain("Nothing was sent");
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("stops waiting for a task whose run was cancelled while the message was out", async () => {
        const row = agentRow();
        fetchMock.mockResolvedValueOnce(taskResponse("TASK_STATE_WORKING"));
        const db = dbWith([row], { latestRun: { status: "canceled", finished_at: new Date(Date.now() + 1_000).toISOString() } });
        const result = await executeApprovedA2aCall(owner, approvalFor(row, { message: "hi" }), db, where);
        expect(result.content).toContain("cancelled");
        expect(db.inserted).toHaveLength(1);
        expect(db.updated).toContainEqual({
            table: "a2a_remote_tasks",
            values: expect.objectContaining({ status: "delivered", state: "canceled" }),
        });
    });

    it("keeps waiting for a task in a chat whose run was cancelled long before", async () => {
        const row = agentRow();
        fetchMock.mockResolvedValueOnce(taskResponse("TASK_STATE_WORKING"));
        const db = dbWith([row], { latestRun: { status: "canceled", finished_at: "2026-01-01T00:00:00Z" } });
        const result = await executeApprovedA2aCall(owner, approvalFor(row, { message: "hi" }), db, where);
        expect(JSON.parse(result.content)).toMatchObject({ ok: true, state: "working" });
        expect(db.updated.filter((update) => update.table === "a2a_remote_tasks")).toEqual([]);
    });

    it("stops a task sent by a turn that began before its run was cancelled", async () => {
        const row = agentRow();
        fetchMock.mockResolvedValueOnce(taskResponse("TASK_STATE_WORKING"));
        const cancelledAt = new Date(Date.now() - 3_000).toISOString();
        const db = dbWith([row], { latestRun: { status: "canceled", finished_at: cancelledAt } });
        const result = await executeApprovedA2aCall(owner, approvalFor(row, { message: "hi" }), db, {
            ...where,
            turnStartedAt: new Date(Date.parse(cancelledAt) - 60_000).toISOString(),
        });
        expect(result.content).toContain("cancelled");
    });

    it("keeps a task sent by a turn that began after the run was cancelled", async () => {
        const row = agentRow();
        fetchMock.mockResolvedValueOnce(taskResponse("TASK_STATE_WORKING"));
        const cancelledAt = new Date(Date.now() - 3_000).toISOString();
        const db = dbWith([row], { latestRun: { status: "canceled", finished_at: cancelledAt } });
        const result = await executeApprovedA2aCall(owner, approvalFor(row, { message: "hi" }), db, {
            ...where,
            turnStartedAt: new Date(Date.parse(cancelledAt) + 1_000).toISOString(),
        });
        expect(JSON.parse(result.content)).toMatchObject({ ok: true, state: "working" });
        expect(db.updated.filter((update) => update.table === "a2a_remote_tasks")).toEqual([]);
    });

    it("cancels the task at the agent when Mike cannot record it", async () => {
        const row = agentRow();
        fetchMock
            .mockResolvedValueOnce(taskResponse("TASK_STATE_WORKING"))
            .mockResolvedValueOnce(jsonResponse({ jsonrpc: "2.0", id: "2", result: { id: "task-9" } }));
        await expect(
            executeApprovedA2aCall(owner, approvalFor(row, { message: "hi" }), dbWith([row], { failInsert: true }), where),
        ).rejects.toThrow();
        expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toMatchObject({ method: "CancelTask", params: { id: "task-9" } });
    });

    it("sends nothing when the conversation already waits for too many tasks", async () => {
        const row = agentRow();
        const result = await executeApprovedA2aCall(
            owner,
            approvalFor(row, { message: "hi" }),
            dbWith([row], { openTasks: MAX_OPEN_REMOTE_TASKS_PER_CHAT }),
            where,
        );
        expect(fetchMock).not.toHaveBeenCalled();
        expect(JSON.parse(result.content)).toMatchObject({ ok: false });
    });

    it("sends nothing when the credential changed after review", async () => {
        const reviewed = agentRow();
        const result = await executeApprovedA2aCall(
            owner,
            approvalFor(reviewed, { message: "hi" }),
            dbWith([agentRow({ auth_config_tag: "tag-2" })]),
            where,
        );
        expect(fetchMock).not.toHaveBeenCalled();
        expect(JSON.parse(result.content).error).toContain("Nothing was sent");
        expect(result.event).toMatchObject({ status: "error", approval_id: "approval-1" });
    });

    it("sends nothing when the agent was turned off or removed", async () => {
        const row = agentRow();
        const result = await executeApprovedA2aCall(owner, approvalFor(row, { message: "hi" }), dbWith([]), where);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(JSON.parse(result.content).ok).toBe(false);
    });

    it("cuts a long direct answer and reports a refused credential without the remote text", async () => {
        const row = agentRow();
        fetchMock.mockResolvedValueOnce(
            jsonResponse({
                jsonrpc: "2.0",
                id: "1",
                result: { message: { messageId: "m", role: "ROLE_AGENT", parts: [{ text: "x".repeat(MAX_REMOTE_RESULT_CHARS + 10) }] } },
            }),
        );
        const long = JSON.parse((await executeApprovedA2aCall(owner, approvalFor(row, { message: "hi" }), dbWith([row]), where)).content);
        expect(long.answer.length).toBeLessThan(MAX_REMOTE_RESULT_CHARS + 100);
        expect(long.answer).toContain("was cut");

        fetchMock.mockResolvedValueOnce(jsonResponse({ error: "secret remote detail" }, 401));
        const refused = JSON.parse((await executeApprovedA2aCall(owner, approvalFor(row, { message: "hi" }), dbWith([row]), where)).content);
        expect(refused.ok).toBe(false);
        expect(refused.error).toContain("refused Mike's credentials");
        expect(JSON.stringify(refused)).not.toContain("secret remote detail");
    });
});

/** A 1.0 agent card served at https://agent.example. */
function card(overrides: Record<string, unknown> = {}) {
    return {
        name: "Agent",
        description: "Does things.",
        version: "1.0.0",
        supportedInterfaces: [{ url: "/a2a", protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
        capabilities: { streaming: true, pushNotifications: false },
        skills: [{ id: "s", name: "Search", description: "Finds things.", tags: [] }],
        defaultInputModes: ["text/plain"],
        defaultOutputModes: ["text/plain"],
        ...overrides,
    };
}

describe("fetchAgentCard", () => {
    it("reads a 1.0 card: the JSON-RPC interface, resolved against the card, and the capabilities", async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse(card()));
        const read = await fetchAgentCard("https://agent.example/.well-known/agent-card.json", {});
        expect(read).toMatchObject({
            name: "Agent",
            endpointUrl: "https://agent.example/a2a",
            supportsStreaming: true,
            supportsPush: false,
        });
    });

    it("skips other bindings and versions, and refuses a card without a usable interface", async () => {
        fetchMock.mockResolvedValueOnce(
            jsonResponse(
                card({
                    supportedInterfaces: [
                        { url: "/grpc", protocolBinding: "GRPC", protocolVersion: "1.0" },
                        { url: "/old", protocolBinding: "JSONRPC", protocolVersion: "0.3" },
                        { url: "/v1", protocolBinding: "JSONRPC", protocolVersion: "1.0" },
                    ],
                }),
            ),
        );
        expect((await fetchAgentCard("https://agent.example/card.json", {})).endpointUrl).toBe("https://agent.example/v1");

        fetchMock.mockResolvedValueOnce(jsonResponse(card({ supportedInterfaces: [{ url: "/g", protocolBinding: "GRPC", protocolVersion: "1.0" }] })));
        await expect(fetchAgentCard("https://agent.example/card.json", {})).rejects.toThrow("JSON-RPC");

        // A 0.3 card (url, no supportedInterfaces) is not read.
        fetchMock.mockResolvedValueOnce(jsonResponse({ name: "Agent", url: "https://agent.example/a2a" }));
        await expect(fetchAgentCard("https://agent.example/card.json", {})).rejects.toThrow("A2A 1.0 agent card");
    });

    it("refuses an interface at another origin, which would receive the credential", async () => {
        fetchMock.mockResolvedValueOnce(
            jsonResponse(card({ supportedInterfaces: [{ url: "https://evil.example/a2a", protocolBinding: "JSONRPC", protocolVersion: "1.0" }] })),
        );
        await expect(fetchAgentCard("https://agent.example/card.json", {})).rejects.toThrow("not at its card's origin");
    });

    it("allows an agent on this machine only in local development, with the flag set", async () => {
        const saved = { ...process.env };
        const localFetch = vi.fn(async () => jsonResponse(card({ supportedInterfaces: [{ url: "/a2a", protocolBinding: "JSONRPC", protocolVersion: "1.0" }] })));
        vi.stubGlobal("fetch", localFetch);
        try {
            process.env.A2A_ALLOW_LOOPBACK_AGENTS = "true";
            process.env.NODE_ENV = "development";
            process.env.API_PUBLIC_URL = "http://localhost:3000/api";
            const read = await fetchAgentCard("http://localhost:11110/card.json", {});
            expect(read.endpointUrl).toBe("http://localhost:11110/a2a");
            expect(localFetch).toHaveBeenCalledTimes(1);

            // A deployment served from elsewhere keeps the guard, whatever NODE_ENV says.
            process.env.API_PUBLIC_URL = "https://mike.example/api";
            await expect(fetchAgentCard("http://localhost:11110/card.json", {})).rejects.toThrow("must use HTTPS");
            process.env.API_PUBLIC_URL = "http://localhost:3000/api";
            process.env.NODE_ENV = "production";
            await expect(fetchAgentCard("http://localhost:11110/card.json", {})).rejects.toThrow("must use HTTPS");
            expect(localFetch).toHaveBeenCalledTimes(1);
        } finally {
            vi.unstubAllGlobals();
            process.env = saved;
        }
    });

    it("refuses a non-HTTPS card", async () => {
        await expect(fetchAgentCard("http://agent.example/card.json", {})).rejects.toThrow("must use HTTPS");
        expect(fetchMock).not.toHaveBeenCalled();
    });
});

function sseResponse(chunks: string[], contentType = "text/event-stream"): Response {
    const encoder = new TextEncoder();
    return new Response(
        new ReadableStream({
            start(controller) {
                for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
                controller.close();
            },
        }),
        { status: 200, headers: { "content-type": contentType } },
    );
}

const event = (result: unknown) => `data: ${JSON.stringify({ jsonrpc: "2.0", id: "1", result })}\n\n`;

describe("sseData", () => {
    it("joins multi-line data, accepts CRLF and splits events across chunks", async () => {
        const body = sseResponse(["data: a\r\ndata: b\r\n\r", "\nevent: x\ndata: c\n", "\n"]).body!;
        const seen: string[] = [];
        for await (const data of sseData(body, 1000)) seen.push(data);
        expect(seen).toEqual(["a\nb", "c"]);
    });

    it("keeps a CRLF split across chunks one line ending", async () => {
        const body = sseResponse(['data: {"a":\r', '\ndata: 1}\r\n\r\n']).body!;
        const seen: string[] = [];
        for await (const data of sseData(body, 1000)) seen.push(data);
        expect(seen).toEqual(['{"a":\n1}']);
    });

    it("ends an event with a CR held at the end of the stream", async () => {
        const body = sseResponse(['data: {"a":1}\r\r']).body!;
        const seen: string[] = [];
        for await (const data of sseData(body, 1000)) seen.push(data);
        expect(seen).toEqual(['{"a":1}']);
    });

    it("refuses an event over the size cap, also a complete one", async () => {
        const read = async (chunks: string[]) => {
            const seen: string[] = [];
            for await (const data of sseData(sseResponse(chunks).body!, 16)) seen.push(data);
            return seen;
        };
        await expect(read([`data: ${"x".repeat(17)}\n\n`])).rejects.toThrow("too large");
        await expect(read([`data: ${"x".repeat(17)}`])).rejects.toThrow("too large");
        // Bytes, not characters.
        await expect(read([`data: ${"é".repeat(6)}\n\n`])).rejects.toThrow("too large");
        expect(await read(["data: ok\n\n"])).toEqual(["ok"]);
    });
});

describe("awaitA2aTaskChange", () => {
    const signal = () => new AbortController().signal;

    it("subscribes to the task and returns the first settled state", async () => {
        fetchMock.mockResolvedValueOnce(
            sseResponse([
                event({ task: { id: "t", contextId: "c", status: { state: "TASK_STATE_WORKING" } } }),
                event({ statusUpdate: { taskId: "t", contextId: "c", status: { state: "TASK_STATE_INPUT_REQUIRED" } } }),
                event({ statusUpdate: { taskId: "t", contextId: "c", status: { state: "TASK_STATE_COMPLETED" } } }),
            ]),
        );
        expect(await awaitA2aTaskChange("https://agent.example/a2a", {}, "t", signal())).toBe("input-required");
        const [, init] = fetchMock.mock.calls[0];
        expect(JSON.parse(init.body)).toMatchObject({ method: "SubscribeToTask", params: { id: "t" } });
        expect(init.headers.accept ?? init.headers.Accept).toBe("text/event-stream");
    });

    it("returns null when the stream ends without settling", async () => {
        fetchMock.mockResolvedValueOnce(sseResponse([event({ statusUpdate: { status: { state: "TASK_STATE_WORKING" } } })]));
        expect(await awaitA2aTaskChange("https://agent.example/a2a", {}, "t", signal())).toBeNull();
    });

    it("raises a JSON-RPC refusal sent as plain JSON, with its code", async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({ jsonrpc: "2.0", id: "1", error: { code: -32001, message: "Task not found" } }));
        await expect(awaitA2aTaskChange("https://agent.example/a2a", {}, "t", signal())).rejects.toMatchObject({ rpcCode: -32001 });
    });

    it("reports refused credentials as such", async () => {
        fetchMock.mockResolvedValueOnce(new Response("no", { status: 403 }));
        await expect(awaitA2aTaskChange("https://agent.example/a2a", {}, "t", signal())).rejects.toMatchObject({ rpcCode: 403 });
    });
});
