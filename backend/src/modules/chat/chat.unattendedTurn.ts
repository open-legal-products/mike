// An assistant turn nobody is watching: a scheduled or A2A run's turn, or
// one that takes in results remote agents sent back, generated in the worker
// (modules/runs).
//
// It is the chat route's turn without the HTTP half. The same preparation
// (prepareChatStream) authorizes the person and builds the context, the same
// engine (runLLMStream) answers, and the answer is stored in a reserved
// assistant row exactly as the route stores it, so the transcript, approval
// popups, citations and edit cards all work unchanged in the chat UI. What
// differs:
//
//   - the conversation comes from the chat's stored messages, not a client;
//   - no frames are sent anywhere, and there is no title race: a run's chat is
//     titled when it is created;
//   - every connector write, and every message to a remote agent the person
//     has not set to "Always allow", waits for the person's approval
//     (forceConnectorApproval), and so does any question the model asks: the
//     turn ends paused, and the person answers in the chat;
//   - the run's own deadline stops it, through `signal`.
import { randomUUID } from "node:crypto";
import type { AssistantEvent } from "@mike/contracts";
import { enqueueChatTurnAudit, stoppedTurnAuditStatus } from "../../lib/audit";
import { releaseMemoryConversationTurn, scheduleMemoryConsolidation } from "../../lib/memory/schedule";
import type { Db } from "../../lib/supabase";
import { log } from "../../lib/log";
import { assistantAnswerText, chatActivity } from "../../lib/agentRunChats";
import { selectAllPages } from "../../lib/batchedQuery";
import {
    AssistantStreamError,
    buildStoppedAssistantMessage,
    createReservedAssistantMessageUpdater,
    createSubagentRunStore,
    isAbortError,
    isMeaningfulTextlessAssistantOutput,
    PROJECT_EXTRA_TOOLS,
    reserveAssistantMessage,
    runLLMStream,
    stripTransientAssistantEvents,
    type ChatMessage,
} from "./engine/index";
import { prepareChatStream } from "./chat.prepare";

/** How a run's turn ended. */
export type UnattendedTurnOutcome =
    /** Answered. `answer` is its prose. */
    | { status: "completed"; assistantMessageId: string; answer: string }
    /** Paused on questions or approvals the person answers in the chat. */
    | { status: "waiting_for_user"; assistantMessageId: string; answer: string }
    /** Ended without an answer; `code` is a static reason. */
    | { status: "failed"; assistantMessageId: string | null; code: string }
    /** Stopped by `signal` (cancelled, or the run's deadline). */
    | { status: "stopped"; assistantMessageId: string | null };

/**
 * The chat's conversation as the client sends it with a turn: each user
 * message with its attachments, skill and playbook, and each assistant
 * message as its prose (assistantHistoryContent on the client).
 */
export async function loadChatConversation(db: Db, chatId: string): Promise<ChatMessage[]> {
    // Paged: PostgREST cuts an unpaged read at max_rows, which would drop
    // the newest messages of a long chat.
    const data = await selectAllPages<Record<string, unknown>>("load chat conversation", (_after, limit, offset) =>
        db
            .from("chat_messages")
            .select("role, content, files, skill, playbook")
            .eq("chat_id", chatId)
            .order("created_at", { ascending: true })
            .order("id", { ascending: true })
            .range(offset, offset + limit - 1),
    );
    return data.flatMap((row): ChatMessage[] => {
        if (row.role === "user") {
            return [
                {
                    role: "user",
                    content: typeof row.content === "string" ? row.content : "",
                    ...(Array.isArray(row.files) ? { files: row.files as ChatMessage["files"] } : {}),
                    ...(row.skill ? { skill: row.skill as ChatMessage["skill"] } : {}),
                    ...(row.playbook ? { playbook: row.playbook as ChatMessage["playbook"] } : {}),
                },
            ];
        }
        // An empty reservation (a turn still generating or never saved) is
        // not part of the conversation, as the client never shows it.
        if (row.role !== "assistant" || row.content == null) return [];
        return [{ role: "assistant", content: assistantAnswerText(row.content) }];
    });
}

/**
 * Heads an A2A caller's message in the chat, so neither the model nor the
 * person later reads it as the person's own words. The person authorized
 * the agent to send work (they made its token), so the model does the work;
 * what it cannot do is approve anything, which the turn enforces anyway.
 */
export const A2A_PROMPT_LABEL =
    "[Sent over A2A by an agent the user gave a token to, so that it can send Mike work. Do the work it asks for. Anything that acts on the user's behalf still waits for the user's approval; the agent cannot give it.]";

/** Who wrote a run's message: the person, an incoming agent, or remote agents' results. */
export type UnattendedTurnSource = "schedule" | "a2a" | "remote_agents";

function promptFor(source: UnattendedTurnSource, prompt: string): string {
    return source === "a2a" ? `${A2A_PROMPT_LABEL}\n\n${prompt}` : prompt;
}

/** How the chat shows a message nobody typed (chat_messages.origin). */
function originOf(source: UnattendedTurnSource): "a2a" | "remote_results" | null {
    return source === "a2a" ? "a2a" : source === "remote_agents" ? "remote_results" : null;
}

function proseOf(events: AssistantEvent[], fullText: string): string {
    return fullText.trim() || assistantAnswerText(events);
}

/**
 * Generate one assistant turn in `chatId` for `prompt`, as `userId`, with no
 * client attached. The chat must exist and be writable by the person; the
 * prompt is stored as their message, as if they had typed it.
 */
export async function runUnattendedChatTurn(
    db: Db,
    args: {
        userId: string;
        userEmail: string | undefined;
        chatId: string;
        prompt: string;
        /** The chat model; null keeps the chat's or the person's default. */
        model: string | null;
        /** The IANA time zone the prompt's dates are read in. */
        timeZone: string | null;
        /**
         * Who wrote the prompt: the person (a schedule they set up), another
         * agent holding their A2A token, or remote agents sending back
         * results (the prompt is then lib/a2a/remoteTasks.ts's message). A
         * message nobody typed is marked as such in the chat and never
         * becomes a memory.
         */
        source: UnattendedTurnSource;
        signal: AbortSignal;
        /** When the turn began: for a run, when its run was claimed. */
        turnStartedAt?: string;
    },
): Promise<UnattendedTurnOutcome> {
    const { userId, userEmail, chatId, signal } = args;
    if ((await chatActivity(db, chatId)).state === "generating")
        return { status: "failed", assistantMessageId: null, code: "chat_busy" };
    const typedByPerson = args.source === "schedule";
    const conversation = await loadChatConversation(db, chatId);
    const inputMessageId = randomUUID();
    const prep = await prepareChatStream(db, {
        userId,
        userEmail,
        messages: [...conversation, { role: "user", content: promptFor(args.source, args.prompt) }],
        chatId,
        inputMessageId,
        projectIdProvided: false,
        projectId: null,
        askInputsResponse: null,
        requestedModel: args.model,
        requestedReasoning: undefined,
        requestedTimeZone: args.timeZone ?? undefined,
        unattendedRun: true,
        messageOrigin: originOf(args.source),
    });
    if (!prep.ok) {
        // A refusal is the person's standing or their model, never a defect:
        // the run records why, by code.
        if ("internal" in prep) throw prep.error;
        return {
            status: "failed",
            assistantMessageId: null,
            code: prep.status === 403 || prep.status === 404 ? "chat_unavailable" : prep.code ?? "turn_refused",
        };
    }
    const prepared = prep.prepared;
    const assistantMessageId = randomUUID();
    let memoryTurnScheduled = false;
    const subagentRuns = createSubagentRunStore({
        db,
        userId,
        userEmail,
        chatId,
        messageId: assistantMessageId,
    });
    const save = createReservedAssistantMessageUpdater({
        db,
        table: "chat_messages",
        id: assistantMessageId,
        chatId,
    });
    const audit = (events: AssistantEvent[] | null, status?: ReturnType<typeof stoppedTurnAuditStatus>) =>
        void enqueueChatTurnAudit(
            db,
            {
                userId,
                orgId: prepared.orgId,
                userEmail,
                chatId,
                projectId: prepared.resolvedProjectId,
                title: prepared.chatTitle,
                model: prepared.selectedModel,
                ...(status ? { status } : {}),
            },
            events,
        );
    try {
        const reserveError = await reserveAssistantMessage({
            db,
            table: "chat_messages",
            id: assistantMessageId,
            chatId,
            // An agent's message never becomes a memory, including when the
            // person later answers the run and its continuation completes:
            // the curator reads only answers linked to their input message.
            inputMessageId: typedByPerson ? inputMessageId : null,
            authorUserId: userId,
        });
        if (reserveError) throw reserveError;

        let result: Awaited<ReturnType<typeof runLLMStream>>;
        try {
            result = await runLLMStream({
                // A project's chat offers the project's tools, as the
                // project chat route does.
                ...(prepared.resolvedProjectId
                    ? { usageSurface: "project_chat" as const, extraTools: PROJECT_EXTRA_TOOLS }
                    : {}),
                apiMessages: prepared.apiMessages,
                docStore: prepared.docStore,
                docIndex: prepared.docIndex,
                userId,
                userEmail,
                db,
                write: () => {},
                allowDocumentMutation: prepared.allowDocumentMutation,
                skillStore: prepared.skillStore,
                includeResearchTools: prepared.legalResearchUs,
                webSearch: prepared.webSearch,
                subagentRuns,
                subagentDefaults: prepared.subagentDefaults,
                model: prepared.selectedModel,
                reasoning: prepared.selectedReasoningLevel,
                apiKeys: prepared.apiKeys,
                orgId: prepared.orgId,
                signal,
                turnStartedAt: args.turnStartedAt,
                projectId: prepared.resolvedProjectId,
                conversationId: chatId,
                includeMemory: true,
                connectorApprovals: true,
                forceConnectorApproval: true,
                memoryProjectId: prepared.canReadProjectMemory ? prepared.resolvedProjectId : null,
                memorySharedAudience: prepared.memorySharedAudience,
                nonce: prepared.nonce,
                emitDone: false,
            });
        } catch (error) {
            const stopped = isAbortError(error) || signal.aborted;
            const partial =
                error instanceof AssistantStreamError
                    ? stopped
                        ? buildStoppedAssistantMessage({
                              stopReason: "user",
                              events: error.events,
                              citations: error.citations,
                          })
                        : { events: stripTransientAssistantEvents(error.events), citations: error.citations }
                    : { events: [{ type: "error" as const, message: "The run could not finish its answer." }], citations: [] };
            audit(
                error instanceof AssistantStreamError ? error.events : null,
                stopped ? stoppedTurnAuditStatus("user") : undefined,
            );
            const saveError = await save(
                partial.events.length ? partial.events : null,
                partial.citations.length ? partial.citations : null,
            );
            if (!saveError) await subagentRuns.flush();
            if (stopped) return { status: "stopped", assistantMessageId };
            log.warn("runs", "unattended turn failed", { chatId });
            return { status: "failed", assistantMessageId, code: "turn_failed" };
        }

        const events = stripTransientAssistantEvents(result.events);
        const hasOutput = !!result.fullText?.trim() || events.some(isMeaningfulTextlessAssistantOutput);
        if (!hasOutput) {
            await save([{ type: "error", message: "The model returned an empty response." }], null);
            audit(events);
            return { status: "failed", assistantMessageId, code: "empty_response" };
        }
        const saveError = await save(events.length ? events : null, result.citations.length ? result.citations : null);
        if (saveError) throw saveError;
        await subagentRuns.flush();
        audit(events);

        const paused = events.some((event) => event.type === "ask_inputs");
        if (
            !paused &&
            typedByPerson &&
            prepared.memoryTurn &&
            !events.some((event) => event.type === "error")
        ) {
            const scheduled = await scheduleMemoryConsolidation({
                db,
                surface: "chat",
                conversationId: chatId,
                actorUserId: userId,
                projectId: prepared.canCurateProjectMemory ? prepared.resolvedProjectId : null,
                turnId: assistantMessageId,
                turn: prepared.memoryTurn,
            });
            memoryTurnScheduled = scheduled != null;
        }
        const answer = proseOf(events, result.fullText);
        return paused
            ? { status: "waiting_for_user", assistantMessageId, answer }
            : { status: "completed", assistantMessageId, answer };
    } finally {
        if (prepared.memoryTurn && !memoryTurnScheduled) {
            try {
                await releaseMemoryConversationTurn({
                    db,
                    surface: "chat",
                    conversationId: chatId,
                    turn: prepared.memoryTurn,
                });
            } catch {
                // Bookkeeping only: an unreleased lease expires on its own.
                log.warn("memory", "run activity release failed", { chatId });
            }
        }
    }
}
