// chat prepare — implementation behind the module facade.
// Business logic + data-access for the chat module.
//
// These functions are the service layer behind chat.routes.ts. They take an
// explicit Supabase client (`db`) plus request-derived primitives, perform the
// chat orchestration / DB work, and RETURN values or typed error results. They
// never touch req/res — the thin route handlers map the results onto HTTP
// status codes, headers, and response bodies.
//
// IMPORTANT: the SSE streaming loop (header flush, runLLMStream, abort
// handling, assistant-message persistence) deliberately stays in the route —
// its ordering is delicate. Only the NON-streaming logic and the pre-stream
// DB preparation live here. `prepareChatStream` returns the prepared data the
// route needs to run the stream; it does not stream.
import { AppError } from "../../lib/appError";
import { getActiveAssistantTurn } from "../../lib/assistantTurnRuns";
import { checkRunChatTurn, closedRunFor } from "../../lib/agentRunChats";
import { reportError } from "../../lib/observability/sentry";
import { type Db } from "../../lib/supabase";
import {
    webSearchPlanFor,
    type WebSearchPlan,
} from "../../lib/webSearch";
import { resolveRequestTimeZone } from "../../lib/userTime";
import { createAssistantHistoryLoader, attachPriorReasoning, buildDocContext, buildMessages, buildUserPersonalisationPrompt, devLog, enrichWithPriorEvents, loadUserMessageSentTimes, buildSkillStore, appendAskInputsResponseToAssistantMessage, runApprovedConnectorActions, generateSpotlightNonce, type AskInputsResponseRequest, type ChatMessage, type SubagentDefaults } from "./engine/index";
import type { ExternalSource } from "../../lib/sourceDocuments";
import { registerExternalSource } from "./engine/tools/externalSources";
import type { McpToolEvent } from "@mike/contracts";
import { getUserModelSettings, resolveUserChatSelection } from "../user/user.service";
import {
    checkProjectAccess,
    projectHasSharedAudience,
    resolveContentOrgId,
    resolveStandaloneOrgId,
} from "../../lib/access";
import { teamOrgIdOf } from "../../lib/personalOrgs";
import {
    DOCUMENT_WORKSPACE_MISMATCH_CODE,
    CHAT_ATTACHMENT_WORKSPACE_MISMATCH_DETAIL,
    findNewAttachmentsOutsideWorkspace,
} from "../../lib/documentWorkspace";
import { hasDirectContentGrants } from "../../lib/contentAccess";
import { can } from "../../lib/permissions";
import { resolveEffectiveReasoningLevel } from "../../lib/modelSelection";
import { replaysReasoning } from "../../lib/llm/registry";
import { disownsReplayedToolRecord } from "../../lib/llm/models";
import { beginMemoryConversationTurn, releaseMemoryConversationTurn, type MemoryConversationTurn } from "../../lib/memory/schedule";
import { getAccessibleChat, validateAccessibleProjectId } from "./chat.access";
import { log } from "../../lib/log";

// ---------------------------------------------------------------------------
// Pre-stream preparation for POST /chat (streaming)
// ---------------------------------------------------------------------------
//
// This performs the DB work that precedes the SSE stream: resolving or creating
// the chat, persisting the user message, opening the memory conversation turn,
// building doc context + messages, and assembling the skill store. It
// RETURNS the prepared data; the route owns the header flush, runLLMStream
// loop, and persistence.

export type PreparedChatStream = {
    chatId: string;
    chatTitle: string | null;
    lastUser: ChatMessage | undefined;
    resolvedProjectId: string | null;
    // Whether the turn that is about to stream has a durable row behind it.
    // An ask_inputs continuation that could not be appended is not durable,
    // and must not trigger memory consolidation.
    completedTurnPersisted: boolean;
    // Connector actions the user approved in this continuation, already run
    // and appended; the route streams them before the model continues.
    approvalEvents: McpToolEvent[];
    // Whether the document-writing tools are offered this turn. A standalone
    // chat writes into the caller's own library, so it keeps them; a project
    // chat writes into the PROJECT, and that is a question about the caller's
    // project role, never about their standing in the thread. See the long
    // note in modules/project-chat/projectChat.service.ts — this is the same
    // partition on the route that serves standalone and project chats alike.
    allowDocumentMutation: boolean;
    canReadProjectMemory: boolean;
    canCurateProjectMemory: boolean;
    memorySharedAudience: boolean;
    memoryTurn: MemoryConversationTurn | null;
    docIndex: Awaited<ReturnType<typeof buildDocContext>>["docIndex"];
    docStore: Awaited<ReturnType<typeof buildDocContext>>["docStore"];
    apiMessages: ReturnType<typeof buildMessages>;
    skillStore: Awaited<ReturnType<typeof buildSkillStore>>;
    legalResearchUs: boolean;
    webSearch: WebSearchPlan | null;
    apiKeys: Awaited<ReturnType<typeof getUserModelSettings>>["api_keys"];
    /** The organization the chat belongs to, whose keys and model lists apply. */
    orgId: string | null;
    titleModel: Awaited<
        ReturnType<typeof getUserModelSettings>
    >["title_model"];
    subagentDefaults: SubagentDefaults;
    selectedModel: string;
    selectedReasoningLevel: ReturnType<
        typeof resolveEffectiveReasoningLevel
    >;
    nonce: ReturnType<typeof generateSpotlightNonce>;
    /**
     * Every connector write waits for approval: the chat belongs to a run
     * (lib/agentRunChats.ts), or this turn is the run itself.
     */
    forceConnectorApproval: boolean;
};

/** Authorize and prepare a chat turn, refusing active turns before saving input. */
export async function prepareChatStream(
    db: Db,
    args: {
        userId: string;
        userEmail: string | undefined;
        messages: ChatMessage[];
        chatId: string | null;
        // Pre-generated id for the user message this turn persists, so the
        // route can link the reserved assistant row back to it.
        inputMessageId: string | null;
        projectIdProvided: boolean;
        projectId: string | null;
        // Parsed `ask_inputs_response` payload (answers to an ask_inputs
        // event emitted by the assistant in a prior turn). When present, the
        // user's answers are appended onto the previous assistant message
        // instead of being stored as a new user message.
        askInputsResponse: AskInputsResponseRequest | null;
        requestedModel: string | null | undefined;
        requestedReasoning:
            | ReturnType<typeof resolveEffectiveReasoningLevel>
            | undefined;
        /** The browser's IANA time zone; unvalidated request input. */
        requestedTimeZone?: unknown;
        /**
         * The organization whose workspace a NEW standalone chat is started
         * in; unvalidated request input. Not consulted for an existing chat,
         * or for one in a project.
         */
        requestedOrgId?: unknown;
        /**
         * The turn is a run's own, generated in the worker with nobody
         * watching (modules/runs). It owns the chat, so the run's busy state
         * does not refuse it, and every connector write waits for approval.
         */
        unattendedRun?: boolean;
        /** Marks a stored user message nobody typed (chat_messages.origin). */
        messageOrigin?: "a2a" | "remote_results" | null;
    },
): Promise<
    | { ok: true; prepared: PreparedChatStream }
    | { ok: false; status: number; code?: string; detail: string }
    // "internal" carries the raw error so the route can hand it to
    // sendInternalError, preserving the request_id in the body and the
    // [http/internal-error] correlation log.
    | { ok: false; internal: true; error: unknown }
> {
    const { userId, userEmail, messages } = args;
    let chatId = args.chatId;
    let chatTitle: string | null = null;
    let chatModel: string | null = null;
    let chatReasoningLevel: string | null = null;
    let resolvedProjectId: string | null = args.projectId;
    let canReadProjectMemory = false;
    let canCurateProjectMemory = false;
    let memorySharedAudience = false;
    // Whether the document-writing tools are offered this turn. A standalone
    // chat writes into the caller's own library, so it keeps them; a project
    // chat writes into the PROJECT, and that is a question about the caller's
    // project role, never about their standing in the thread. See the long
    // note in modules/project-chat/projectChat.service.ts — this is the same
    // partition on the route that serves standalone and project chats alike.
    let allowDocumentMutation = true;
    // The organization this chat belongs to: its keys are the ones the turn
    // runs on (see getEffectiveApiKeys).
    let contentOrgId: string | null = null;

    if (chatId) {
        const access = await getAccessibleChat(db, {
            chatId,
            userId,
            userEmail,
        });
        if (!access.ok)
            return { ok: false, status: 404, detail: "Chat not found" };
        // Appending messages (and triggering LLM generation) writes to the
        // chat: member+ only, mirroring the new-chat path below. Viewers
        // can read this chat (GET) but must not be able to write into it.
        if (!can(access.projectRole, "content.edit"))
            return {
                ok: false,
                status: 403,
                detail: "You do not have permission to modify this chat",
            };
        const existing = access.chat;

        const existingProjectId = existing.project_id ?? null;
        if (
            args.projectIdProvided &&
            args.projectId !== existingProjectId
        ) {
            return {
                ok: false,
                status: 400,
                detail: "project_id does not match chat",
            };
        }
        resolvedProjectId = existingProjectId;
        // A database error in the audience check must not escape as a
        // rejected promise: memory bookkeeping never decides whether the
        // user gets an answer, and an unhandled rejection here used to
        // leave the request open with no response and no log.
        try {
            // A chat in an organization's project is the project's
            // audience. One started on its own in an organization is its
            // author's alone until it is shared, like a personal chat — and
            // reads the author's memory for that organization, never their
            // Personal one (see buildMemoryTurn).
            memorySharedAudience =
                (existingProjectId !== null &&
                    (await teamOrgIdOf(db, existing.org_id)) !== null) ||
                existing.user_id !== userId ||
                (await hasDirectContentGrants(db, "chat", existing.id));
        } catch (error) {
            return { ok: false, internal: true, error };
        }
        chatTitle = existing.title;
        chatModel = existing.model;
        chatReasoningLevel = existing.reasoning_level;
        contentOrgId = existing.org_id ?? null;
        if (existingProjectId) {
            // The role above may have come from the chat's own share list;
            // creating documents in the project needs the project's verdict.
            const projectAccess = await checkProjectAccess(
                existingProjectId,
                userId,
                userEmail,
                db,
            );
            canReadProjectMemory = projectAccess.ok;
            canCurateProjectMemory =
                projectAccess.ok &&
                can(projectAccess.projectRole, "content.edit");
            allowDocumentMutation = canCurateProjectMemory;
            if (projectAccess.ok) {
                try {
                    memorySharedAudience =
                        memorySharedAudience ||
                        (await projectHasSharedAudience(
                            db,
                            existingProjectId,
                            projectAccess.project.org_id,
                        ));
                } catch (error) {
                    return { ok: false, internal: true, error };
                }
            }
        }
    }

    if (!chatId) {
        // If creating a chat tied to a project, the user must have access
        // to the project (own or shared). This runs ahead of the model
        // selection because the project decides whose keys the chat runs on.
        const projectAccess = await validateAccessibleProjectId(db, {
            projectId: resolvedProjectId,
            userId,
            userEmail,
        });
        if (!projectAccess.ok)
            return {
                ok: false,
                status: projectAccess.status,
                detail: projectAccess.detail,
            };
        if (resolvedProjectId) {
            const resolvedOrg = await resolveContentOrgId(db, {
                projectId: resolvedProjectId,
            });
            if (!resolvedOrg.ok)
                return { ok: false, internal: true, error: resolvedOrg.detail };
            contentOrgId = resolvedOrg.orgId;
        } else {
            // Started on its own, the chat belongs to the workspace its
            // author is in: that organization's keys and models apply from
            // this first turn.
            const standalone = await resolveStandaloneOrgId(db, {
                userId,
                orgId: args.requestedOrgId,
            });
            if (!standalone.ok)
                return { ok: false, status: 400, detail: standalone.detail };
            contentOrgId = standalone.orgId;
        }
    }

    // A chat is built from documents in its own workspace. Checked before
    // anything is written, so a refused first message leaves no empty chat
    // behind.
    try {
        let workspaceOrgId = contentOrgId;
        if (chatId && resolvedProjectId) {
            // The project says where a project chat lives; a chat row from
            // before chats carried an organization has none of its own.
            const projectOrg = await resolveContentOrgId(db, {
                projectId: resolvedProjectId,
            });
            if (!projectOrg.ok)
                return { ok: false, internal: true, error: projectOrg.detail };
            workspaceOrgId = projectOrg.orgId;
            contentOrgId = projectOrg.orgId;
        }
        const outside = await findNewAttachmentsOutsideWorkspace(db, {
            messages,
            chatId,
            orgId: workspaceOrgId,
        });
        if (outside.length > 0)
            return {
                ok: false,
                status: 400,
                code: DOCUMENT_WORKSPACE_MISMATCH_CODE,
                detail: CHAT_ATTACHMENT_WORKSPACE_MISMATCH_DETAIL,
            };
    } catch (error) {
        return { ok: false, internal: true, error };
    }

    const selection = await resolveUserChatSelection(db, {
        userId,
        chatModel,
        chatReasoningLevel,
        requestedModel: args.requestedModel,
        requestedReasoning: args.requestedReasoning,
        orgId: contentOrgId,
    });
    if (!selection.ok) return selection;
    const { modelSettings, selectedModel, selectedReasoningLevel } = selection;

    if (
        chatId &&
        (chatModel !== selectedModel ||
            chatReasoningLevel !== selectedReasoningLevel)
    ) {
        const { error } = await db
            .from("chats")
            .update({
                model: selectedModel,
                reasoning_level: selectedReasoningLevel,
            })
            .eq("id", chatId);
        if (error) return { ok: false, internal: true, error };
    }

    if (!chatId) {
        canReadProjectMemory = resolvedProjectId !== null;
        canCurateProjectMemory = resolvedProjectId !== null;

        try {
            memorySharedAudience = resolvedProjectId
                ? await projectHasSharedAudience(
                      db,
                      resolvedProjectId,
                      contentOrgId,
                  )
                : false;
        } catch (error) {
            return { ok: false, internal: true, error };
        }
        const { data: newChat, error } = await db
            .from("chats")
            .insert({
                user_id: userId,
                project_id: resolvedProjectId,
                model: selectedModel,
                reasoning_level: selectedReasoningLevel,
                org_id: contentOrgId,
            })
            .select("id, title")
            .single();
        if (error || !newChat) {
            // The route answers 500 without throwing, so this is the one
            // report; the PostgREST error is the cause (its code reaches
            // Sentry), the same wrapper is logged so the bridge skips it.
            const failure = new AppError(
                "db.query_failed",
                "Failed to create chat",
                { cause: error ?? { result: newChat } },
            );
            reportError(failure, { tags: { component: "chat-stream" } });
            console.error("[chat/stream] failed to create chat", failure);
            return { ok: false, status: 500, detail: "Failed to create chat" };
        }
        chatId = newChat.id as string;
        chatTitle = newChat.title;
    }

    if (!chatId) {
        return {
            ok: false,
            status: 500,
            detail: "Failed to initialize chat",
        };
    }

    if (getActiveAssistantTurn(chatId)) {
        return {
            ok: false, status: 409, code: "turn_in_progress",
            detail: "A response is already being generated for this chat.",
        };
    }

    let forceConnectorApproval = args.unattendedRun === true;
    if (args.chatId && !args.unattendedRun) {
        try {
            const runCheck = await checkRunChatTurn(db, chatId, {
                answeringMessageId: args.askInputsResponse?.assistant_message_id ?? null,
            });
            if (!runCheck.ok) return runCheck;
            forceConnectorApproval = runCheck.forceConnectorApproval;
        } catch (error) {
            return { ok: false, internal: true, error };
        }
    }

    devLog("[chat/stream] resolved chatId", chatId);

    const lastUser = [...messages].reverse().find((m) => m.role === "user");
    let completedTurnPersisted = true;
    let memoryTurn: MemoryConversationTurn | null = null;
    let approvalEvents: McpToolEvent[] = [];
    // Sources carried in approved connector results, registered once the
    // request's document context exists.
    const approvedSources: ExternalSource[] = [];
    if (args.askInputsResponse) {
        const appendResult = await appendAskInputsResponseToAssistantMessage(
            db,
            chatId,
            args.askInputsResponse,
            userId,
            lastUser?.files,
        );
        if (appendResult === "forbidden") {
            return {
                ok: false,
                status: 403,
                detail:
                    "Only the user who started this turn can answer these questions",
            };
        }
        if (appendResult === "invalid") {
            return {
                ok: false,
                status: 400,
                detail: "The answers do not match the pending questions",
            };
        }
        if (appendResult === "stale") {
            return {
                ok: false,
                status: 409,
                code: "ask_inputs_stale",
                detail:
                    "These questions have already been answered or are no longer active",
            };
        }
        completedTurnPersisted = appendResult === "appended";
        if (!completedTurnPersisted) {
            return { ok: false, status: 500, detail: "Failed to save message" };
        }
        // The append above is the single-use claim; only now may an approved
        // connector action run, and not in a run cancelled or expired before
        // the claim (checkRunChatTurn read the run before it).
        if (forceConnectorApproval) {
            try {
                const closed = await closedRunFor(db, chatId, args.askInputsResponse.assistant_message_id);
                if (closed) return closed;
            } catch (error) {
                return { ok: false, internal: true, error };
            }
        }
        approvalEvents = await runApprovedConnectorActions({
            db,
            chatId,
            messageId: args.askInputsResponse.assistant_message_id,
            askEventId: args.askInputsResponse.ask_event_id,
            userId,
            orgId: contentOrgId,
            onExternalSource: (source) => approvedSources.push(source),
        });
    } else if (lastUser) {
        const { error: userMessageError } = await db
            .from("chat_messages")
            .insert({
                id: args.inputMessageId,
                chat_id: chatId,
                role: "user",
                content: lastUser.content,
                files: lastUser.files ?? null,
                skill: lastUser.skill ?? null,
                playbook: lastUser.playbook ?? null,
                author_user_id: userId,
                ...(args.messageOrigin ? { origin: args.messageOrigin } : {}),
            });
        if (userMessageError) {
            return { ok: false, internal: true, error: userMessageError };
        }
    }

    if (args.askInputsResponse || lastUser) {
        // The lease is optional bookkeeping: it only stops an older curator
        // from committing mid-turn. beginMemoryConversationTurn now fails
        // open, so a lease failure skips this turn's checkpoint instead of
        // 500ing a request whose user message is already persisted.
        memoryTurn = await beginMemoryConversationTurn({
            db,
            surface: "chat",
            conversationId: chatId,
            actorUserId: userId,
        });
    }

    // From here on a throw (document context, skill store) would strand
    // the conversation turn opened above: the route's finally block only runs
    // once this function has returned it. Release on the way out instead.
    try {
        const history = createAssistantHistoryLoader(db, chatId);
        const { docIndex, docStore } = await buildDocContext(
            messages,
            userId,
            db,
            chatId,
            "chat_messages",
            userEmail,
            history,
        );
        for (const source of approvedSources) {
            registerExternalSource(source, docIndex, docStore);
        }
        const docAvailability = Object.entries(docIndex).map(([doc_id, info]) => ({
            doc_id,
            filename: info.filename,
        }));
        // Generate the nonce before enriching prior events so document filenames
        // and skill titles replayed from earlier turns are fenced as well.
        const nonce = generateSpotlightNonce(chatId);
        const historyMessages = replaysReasoning(selectedModel)
            ? await attachPriorReasoning(messages, chatId, db, "chat_messages", history)
            : messages;
        const timeZone = resolveRequestTimeZone(args.requestedTimeZone);
        const recordForUser = disownsReplayedToolRecord(selectedModel);
        const enrichedMessages = await enrichWithPriorEvents(
            historyMessages,
            chatId,
            db,
            docIndex,
            nonce,
            "chat_messages",
            timeZone,
            recordForUser,
        );
        const {
            api_keys: apiKeys,
            legal_research_us: legalResearchUs,
            title_model: titleModel,
            personalisation,
        } = modelSettings;
        const personalisationPrompt = buildUserPersonalisationPrompt(
            personalisation,
            nonce,
        );
        const userSentAt = await loadUserMessageSentTimes(
            db,
            "chat_messages",
            chatId,
            enrichedMessages,
            !!args.askInputsResponse,
        );
        const apiMessages = buildMessages(
            enrichedMessages,
            docAvailability,
            personalisationPrompt || undefined,
            undefined,
            legalResearchUs,
            nonce,
            "append",
            { timeZone, now: new Date(), userSentAt },
            recordForUser,
        );

        const skillStore = await buildSkillStore(
            userId,
            userEmail,
            db,
            contentOrgId,
            lastUser?.skill?.id,
            args.askInputsResponse
                ? { chatId, messageId: args.askInputsResponse.assistant_message_id }
                : undefined,
        );

        return {
            ok: true,
            prepared: {
                chatId,
                chatTitle,
                lastUser,
                resolvedProjectId,
                completedTurnPersisted,
                approvalEvents,
                allowDocumentMutation,
                canReadProjectMemory,
                canCurateProjectMemory,
                memorySharedAudience,
                memoryTurn,
                docIndex,
                docStore,
                apiMessages,
                skillStore,
                legalResearchUs,
                webSearch: webSearchPlanFor(
                    modelSettings.web_search,
                    selectedModel,
                    apiKeys,
                ),
                apiKeys,
                orgId: contentOrgId,
                titleModel,
                subagentDefaults: {
                    model: modelSettings.subagent_model,
                    reasoning: modelSettings.subagent_reasoning,
                },
                selectedModel,
                selectedReasoningLevel,
                nonce,
                forceConnectorApproval,
            },
        };
    } catch (error) {
        if (memoryTurn) {
            try {
                await releaseMemoryConversationTurn({
                    db,
                    surface: "chat",
                    conversationId: chatId,
                    turn: memoryTurn,
                });
            } catch {
                log.warn("memory", "chat activity release failed", {
                    chatId,
                });
            }
        }
        throw error;
    }
}
