// Runs: one row per piece of work done without the person in the chat:
// started by a schedule or by another agent over A2A, or woken by results
// remote agents sent back.
//
// A run's transcript is an ordinary chat. The worker generates its turns
// (runs.execute.ts); anything a turn wants to do on the person's behalf waits
// in that chat for them, and they continue it there. A run's status is
// therefore partly read back from its chat: a run that waits for the person
// or for remote agents is settled against the chat (lib/agentRunChats.ts).
import { checkProjectAccess, resolveContentOrgId } from "../../lib/access";
import { cancelChatRemoteTasks } from "../../lib/a2a/agents";
import { RUN_WAIT_TTL_MS, settleRunsForChat } from "../../lib/agentRunChats";
import { workspaceFilter, type ConnectorOwner } from "../../lib/connectorOwner";
import { enqueueDbJob } from "../../lib/dbq/enqueue";
import { can } from "../../lib/permissions";
import { teamOrgIdOf } from "../../lib/personalOrgs";
import { failure, ok, type ServiceResult } from "../../lib/serviceResult";
import type { Db } from "../../lib/supabase";
import { createChat, deleteChat, updateChatTitle } from "../chat/chat.service";

export const AGENT_RUN_JOB = "agent.run";

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Runs a person may have queued or generating at once, across workspaces. */
export const MAX_ACTIVE_RUNS_PER_USER = 5;

export { RUN_WAIT_TTL_MS };

export type AgentRunStatus =
    | "queued"
    | "running"
    | "waiting_for_user"
    /** Its chat waits for tasks handed to remote agents. */
    | "waiting_for_agents"
    | "completed"
    | "failed"
    | "canceled"
    | "expired";

export type AgentRunSource = "schedule" | "a2a" | "remote_agents";

export const ACTIVE_RUN_STATUSES: AgentRunStatus[] = ["queued", "running", "waiting_for_user", "waiting_for_agents"];
const WAITING_STATUSES: AgentRunStatus[] = ["waiting_for_user", "waiting_for_agents"];

export type AgentRunRow = {
    id: string;
    user_id: string;
    org_id: string | null;
    chat_id: string;
    source: AgentRunSource;
    schedule_id: string | null;
    a2a_client_id: string | null;
    a2a_context_id: string | null;
    prompt: string;
    status: AgentRunStatus;
    error_code: string | null;
    assistant_message_id: string | null;
    /** The start of that answer as plain text, kept as the answer is written. */
    answer_excerpt: string | null;
    waiting_since: string | null;
    expires_at: string | null;
    started_at: string | null;
    finished_at: string | null;
    created_at: string;
    updated_at: string;
};

/** The person and workspace a run, schedule or agent belongs to. */
export type RunOwner = Pick<ConnectorOwner, "userId" | "orgId">;

/**
 * Check that `projectId` (when set) is a project the person may write in,
 * in the owner's workspace, so its runs' chats can be filed there.
 */
export async function checkRunProject(
    db: Db,
    owner: RunOwner & { userEmail: string | undefined },
    projectId: string | null,
): Promise<ServiceResult<null>> {
    if (!projectId) return ok(null);
    const access = await checkProjectAccess(projectId, owner.userId, owner.userEmail, db);
    if (!access.ok) return failure("not_found", "Project not found");
    if (!can(access.projectRole, "content.edit"))
        return failure("forbidden", "You cannot start chats in this project.");
    const projectOrg = await resolveContentOrgId(db, { projectId });
    if (!projectOrg.ok) return { ok: false, kind: "error", error: projectOrg.detail };
    if ((await teamOrgIdOf(db, projectOrg.orgId)) !== owner.orgId)
        return failure("validation", "The project is in another workspace.", "workspace_mismatch");
    return ok(null);
}

async function activeRunCount(db: Db, userId: string): Promise<number> {
    const { count, error } = await db
        .from("agent_runs")
        .select("id", { count: "exact", head: true })
        .eq("user_id", userId)
        .in("status", ["queued", "running"]);
    if (error) throw error;
    return count ?? 0;
}

/** Open runs (including those waiting for the person) one incoming agent may have. */
export const MAX_OPEN_RUNS_PER_A2A_CLIENT = 20;

async function openClientRunCount(db: Db, clientId: string): Promise<number> {
    const { count, error } = await db
        .from("agent_runs")
        .select("id", { count: "exact", head: true })
        .eq("a2a_client_id", clientId)
        .in("status", ACTIVE_RUN_STATUSES);
    if (error) throw error;
    return count ?? 0;
}

/**
 * Whether the account asked to be deleted. Signing in refuses such an
 * account (middleware/auth.ts); its tokens and schedules stop with it.
 */
export async function accountDeletionPending(db: Db, userId: string): Promise<boolean> {
    const { data, error } = await db
        .from("user_profiles")
        .select("account_deletion_requested_at")
        .eq("user_id", userId)
        .maybeSingle();
    if (error) throw error;
    return !!data?.account_deletion_requested_at;
}

const now = () => new Date().toISOString();

/** Postgres' unique_violation: here, a partial index allowing one open run. */
const UNIQUE_VIOLATION = "23505";

function runTitle(label: string): string {
    const clean = label.replace(/\s+/g, " ").trim();
    return clean.length > 80 ? `${clean.slice(0, 79)}…` : clean;
}

/**
 * Start a run: a new chat (or `chatId`, continuing one), a queued row, and
 * the job that generates its first turn. The caller has authorized the
 * owner; the chat is created with the owner's own rights, so a project the
 * owner can no longer write in refuses here.
 */
export async function startAgentRun(
    db: Db,
    args: {
        owner: RunOwner;
        userEmail: string | undefined;
        prompt: string;
        source: AgentRunSource;
        title: string;
        projectId: string | null;
        scheduleId?: string | null;
        a2aClientId?: string | null;
        a2aContextId?: string | null;
        /** Continue this chat instead of starting one (an A2A context). */
        chatId?: string | null;
    },
): Promise<ServiceResult<AgentRunRow>> {
    if (await accountDeletionPending(db, args.owner.userId))
        return failure("forbidden", "This account is being deleted.", "account_deletion_pending");
    if (args.a2aClientId && (await openClientRunCount(db, args.a2aClientId)) >= MAX_OPEN_RUNS_PER_A2A_CLIENT)
        return failure(
            "conflict",
            `This agent already has ${MAX_OPEN_RUNS_PER_A2A_CLIENT} runs that have not finished.`,
            "run_limit_reached",
        );
    if ((await activeRunCount(db, args.owner.userId)) >= MAX_ACTIVE_RUNS_PER_USER)
        return failure(
            "conflict",
            `At most ${MAX_ACTIVE_RUNS_PER_USER} runs can be queued or running at once.`,
            "run_limit_reached",
        );
    let chatId = args.chatId ?? null;
    let createdChat = false;
    if (!chatId) {
        const created = await createChat(db, {
            userId: args.owner.userId,
            userEmail: args.userEmail,
            projectId: args.projectId,
            orgId: args.projectId ? undefined : (args.owner.orgId ?? undefined),
        });
        if (!created.ok)
            return created.kind === "access"
                ? failure("forbidden", created.detail)
                : { ok: false, kind: "error", error: created.error };
        chatId = created.id;
        createdChat = true;
        const titled = await updateChatTitle(db, { chatId, title: runTitle(args.title) });
        if (!titled.ok) {
            await deleteChat(db, { chatId });
            return { ok: false, kind: "error", error: titled.error };
        }
    }
    const { data, error } = await db
        .from("agent_runs")
        .insert({
            user_id: args.owner.userId,
            org_id: args.owner.orgId,
            chat_id: chatId,
            source: args.source,
            schedule_id: args.scheduleId ?? null,
            a2a_client_id: args.a2aClientId ?? null,
            a2a_context_id: args.a2aContextId ?? null,
            prompt: args.prompt,
            status: "queued",
        })
        .select("*")
        .single();
    if (error) {
        if (createdChat) await deleteChat(db, { chatId });
        // One open run per chat and per schedule (partial unique indexes):
        // a concurrent start lost the race.
        if ((error as { code?: unknown }).code === UNIQUE_VIOLATION)
            return args.scheduleId
                ? failure("conflict", "This schedule's last run has not finished yet.", "schedule_run_active")
                : failure("conflict", "A run in this conversation has not finished yet.", "turn_in_progress");
        return { ok: false, kind: "error", error };
    }
    const run = data as AgentRunRow;
    try {
        await enqueueDbJob(db, {
            kind: AGENT_RUN_JOB,
            payload: { runId: run.id },
            dedupeKey: `agent.run:${run.id}`,
            maxAttempts: 3,
        });
    } catch (enqueueError) {
        // Without its job the run would sit queued for ever.
        await db
            .from("agent_runs")
            .update({ status: "failed", error_code: "enqueue_failed", finished_at: now(), updated_at: now() })
            .eq("id", run.id);
        return { ok: false, kind: "error", error: enqueueError };
    }
    return ok(run);
}

/** The run owner's email, which access checks on shared content use. */
export async function runOwnerEmail(db: Db, userId: string): Promise<string | undefined> {
    const { data, error } = await db.auth.admin.getUserById(userId);
    if (error) throw error;
    return data.user?.email?.trim().toLowerCase() ?? undefined;
}

export async function getAgentRun(db: Db, runId: string): Promise<AgentRunRow | null> {
    const { data, error } = await db.from("agent_runs").select("*").eq("id", runId).maybeSingle();
    if (error) throw error;
    return (data as AgentRunRow | null) ?? null;
}

/** Re-read a run after settling it against its chat, when it waited. */
export async function refreshAgentRun(db: Db, run: AgentRunRow): Promise<AgentRunRow> {
    if (!WAITING_STATUSES.includes(run.status)) return run;
    if (run.status === "waiting_for_user" && run.expires_at && Date.parse(run.expires_at) <= Date.now()) {
        await expireRun(db, run.id);
    } else {
        await settleRunsForChat(db, run.chat_id);
    }
    return (await getAgentRun(db, run.id)) ?? run;
}

export async function expireRun(db: Db, runId: string): Promise<void> {
    const now = new Date().toISOString();
    const { error } = await db
        .from("agent_runs")
        .update({ status: "expired", finished_at: now, updated_at: now })
        .eq("id", runId)
        .eq("status", "waiting_for_user");
    if (error) throw error;
}

export type AgentRunView = {
    id: string;
    chat_id: string;
    chat_title: string | null;
    project_id: string | null;
    source: AgentRunSource;
    /** The schedule's or calling agent's name, when it still exists. */
    source_name: string | null;
    prompt: string;
    status: AgentRunStatus;
    error_code: string | null;
    /** The answer this run wrote in its chat, once its turn has started. */
    assistant_message_id: string | null;
    /** The start of that answer as plain text; null until it has text. */
    answer_excerpt: string | null;
    expires_at: string | null;
    started_at: string | null;
    finished_at: string | null;
    created_at: string;
};

const RUN_VIEW_COLUMNS =
    "id, chat_id, source, prompt, status, error_code, assistant_message_id, answer_excerpt, expires_at, started_at, finished_at, created_at, " +
    "chats(title, project_id), agent_run_schedules(name), a2a_clients(name)";

type RunViewRow = Omit<AgentRunView, "chat_title" | "project_id" | "source_name"> & {
    chats: { title: string | null; project_id: string | null } | null;
    agent_run_schedules: { name: string } | null;
    a2a_clients: { name: string } | null;
};

function toView(row: RunViewRow): AgentRunView {
    return {
        id: row.id,
        chat_id: row.chat_id,
        chat_title: row.chats?.title ?? null,
        project_id: row.chats?.project_id ?? null,
        source: row.source,
        source_name: row.agent_run_schedules?.name ?? row.a2a_clients?.name ?? null,
        prompt: row.prompt,
        status: row.status,
        error_code: row.error_code,
        assistant_message_id: row.assistant_message_id,
        answer_excerpt: row.answer_excerpt,
        expires_at: row.expires_at,
        started_at: row.started_at,
        finished_at: row.finished_at,
        created_at: row.created_at,
    };
}


/** Where the next page of runs starts: strictly older than this run. */
export type RunPageCursor = { createdAt: string; id: string };

export type RunPage = {
    runs: AgentRunView[];
    /** The cursor for the next page; null when there are no older runs. */
    next: RunPageCursor | null;
};

/** Runs in a page unless the caller asks for fewer or more (up to the cap). */
export const RUN_PAGE_SIZE = 50;
export const MAX_RUN_PAGE_SIZE = 100;
/** Runs that wait for the person, all of which the first page carries. */
const MAX_WAITING_RUNS = 200;

/**
 * A page of the owner's runs in the workspace. The first page (no cursor)
 * starts with every run that waits for the person, however old, so none
 * drops out of "Needs you"; the pages then go through the other runs newest
 * first, by (created_at, id).
 */
export async function listAgentRuns(
    db: Db,
    owner: RunOwner,
    page: { before: RunPageCursor | null; limit?: number } = { before: null },
): Promise<ServiceResult<RunPage>> {
    const limit = Math.min(Math.max(page.limit ?? RUN_PAGE_SIZE, 1), MAX_RUN_PAGE_SIZE);
    let needsYou: AgentRunView[] = [];
    if (!page.before) {
        // Settle waiting runs first, so a run whose approval was answered
        // elsewhere does not still read as waiting.
        const { data: waiting, error: waitingError } = await db.from("agent_runs").select("*").in("status", WAITING_STATUSES)
            .eq("user_id", owner.userId)
            .filter(...workspaceFilter(owner));
        if (waitingError) return { ok: false, kind: "error", error: waitingError };
        for (const run of (waiting ?? []) as AgentRunRow[]) await refreshAgentRun(db, run);

        const { data, error } = await db.from("agent_runs").select(RUN_VIEW_COLUMNS)
            .eq("user_id", owner.userId)
            .filter(...workspaceFilter(owner))
            .eq("status", "waiting_for_user")
            .order("created_at", { ascending: false })
            .order("id", { ascending: false })
            .limit(MAX_WAITING_RUNS);
        if (error) return { ok: false, kind: "error", error };
        needsYou = ((data ?? []) as unknown as RunViewRow[]).map(toView);
    }

    let query = db.from("agent_runs").select(RUN_VIEW_COLUMNS)
        .eq("user_id", owner.userId)
        .filter(...workspaceFilter(owner))
        .neq("status", "waiting_for_user");
    if (page.before) {
        // The cursor's values were checked by the route (a timestamp and a
        // UUID), so they are safe inside the quoted filter.
        const { createdAt, id } = page.before;
        query = query.or(`created_at.lt."${createdAt}",and(created_at.eq."${createdAt}",id.lt.${id})`);
    }
    // One more than the page, to know whether another follows.
    const { data, error } = await query
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .limit(limit + 1);
    if (error) return { ok: false, kind: "error", error };
    const rows = ((data ?? []) as unknown as RunViewRow[]).map(toView);
    const more = rows.length > limit;
    const runs = more ? rows.slice(0, limit) : rows;
    const last = runs.at(-1);
    return ok({
        runs: [...needsYou, ...runs],
        next: more && last ? { createdAt: last.created_at, id: last.id } : null,
    });
}

/**
 * One of the owner's runs in the workspace, settled first when it waits, so
 * a link can open a run that is older than the pages loaded.
 */
export async function viewAgentRun(db: Db, owner: RunOwner, runId: string): Promise<ServiceResult<AgentRunView>> {
    if (!UUID_PATTERN.test(runId)) return failure("not_found", "Run not found");
    const { data: existing, error: readError } = await db.from("agent_runs").select("*").eq("id", runId)
        .eq("user_id", owner.userId)
        .filter(...workspaceFilter(owner)).maybeSingle();
    if (readError) return { ok: false, kind: "error", error: readError };
    if (!existing) return failure("not_found", "Run not found");
    await refreshAgentRun(db, existing as AgentRunRow);
    const { data, error } = await db.from("agent_runs").select(RUN_VIEW_COLUMNS).eq("id", runId).maybeSingle();
    if (error) return { ok: false, kind: "error", error };
    if (!data) return failure("not_found", "Run not found");
    return ok(toView(data as unknown as RunViewRow));
}

/** How many of the owner's runs wait for them, in the workspace. */
export async function countWaitingRuns(db: Db, owner: RunOwner): Promise<ServiceResult<{ waiting: number }>> {
    // A run past its expiry is expired, even before the sweep records it, so
    // the count agrees with the list (which settles runs before it answers).
    const { count, error } = await db
        .from("agent_runs")
        .select("id", { count: "exact", head: true })
        .eq("status", "waiting_for_user")
        .eq("user_id", owner.userId)
        .filter(...workspaceFilter(owner))
        .gt("expires_at", new Date().toISOString());
    if (error) return { ok: false, kind: "error", error };
    return ok({ waiting: count ?? 0 });
}

/**
 * Cancel a run that has not finished. A queued run never starts, a running
 * one stops at its next check, a waiting one's questions and approvals can
 * no longer be answered, and the tasks its chat handed to remote agents are
 * cancelled there and no longer waited for.
 */
export async function cancelAgentRun(
    db: Db,
    owner: RunOwner,
    runId: string,
): Promise<ServiceResult<{ status: AgentRunStatus }>> {
    if (!UUID_PATTERN.test(runId)) return failure("not_found", "Run not found");
    const { data: existing, error: readError } = await db.from("agent_runs").select("id, chat_id").eq("id", runId)
        .eq("user_id", owner.userId)
        .filter(...workspaceFilter(owner)).maybeSingle();
    if (readError) return { ok: false, kind: "error", error: readError };
    if (!existing) return failure("not_found", "Run not found");
    const now = new Date().toISOString();
    const { data, error } = await db
        .from("agent_runs")
        .update({ status: "canceled", finished_at: now, updated_at: now })
        .eq("id", runId)
        .in("status", ACTIVE_RUN_STATUSES)
        .select("id");
    if (error) return { ok: false, kind: "error", error };
    if (!data?.length) return failure("conflict", "This run has already finished.", "run_finished");
    await cancelChatRemoteTasks(db, existing.chat_id as string);
    return ok({ status: "canceled" });
}
