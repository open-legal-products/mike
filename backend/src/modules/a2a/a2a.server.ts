// Mike as an A2A server (protocol 1.0, JSON-RPC binding).
//
// Another agent, holding a token a person made in Settings > Automation,
// sends Mike a message; Mike starts a run as that person and answers with an
// A2A task whose id is the run's. The task follows the run:
//
//   queued              → submitted
//   running             → working
//   waiting_for_user    → working, with a status message saying the person
//                         is reviewing it in Mike. The caller cannot answer
//                         it: approvals are the person's alone.
//   waiting_for_agents  → working, with a status message saying Mike waits
//                         for remote agents it handed parts of the work to
//   completed           → completed, the answer as an artifact
//   failed, expired     → failed
//   canceled            → canceled
//
// The answer is the run's chat's latest answer once the run completes: when
// the person keeps talking in the chat instead of answering the run, the
// conversation that follows is the run's, and so is its last answer.
//
// A later message with the same contextId continues the same chat once the
// previous task in it has finished. Only text parts are read; Mike streams
// nothing and sends no push notifications: callers poll GetTask.
import { randomUUID } from "node:crypto";
import {
    A2A_ERRORS,
    A2A_JSONRPC_BINDING,
    A2A_METHODS,
    A2A_PROTOCOL_VERSION,
    fromWireState,
    textOfParts,
    toWireState,
    type A2aAgentCard,
    type A2aMessage,
    type A2aTask,
    type A2aTaskState,
    type JsonRpcError,
} from "../../lib/a2a/protocol";
import { readableChatIds } from "../../lib/access";
import { assistantAnswerText, assistantMessageContent } from "../../lib/agentRunChats";
import type { Db } from "../../lib/supabase";
import {
    cancelAgentRun,
    getAgentRun,
    refreshAgentRun,
    runOwnerEmail,
    settleWaitingRuns,
    startAgentRun,
    type AgentRunRow,
} from "../runs/runs.service";
import type { A2aClientRow } from "./a2a.clients";

/** The longest a SendMessage waits for its task to settle, unless told to return at once. */
const BLOCKING_WAIT_MS = 60_000;
const BLOCKING_POLL_MS = 1_000;
const MAX_PROMPT_CHARS = 20_000;
const MAX_CONTEXT_ID_CHARS = 200;

export class A2aRpcError extends Error {
    constructor(
        readonly code: number,
        message: string,
    ) {
        super(message);
    }
    toJson(): JsonRpcError {
        return { code: this.code, message: this.message };
    }
}

function frontendUrl(): string {
    return (process.env.FRONTEND_URL?.trim() || "http://localhost:3000").replace(/\/+$/, "");
}

/** Mike's agent card, served to anyone: it holds no secret. */
export function mikeAgentCard(apiPublicUrl: string): A2aAgentCard {
    return {
        name: "Mike",
        description:
            "A legal assistant. Each message starts a run in the token owner's Mike workspace. Anything the run wants to do on their behalf waits for them in Mike; the task stays working until they have reviewed it.",
        version: "1.0.0",
        supportedInterfaces: [
            { url: `${apiPublicUrl}/a2a`, protocolBinding: A2A_JSONRPC_BINDING, protocolVersion: A2A_PROTOCOL_VERSION },
        ],
        capabilities: { streaming: false, pushNotifications: false, extendedAgentCard: false },
        defaultInputModes: ["text/plain"],
        defaultOutputModes: ["text/plain"],
        skills: [
            {
                id: "legal-assistant",
                name: "Legal assistant",
                description:
                    "Answers legal questions and works with the documents, projects and connectors of the person who issued the token.",
                tags: ["legal", "documents"],
            },
        ],
        securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: "Bearer" } } },
        securityRequirements: [{ schemes: { bearer: { list: [] } } }],
    };
}

function chatLink(run: AgentRunRow, projectId: string | null): string {
    return projectId
        ? `${frontendUrl()}/projects/${projectId}/assistant/chat/${run.chat_id}`
        : `${frontendUrl()}/assistant/chat/${run.chat_id}`;
}

function agentMessage(text: string, run: AgentRunRow): A2aMessage {
    return {
        messageId: randomUUID(),
        role: "ROLE_AGENT",
        parts: [{ text }],
        contextId: run.a2a_context_id ?? run.chat_id,
        taskId: run.id,
    };
}

/** Why a run failed, for the caller; codes are the run's static ones. */
const FAILURE_TEXT: Record<string, string> = {
    model_required: "The token's owner has no chat model chosen in Mike yet.",
    model_unavailable: "The model the run needs is no longer available in Mike.",
    missing_api_key: "The run's model has no API key in the token owner's workspace.",
    deadline: "The run took too long and was stopped.",
    chat_busy: "The conversation was busy with another answer. Send the message again when it has finished.",
    turn_in_progress: "The conversation was busy with another answer. Send the message again when it has finished.",
};

const STATE: Record<AgentRunRow["status"], A2aTaskState> = {
    queued: "submitted",
    running: "working",
    waiting_for_user: "working",
    waiting_for_agents: "working",
    completed: "completed",
    failed: "failed",
    expired: "failed",
    canceled: "canceled",
};

async function chatProjectId(db: Db, chatId: string): Promise<string | null> {
    const { data, error } = await db.from("chats").select("project_id").eq("id", chatId).maybeSingle();
    if (error) throw error;
    return (data?.project_id as string | null | undefined) ?? null;
}

/** The run as an A2A task, its answer attached once it has one. */
async function taskOf(db: Db, run: AgentRunRow, options: { artifacts?: boolean } = {}): Promise<A2aTask> {
    const task: A2aTask = {
        id: run.id,
        contextId: run.a2a_context_id ?? run.chat_id,
        status: { state: toWireState(STATE[run.status]), timestamp: run.updated_at },
    };
    if (run.status === "waiting_for_user") {
        task.status.message = agentMessage(
            `Waiting for the person who owns this token to review the run in Mike: ${chatLink(run, await chatProjectId(db, run.chat_id))}`,
            run,
        );
    } else if (run.status === "waiting_for_agents") {
        task.status.message = agentMessage(
            "Mike handed parts of the work to other agents and goes on when they answer.",
            run,
        );
    } else if (run.status === "failed" || run.status === "expired") {
        task.status.message = agentMessage(
            run.status === "expired"
                ? "The run waited too long for review and expired."
                : (run.error_code && FAILURE_TEXT[run.error_code]) || "The run could not finish.",
            run,
        );
    } else if (run.status === "canceled") {
        task.status.message = agentMessage("The run was cancelled. Nothing in it will run.", run);
    } else if (run.status === "completed" && options.artifacts !== false) {
        // The chat's answer when the run completed (lib/agentRunChats.ts).
        const content = run.assistant_message_id
            ? await assistantMessageContent(db, run.assistant_message_id)
            : undefined;
        const text = content === undefined ? "" : assistantAnswerText(content);
        task.artifacts = [{ artifactId: `${run.id}-answer`, name: "answer", parts: [{ text }] }];
    }
    return task;
}

async function clientRun(db: Db, client: A2aClientRow, taskId: unknown): Promise<AgentRunRow> {
    if (typeof taskId !== "string" || !taskId) throw new A2aRpcError(A2A_ERRORS.invalidParams, "params.id is required.");
    const run = /^[0-9a-f-]{36}$/i.test(taskId) ? await getAgentRun(db, taskId) : null;
    // Another client's task reads as missing, and so does one whose chat
    // the token's person can no longer read (its answer comes from there).
    if (!run || run.a2a_client_id !== client.id) throw new A2aRpcError(A2A_ERRORS.taskNotFound, "Task not found.");
    if (!(await readableRunChats(db, client, [run])).has(run.chat_id))
        throw new A2aRpcError(A2A_ERRORS.taskNotFound, "Task not found.");
    return refreshAgentRun(db, run);
}

/** The runs' chats the token's person can read now. */
async function readableRunChats(db: Db, client: A2aClientRow, runs: Pick<AgentRunRow, "chat_id">[]): Promise<Set<string>> {
    return readableChatIds(
        db,
        runs.map((run) => run.chat_id),
        client.user_id,
        await runOwnerEmail(db, client.user_id),
    );
}

async function latestContextRun(db: Db, client: A2aClientRow, contextId: string): Promise<AgentRunRow | null> {
    const { data, error } = await db
        .from("agent_runs")
        .select("*")
        .eq("a2a_client_id", client.id)
        .eq("a2a_context_id", contextId)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
    if (error) throw error;
    return data ? refreshAgentRun(db, data as AgentRunRow) : null;
}

/** Statuses a blocking send waits through: the run is still working on its own. */
const MOVING: ReadonlySet<AgentRunRow["status"]> = new Set(["queued", "running", "waiting_for_agents"]);

async function waitForSettle(db: Db, run: AgentRunRow, signal: AbortSignal): Promise<AgentRunRow> {
    const deadline = Date.now() + BLOCKING_WAIT_MS;
    let current = run;
    while (MOVING.has(current.status) && Date.now() < deadline && !signal.aborted) {
        await new Promise((resolve) => setTimeout(resolve, BLOCKING_POLL_MS));
        current = await refreshAgentRun(db, (await getAgentRun(db, run.id)) ?? current);
    }
    return current;
}

async function sendMessage(
    db: Db,
    client: A2aClientRow,
    params: Record<string, unknown>,
    signal: AbortSignal,
): Promise<A2aTask> {
    const message = params.message as Partial<A2aMessage> | undefined;
    if (!message || typeof message !== "object" || message.role !== "ROLE_USER")
        throw new A2aRpcError(A2A_ERRORS.invalidParams, "params.message must be a user message.");
    if ((params.configuration as { taskPushNotificationConfig?: unknown } | undefined)?.taskPushNotificationConfig)
        throw new A2aRpcError(
            A2A_ERRORS.pushNotificationNotSupported,
            "Mike does not send push notifications; read the task with GetTask.",
        );
    const text = textOfParts(message.parts).trim();
    if (!text) throw new A2aRpcError(A2A_ERRORS.contentTypeNotSupported, "Mike reads text parts only; send the message as text.");
    if (text.length > MAX_PROMPT_CHARS)
        throw new A2aRpcError(A2A_ERRORS.invalidParams, `The message is longer than ${MAX_PROMPT_CHARS} characters.`);

    let contextId = typeof message.contextId === "string" && message.contextId ? message.contextId : null;
    if (contextId && contextId.length > MAX_CONTEXT_ID_CHARS)
        throw new A2aRpcError(A2A_ERRORS.invalidParams, "contextId is too long.");
    if (typeof message.taskId === "string" && message.taskId) {
        // Continuing a task means answering it, and only the person answers.
        const run = await clientRun(db, client, message.taskId);
        if (ACTIVE.has(run.status))
            throw new A2aRpcError(
                A2A_ERRORS.unsupportedOperation,
                "This task is still in progress. Its questions and approvals are answered by the person in Mike.",
            );
        contextId = run.a2a_context_id;
    }

    let chatId: string | null = null;
    if (contextId) {
        const previous = await latestContextRun(db, client, contextId);
        if (previous) {
            if (ACTIVE.has(previous.status))
                throw new A2aRpcError(
                    A2A_ERRORS.unsupportedOperation,
                    "The previous task in this context has not finished.",
                );
            chatId = previous.chat_id;
        }
    } else {
        contextId = randomUUID();
    }

    const started = await startAgentRun(db, {
        owner: { userId: client.user_id, orgId: client.org_id },
        userEmail: await runOwnerEmail(db, client.user_id),
        prompt: text,
        source: "a2a",
        title: `${client.name}: ${text}`,
        projectId: client.project_id,
        a2aClientId: client.id,
        a2aContextId: contextId,
        chatId,
    });
    if (!started.ok) {
        if (started.kind === "error") throw started.error;
        throw new A2aRpcError(A2A_ERRORS.unsupportedOperation, started.detail);
    }
    // A send waits for the answer (up to a minute) unless asked not to.
    const configuration = params.configuration as { returnImmediately?: unknown } | undefined;
    const run = configuration?.returnImmediately === true ? started.data : await waitForSettle(db, started.data, signal);
    return taskOf(db, run);
}

const MAX_LIST_PAGE = 100;

/**
 * ListTasks: this client's tasks, newest first, optionally of one context or
 * in one state. Answers are attached only with includeArtifacts.
 */
async function listTasks(db: Db, client: A2aClientRow, params: Record<string, unknown>) {
    const requested = typeof params.pageSize === "number" ? Math.trunc(params.pageSize) : 50;
    const pageSize = Math.min(Math.max(requested, 1), MAX_LIST_PAGE);
    const offset = typeof params.pageToken === "string" && /^\d{1,6}$/.test(params.pageToken) ? Number(params.pageToken) : 0;
    // Settle the client's waiting runs first, so the status filter, the
    // page and the count all read the same, current statuses.
    const { data: waiting, error: waitingError } = await db
        .from("agent_runs")
        .select("id, chat_id, status, expires_at")
        .eq("a2a_client_id", client.id)
        .in("status", ["waiting_for_user", "waiting_for_agents"]);
    if (waitingError) throw waitingError;
    await settleWaitingRuns(db, (waiting ?? []) as AgentRunRow[]);
    let query = db
        .from("agent_runs")
        .select("*", { count: "exact" })
        .eq("a2a_client_id", client.id)
        .order("created_at", { ascending: false })
        .range(offset, offset + pageSize - 1);
    if (typeof params.contextId === "string" && params.contextId) {
        if (params.contextId.length > MAX_CONTEXT_ID_CHARS)
            throw new A2aRpcError(A2A_ERRORS.invalidParams, "contextId is too long.");
        query = query.eq("a2a_context_id", params.contextId);
    }
    if (params.status !== undefined && params.status !== "TASK_STATE_UNSPECIFIED") {
        const wanted = fromWireState(params.status);
        const statuses = (Object.keys(STATE) as AgentRunRow["status"][]).filter((status) => STATE[status] === wanted);
        query = query.in("status", statuses.length ? statuses : ["none"]);
    }
    const { data, error, count } = await query;
    if (error) throw error;
    const rows = (data ?? []) as AgentRunRow[];
    // A task whose chat the person can no longer read is left out; the page
    // token still counts it, so the next page starts after it.
    const readable = await readableRunChats(db, client, rows);
    const runs = rows.filter((run) => readable.has(run.chat_id));
    const tasks = await Promise.all(runs.map((run) => taskOf(db, run, { artifacts: params.includeArtifacts === true })));
    const totalSize = count ?? rows.length;
    return {
        tasks,
        nextPageToken: offset + rows.length < totalSize ? String(offset + rows.length) : "",
        pageSize,
        totalSize,
    };
}

const ACTIVE: ReadonlySet<AgentRunRow["status"]> = new Set([
    "queued",
    "running",
    "waiting_for_user",
    "waiting_for_agents",
]);

/**
 * Answer one JSON-RPC request from an authenticated client. Throws
 * A2aRpcError for an error the caller should see; anything else is internal.
 */
export async function handleA2aRpc(
    db: Db,
    client: A2aClientRow,
    method: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
): Promise<unknown> {
    switch (method) {
        case A2A_METHODS.sendMessage:
            return { task: await sendMessage(db, client, params, signal) };
        case A2A_METHODS.getTask:
            return taskOf(db, await clientRun(db, client, params.id));
        case A2A_METHODS.cancelTask: {
            const run = await clientRun(db, client, params.id);
            const cancelled = await cancelAgentRun(db, { userId: client.user_id, orgId: client.org_id }, run.id);
            if (!cancelled.ok) {
                if (cancelled.kind === "error") throw cancelled.error;
                throw new A2aRpcError(A2A_ERRORS.taskNotCancelable, "This task has already finished.");
            }
            return taskOf(db, (await getAgentRun(db, run.id)) ?? run);
        }
        case A2A_METHODS.sendStreamingMessage:
        case A2A_METHODS.subscribeToTask:
            throw new A2aRpcError(A2A_ERRORS.unsupportedOperation, "Mike does not stream; use SendMessage and GetTask.");
        case A2A_METHODS.createPushConfig:
        case A2A_METHODS.getPushConfig:
        case A2A_METHODS.listPushConfigs:
        case A2A_METHODS.deletePushConfig:
            throw new A2aRpcError(A2A_ERRORS.pushNotificationNotSupported, "Mike does not send push notifications.");
        case A2A_METHODS.listTasks:
            return listTasks(db, client, params);
        case A2A_METHODS.getExtendedAgentCard:
            throw new A2aRpcError(A2A_ERRORS.unsupportedOperation, "Mike does not offer this method.");
        default:
            throw new A2aRpcError(A2A_ERRORS.methodNotFound, "Method not found.");
    }
}
