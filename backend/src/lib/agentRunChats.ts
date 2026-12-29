// What a chat turn must respect when the chat belongs to a run (a scheduled
// or A2A run, or one woken by remote agents' results; modules/runs): the
// run's transcript is an ordinary chat, and the person continues it there,
// answering its approvals in the usual popup.
//
//   - Every connector write in such a chat waits for approval, whatever the
//     connector's own setting: the turn that wrote into it ran unattended,
//     and the rule follows the conversation, not only its first turn.
//   - A run generating in the worker owns the chat until it stops: the
//     in-process turn registry cannot see the worker, so this row does.
//   - An expired or cancelled run's pending questions and approvals can no
//     longer be answered: nothing in it may run any more.
//
// A run's status is read back from its chat (settleRunsForChat): it waits for
// the person while the chat's latest answer asks them something, waits for
// remote agents while tasks handed to them are open, and is complete when
// neither holds. Its answer is the chat's latest one, whoever wrote the
// message before it.
//
// Shared by the chat and project-chat routes and the runs module, which is
// why it is in the kernel and reads the tables directly.
import { countOpenRemoteTasks, hasReadyRemoteResults, hasWorkingRemoteTasks } from "./a2a/remoteTasks";
import { enqueueDbJob } from "./dbq/enqueue";
import type { Db } from "./supabase";

/** How long a run waits for the person before nothing in it may run any more. */
export const RUN_WAIT_TTL_MS = 7 * 24 * 60 * 60_000;

/** The job that takes remote agents' results into a chat (modules/runs). */
export const WAKE_CHAT_JOB = "agent.wake_chat";

export type RunChatTurnCheck =
    | { ok: true; forceConnectorApproval: boolean }
    | { ok: false; status: 409; code: string; detail: string };

export async function checkRunChatTurn(
    db: Db,
    chatId: string,
    options: {
        /** The assistant message whose questions are being answered, if any. */
        answeringMessageId: string | null;
    },
): Promise<RunChatTurnCheck> {
    const { data, error } = await db
        .from("agent_runs")
        .select("status")
        .eq("chat_id", chatId)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
    if (error) throw error;
    if (!data) return { ok: true, forceConnectorApproval: false };
    const status = data.status as string;
    if (status === "queued" || status === "running") {
        return {
            ok: false,
            status: 409,
            code: "turn_in_progress",
            detail: "A response is already being generated for this chat.",
        };
    }
    if (options.answeringMessageId) {
        const closed = await closedRunFor(db, chatId, options.answeringMessageId);
        if (closed) return closed;
    }
    return { ok: true, forceConnectorApproval: true };
}

/**
 * The refusal for answering a question asked while a run that has since been
 * cancelled or expired was open, or null when it may be answered. Such a
 * question stays closed, also after later runs finished. The answer's
 * single-use claim (append_chat_ask_inputs_response) checks the same in
 * the database, so an approval is never claimed for a closed run.
 */
export async function closedRunFor(
    db: Db,
    chatId: string,
    answeringMessageId: string,
): Promise<Extract<RunChatTurnCheck, { ok: false }> | null> {
    const { data: asked, error: askedError } = await db
        .from("chat_messages")
        .select("created_at")
        .eq("id", answeringMessageId)
        .eq("chat_id", chatId)
        .maybeSingle();
    if (askedError) throw askedError;
    if (!asked?.created_at) return null;
    const { data: closed, error: closedError } = await db
        .from("agent_runs")
        .select("status")
        .eq("chat_id", chatId)
        .in("status", ["canceled", "expired"])
        .lte("created_at", asked.created_at as string)
        .gte("finished_at", asked.created_at as string)
        .limit(1)
        .maybeSingle();
    if (closedError) throw closedError;
    if (!closed) return null;
    return runClosedRefusal(closed.status === "expired" ? "expired" : "canceled");
}

/** The refusal for an answer to a run that was cancelled or has expired. */
export function runClosedRefusal(status: "canceled" | "expired"): Extract<RunChatTurnCheck, { ok: false }> {
    return {
        ok: false,
        status: 409,
        code: "run_closed",
        detail:
            status === "expired"
                ? "This run waited too long for an answer and has expired. Nothing in it will run."
                : "This run was cancelled. Nothing in it will run.",
    };
}

/** Where a chat's latest answer stands, read from its stored events. */
export type RunChatState =
    /** A question or approval in the chat's latest answer is unanswered. */
    | "waiting"
    /** Answered, and the answer's continuation is still being generated. */
    | "continuing"
    /** Nothing in the chat waits for the person any more. */
    | "settled";

/**
 * How long an answered question's continuation may take before it counts as
 * lost (a process that died mid-turn appends nothing). Longer than any turn.
 */
export const CONTINUATION_WINDOW_MS = 15 * 60_000;

export function runChatStateOf(content: unknown, now: number = Date.now()): RunChatState {
    const events = Array.isArray(content)
        ? (content as { type?: unknown; event_id?: unknown; ask_event_id?: unknown; recorded_at?: unknown }[])
        : [];
    const answered = new Set(
        events.flatMap((event) =>
            event?.type === "ask_inputs_response" && typeof event.ask_event_id === "string"
                ? [event.ask_event_id]
                : [],
        ),
    );
    if (events.some((event) => event?.type === "ask_inputs" && !answered.has(event.event_id as string)))
        return "waiting";
    // The answer is stored the moment it is given; the continuation's events
    // follow it when that turn finishes.
    const last = events.at(-1);
    if (last?.type !== "ask_inputs_response") return "settled";
    const recordedAt = typeof last.recorded_at === "string" ? Date.parse(last.recorded_at) : NaN;
    return Number.isNaN(recordedAt) || now - recordedAt < CONTINUATION_WINDOW_MS ? "continuing" : "settled";
}

/** Whether the person answered a question in these events after `since`. */
function answeredSince(content: unknown, since: string | null): boolean {
    if (!Array.isArray(content)) return false;
    const sinceMs = since ? Date.parse(since) : NaN;
    if (Number.isNaN(sinceMs)) return false;
    return (content as { type?: unknown; recorded_at?: unknown }[]).some(
        (event) =>
            event?.type === "ask_inputs_response" &&
            typeof event.recorded_at === "string" &&
            Date.parse(event.recorded_at) > sinceMs,
    );
}

/** The chat's latest stored assistant answer, or null when it has none. */
export async function latestAssistantAnswer(
    db: Db,
    chatId: string,
): Promise<{ id: string; content: unknown } | null> {
    const { data, error } = await db
        .from("chat_messages")
        .select("id, content")
        .eq("chat_id", chatId)
        .eq("role", "assistant")
        .not("content", "is", null)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
    if (error) throw error;
    return data ? { id: data.id as string, content: data.content } : null;
}

/** A stored assistant message's events, or undefined when it is gone. */
export async function assistantMessageContent(db: Db, messageId: string): Promise<unknown> {
    const { data, error } = await db
        .from("chat_messages")
        .select("content")
        .eq("id", messageId)
        .eq("role", "assistant")
        .maybeSingle();
    if (error) throw error;
    return data ? data.content : undefined;
}

/**
 * The excerpt of a stored answer, to keep on its run. A read that fails is
 * reported to the caller; a message that is gone has no excerpt.
 */
export async function answerExcerptOf(db: Db, messageId: string): Promise<string | null> {
    return answerExcerpt(await assistantMessageContent(db, messageId));
}

/** What the chat is doing right now, wherever its turns run. */
export type ChatActivity =
    /** A turn is being generated: a new one, or a continuation. */
    | { state: "generating" }
    /** The latest answer asks the person something. */
    | { state: "waiting"; latest: { id: string; content: unknown } }
    /** Nothing generates and nothing waits for the person. */
    | { state: "idle"; latest: { id: string; content: unknown } | null };

/**
 * Whether a turn is being generated in the chat, possibly by another process,
 * which the in-process turn registry cannot see: a new turn's reserved
 * assistant row has no content yet, and a continuation after an answered
 * question has the answer as its last event. Both count only while young, so
 * a crashed turn does not hold the chat.
 */
export async function chatActivity(db: Db, chatId: string, now: number = Date.now()): Promise<ChatActivity> {
    const { data, error } = await db
        .from("chat_messages")
        .select("id")
        .eq("chat_id", chatId)
        .eq("role", "assistant")
        .is("content", null)
        .gte("created_at", new Date(now - CONTINUATION_WINDOW_MS).toISOString())
        .limit(1);
    if (error) throw error;
    if ((data ?? []).length > 0) return { state: "generating" };
    const latest = await latestAssistantAnswer(db, chatId);
    const state = latest ? runChatStateOf(latest.content, now) : "settled";
    if (state === "continuing") return { state: "generating" };
    if (state === "waiting" && latest) return { state: "waiting", latest };
    return { state: "idle", latest };
}

/**
 * Bring the chat's runs that wait (for the person or for remote agents) up
 * to date with the chat. Called when a turn in the chat finishes, when a run
 * is read, and by the runs sweep; every update is conditional on the status
 * read, so callers may race. Returns how many runs changed.
 */
export async function settleRunsForChat(db: Db, chatId: string): Promise<number> {
    const { data: runs, error } = await db
        .from("agent_runs")
        .select("id, status, assistant_message_id, waiting_since")
        .eq("chat_id", chatId)
        .in("status", ["waiting_for_user", "waiting_for_agents"])
        .limit(5);
    if (error) throw error;
    if (!runs?.length) return 0;
    const activity = await chatActivity(db, chatId);
    if (activity.state === "generating") return 0;
    const openTasks = activity.state === "idle" ? await countOpenRemoteTasks(db, chatId) : 0;
    let changed = 0;
    for (const run of runs) {
        const status = run.status as string;
        const messageId = activity.latest?.id ?? (run.assistant_message_id as string | null);
        const nowMs = Date.now();
        const now = new Date(nowMs).toISOString();
        let update: Record<string, unknown>;
        if (activity.state === "waiting") {
            // Polling the same unanswered question keeps its deadline. A
            // continuation appends its next question to the same message, so
            // an answer given since the wait began means a new question.
            if (
                status === "waiting_for_user" &&
                run.assistant_message_id === messageId &&
                !answeredSince(activity.latest.content, run.waiting_since as string | null)
            )
                continue;
            // A new question restarts the wait for the person.
            update = {
                status: "waiting_for_user",
                assistant_message_id: messageId,
                waiting_since: now,
                expires_at: new Date(nowMs + RUN_WAIT_TTL_MS).toISOString(),
            };
        } else if (openTasks > 0) {
            if (status === "waiting_for_agents" && run.assistant_message_id === messageId) continue;
            update = { status: "waiting_for_agents", assistant_message_id: messageId, expires_at: null };
        } else {
            update = { status: "completed", assistant_message_id: messageId, finished_at: now };
        }
        // The run's answer is the chat's latest: keep what it says so far.
        if (activity.latest && activity.latest.id === messageId) update.answer_excerpt = answerExcerpt(activity.latest.content);
        const { data: updated, error: updateError } = await db
            .from("agent_runs")
            .update({ ...update, updated_at: now })
            .eq("id", run.id as string)
            .eq("status", status)
            .select("id");
        if (updateError) throw updateError;
        changed += updated?.length ?? 0;
    }
    return changed;
}

/**
 * After a turn in the chat finished: settle its runs, and when remote
 * agents' results wait to be taken in, ask the worker to wake the chat.
 */
export async function afterChatTurn(db: Db, chatId: string): Promise<void> {
    await settleRunsForChat(db, chatId);
    if (await hasReadyRemoteResults(db, chatId)) await requestChatWake(db, chatId);
}

/** Queue the job that takes a chat's ready results in; one at a time per chat. */
export async function requestChatWake(db: Db, chatId: string): Promise<void> {
    await enqueueDbJob(db, {
        kind: WAKE_CHAT_JOB,
        payload: { chatId },
        dedupeKey: `${WAKE_CHAT_JOB}:${chatId}`,
        maxAttempts: 3,
    });
}

/**
 * The prose of a stored assistant answer, as the client replays it in later
 * turns: its text, or its cards' titles and text when it wrote cards.
 */
export function assistantAnswerText(content: unknown): string {
    if (!Array.isArray(content)) return "";
    const events = content as { type?: unknown; text?: unknown; title?: unknown }[];
    const cards = events.some((event) => event?.type === "text_card");
    return events
        .flatMap((event) => {
            if (event?.type === "content" && typeof event.text === "string") return [event.text];
            if (cards && event?.type === "text_card" && typeof event.text === "string")
                return [`${typeof event.title === "string" ? `${event.title}\n` : ""}${event.text}`];
            return [];
        })
        .join(cards ? "\n\n" : "");
}

/** Longest answer excerpt a run list sends; the row shows two lines of it. */
export const ANSWER_EXCERPT_LENGTH = 240;

/**
 * A run's answer as one short line of plain text for a list: each block of
 * prose (and each text card) kept apart, Markdown marks dropped, whitespace
 * collapsed, cut at a word. Null when the answer has no text yet.
 */
export function answerExcerpt(content: unknown): string | null {
    if (!Array.isArray(content)) return null;
    const blocks = (content as { type?: unknown; text?: unknown }[]).flatMap((event) =>
        (event?.type === "content" || event?.type === "text_card") && typeof event.text === "string" ? [event.text] : [],
    );
    const plain = blocks
        .join("\n\n")
        .replace(/```[\s\S]*?```/g, " ")
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/gm, "")
        // Line-local whitespace only: \s here would span blank lines and backtrack.
        .replace(/^[ \t]*\|?[ \t]*:?-{3,}.*$/gm, " ")
        .replace(/\|/g, " ")
        .replace(/[*~`]+/g, "")
        // Underscore emphasis, not the underscores inside names like get_case.
        .replace(/(^|[\s(])_+|_+(?=[\s.,;:!?)]|$)/g, "$1")
        .replace(/\s+/g, " ")
        .trim();
    if (!plain) return null;
    if (plain.length <= ANSWER_EXCERPT_LENGTH) return plain;
    const cut = plain.slice(0, ANSWER_EXCERPT_LENGTH);
    const space = cut.lastIndexOf(" ");
    return `${(space > ANSWER_EXCERPT_LENGTH / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/**
 * What may still write into this chat without the person's tab: the status of
 * its open agent run, or `waiting_for_agents` while remote agents work on
 * tasks from it or their answers are about to be taken in. Answers held for
 * the person (see remoteAnswersHeld) do not count: nothing comes until they
 * reply. Clients poll the chat while this is queued, running or
 * waiting_for_agents.
 */
export async function openRunStatus(
    db: Db,
    chatId: string,
): Promise<OpenRunStatus | null> {
    const { data, error } = await db
        .from("agent_runs")
        .select("status")
        .eq("chat_id", chatId)
        .in("status", OPEN_RUN_STATUSES)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
    if (error) throw error;
    const status = (data?.status as OpenRunStatus | undefined) ?? null;
    if (status && status !== "waiting_for_user") return status;
    if (await hasWorkingRemoteTasks(db, chatId)) return "waiting_for_agents";
    if ((await hasReadyRemoteResults(db, chatId)) && (await chatActivity(db, chatId)).state !== "waiting")
        return "waiting_for_agents";
    return status;
}

/**
 * Remote agents answered, but their answers wait for the person: the chat's
 * last answer asks them something (an approval included), and the answers
 * are taken in once they have replied.
 */
export async function remoteAnswersHeld(db: Db, chatId: string): Promise<boolean> {
    if (!(await hasReadyRemoteResults(db, chatId))) return false;
    return (await chatActivity(db, chatId)).state === "waiting";
}

type OpenRunStatus = "queued" | "running" | "waiting_for_user" | "waiting_for_agents";
const OPEN_RUN_STATUSES: OpenRunStatus[] = ["queued", "running", "waiting_for_user", "waiting_for_agents"];
