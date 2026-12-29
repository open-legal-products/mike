import { BACKEND_REPORTING_OWNER } from "../../lib/reportedUpstreamCodes";
import { abortable } from "../../lib/abortable";
import {
    attachAssistantTurnSse,
    getActiveAssistantTurn,
    getAssistantTurnRun,
    startAssistantTurnRun,
} from "../../lib/assistantTurnRuns";
import { stopOutcomeFrame } from "../../lib/streamRuns";
// HTTP layer for the chat module.
//
// Route handlers parse params/query/body, call the chat.service functions,
// and map their typed results onto status codes and JSON. The SSE streaming
// loop for POST /chat (header flush, runLLMStream, abort handling,
// assistant-message persistence) stays here — its ordering is delicate; the
// pre-stream preparation lives in chat.service.ts.

import { Router } from "express";
import { randomUUID } from "node:crypto";
import { requireAuth } from "../../middleware/auth";
import { asyncRoute, routerErrorHandler } from "../../middleware/asyncRoute";
import { createServerSupabase } from "../../lib/supabase";
import { enqueueChatTurnAudit, stoppedTurnAuditStatus } from "../../lib/audit";
import {
    appendAssistantEventsToMessage,
    AssistantStreamError,
    assistantStreamErrorPayload,
    buildStoppedAssistantEvent,
    buildStoppedAssistantMessage,
    isAbortError,
    isMeaningfulTextlessAssistantOutput,
    runLLMStream,
    stripTransientAssistantEvents,
    throwIfTurnStopped,
    writeApprovedConnectorFrames,
    parseChatMessages,
    parseOptionalAskInputsResponse,
    parseOptionalChatId,
    parseOptionalModel,
    parseOptionalReasoning,
    parseOptionalProjectId,
    createReservedAssistantMessageUpdater,
    createSubagentRunStore,
    logAssistantMessageFailure,
    requestIdOf,
    reserveAssistantMessage,
} from "./engine/index";
import { setOperation, isReported, reportError } from "../../lib/observability/sentry";
import { normalizeEmail } from "../../lib/access";
import { teamOrgIdOf } from "../../lib/personalOrgs";
import { can, canDeleteChat } from "../../lib/permissions";
import { generateAssistantChatTitle, logChatTitleFailure } from "./chat.title";
import { sendInternalError } from "../../lib/httpError";
import { sendServiceFailure } from "../../lib/serviceResult";
import { titleModelForChat } from "../../lib/modelSelection";
import {
    releaseMemoryConversationTurn,
    scheduleMemoryConsolidation,
} from "../../lib/memory/schedule";
import {
    createChat,
    deleteChat,
    discardRejectedChatInput,
    devLog,
    getAccessibleChat,
    getChatMessages,
    grantChatAccess,
    listChatGrants,
    listChatPeople,
    listChats,
    prepareChatStream,
    revokeChatAccess,
    leaveChat,
    withChatLeaveAccess,
    updateChatSettings,
    updateChatTitle,
} from "./chat.service";
import {
    resolveWorkspaceFilter,
    sendWorkspaceFailure,
} from "../../lib/workspace";
import { log } from "../../lib/log";
import { beginDesktopChatTurn } from "./chat.desktopJournal";
import { afterChatTurn, openRunStatus, remoteAnswersHeld } from "../../lib/agentRunChats";

export const chatRouter = Router();

// GET /chat
// Lists every chat the caller could open: the RPC's predicate mirrors
// ensureChatAccess branch for branch (creator, direct grant, accessible
// project), so the list and GET /chat/:chatId can never disagree
// about what exists. Each row carries is_owner so the sidebar can tell the
// caller's own chats from colleagues' ones — provenance, not a role.
chatRouter.get("/", requireAuth, asyncRoute(async (req, res) => {
    const userId = res.locals.userId as string;
    const userEmail = res.locals.userEmail as string | undefined;
    const db = createServerSupabase();
    const requestedLimit = Number.parseInt(String(req.query.limit ?? ""), 10);
    const requestedOffset = Number.parseInt(String(req.query.offset ?? ""), 10);
    const limit = Number.isFinite(requestedLimit)
        ? Math.min(Math.max(requestedLimit, 1), 100)
        : null;
    const offset =
        Number.isFinite(requestedOffset) && requestedOffset > 0
            ? requestedOffset
            : 0;
    const beforeUpdatedAt =
        typeof req.query.before_updated_at === "string"
            ? req.query.before_updated_at
            : null;
    const beforeId =
        typeof req.query.before_id === "string" ? req.query.before_id : null;
    if ((beforeUpdatedAt === null) !== (beforeId === null)) {
        return void res.status(400).json({
            detail: "before_updated_at and before_id must be provided together",
        });
    }
    if (
        beforeUpdatedAt !== null &&
        (!Number.isFinite(Date.parse(beforeUpdatedAt)) ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
                beforeId!,
            ))
    ) {
        return void res.status(400).json({ detail: "Invalid chat cursor" });
    }

    const workspace = await resolveWorkspaceFilter(
        db,
        userId,
        req.query.workspace,
    );
    if (!workspace.ok) return void sendWorkspaceFailure(res, workspace);

    const result = await listChats(db, {
        userId,
        userEmail,
        limit,
        offset,
        beforeUpdatedAt,
        beforeId,
        workspace: workspace.workspace,
    });
    if (!result.ok) return void sendInternalError(res, result.error);
    res.json(result.data);
}));

// POST /chat/create
chatRouter.post("/create", requireAuth, asyncRoute(async (req, res) => {
    const userId = res.locals.userId as string;
    const userEmail = res.locals.userEmail as string | undefined;
    const parsedProjectId = parseOptionalProjectId(req.body?.project_id);
    if (!parsedProjectId.ok) {
        return void res.status(400).json({ detail: parsedProjectId.detail });
    }
    const projectId = parsedProjectId.value.projectId;
    const db = createServerSupabase();

    const result = await createChat(db, {
        userId,
        userEmail,
        projectId,
        orgId: req.body?.org_id,
    });
    if (!result.ok) {
        if (result.kind === "error")
            return void sendInternalError(res, result.error);
        return void res.status(result.status).json({ detail: result.detail });
    }
    res.json({ id: result.id });
}));

// GET /chat/:chatId
chatRouter.get("/:chatId", requireAuth, asyncRoute(async (req, res) => {
    const userId = res.locals.userId as string;
    const userEmail = res.locals.userEmail as string | undefined;
    const { chatId } = req.params;
    const db = createServerSupabase();

    // Reading a chat only needs visibility (project.view) — org viewers
    // are allowed here even though they cannot write to the chat.
    const access = await getAccessibleChat(db, { chatId, userId, userEmail });
    if (!access.ok)
        return void res.status(404).json({ detail: "Chat not found" });

    const leaveAccess = await withChatLeaveAccess(
        db,
        [{ ...access.chat, access_role: access.projectRole }],
        userEmail,
    );
    if (!leaveAccess.ok) return void sendServiceFailure(res, leaveAccess);
    const messages = await getChatMessages(db, chatId);
    // access_role/is_owner mirror the project and review detail responses so
    // the client can render per-role affordances instead of re-deriving them.
    res.json({
        chat: { ...access.chat, can_leave: leaveAccess.data[0].can_leave },
        is_owner: access.isCreator,
        access_role: access.projectRole,
        messages,
        // A turn still generating into this chat, so a client that has just
        // loaded (a refresh, a second tab) can attach to it instead of
        // showing the hidden reservation as "no answer".
        active_turn: getActiveAssistantTurn(chatId),
        // A run writing into this chat from the worker, which the client
        // follows by reloading (it cannot attach to that turn).
        open_run_status: await openRunStatus(db, chatId),
        // Remote agents' answers that come in once the person has replied.
        remote_answers_held: await remoteAnswersHeld(db, chatId),
    });
}));

// POST /chat/:chatId/leave — revoke only the authenticated recipient.
chatRouter.post("/:chatId/leave", requireAuth, asyncRoute(async (req, res) => {
    const result = await leaveChat(createServerSupabase(), {
        chatId: req.params.chatId,
        userId: res.locals.userId as string,
        userEmail: res.locals.userEmail as string | undefined,
    });
    if (!result.ok) return void sendServiceFailure(res, result);
    res.status(204).end();
}));

// GET /chat/:chatId/turn/:turnId/stream?from=<seq>
// Attach to a turn that is (or was, within the retention window) generating
// into this chat. Frames with a sequence number >= `from` are replayed, then
// the live ones follow until the turn ends. Visibility is enough to watch,
// as it is for reading the transcript. Project chats use this too: the turn
// is keyed by chat, not by the route that started it.
chatRouter.get("/:chatId/turn/:turnId/stream", requireAuth, asyncRoute(async (req, res) => {
    setOperation("chat.turn");
    const userId = res.locals.userId as string;
    const userEmail = res.locals.userEmail as string | undefined;
    const { chatId, turnId } = req.params;
    const db = createServerSupabase();
    const access = await getAccessibleChat(db, { chatId, userId, userEmail });
    if (!access.ok)
        return void res.status(404).json({ detail: "Chat not found" });
    const run = getAssistantTurnRun(turnId);
    if (!run || run.chatId !== chatId) {
        return void res.status(404).json({
            code: "turn_not_found",
            detail: "This response is no longer being generated.",
        });
    }
    const rawFrom = Number.parseInt(String(req.query.from ?? "1"), 10);
    const from = Number.isFinite(rawFrom) && rawFrom > 0 ? rawFrom : 1;
    attachAssistantTurnSse(res, run, from);
}));

// POST /chat/:chatId/turn/:turnId/stop
// The one way to cut a generation short. Closing the SSE socket no longer
// does it, so the client's Stop control calls this. Stopping needs the same
// standing as sending: the thread's creator, or content.edit on the project.
chatRouter.post("/:chatId/turn/:turnId/stop", requireAuth, asyncRoute(async (req, res) => {
    const userId = res.locals.userId as string;
    const userEmail = res.locals.userEmail as string | undefined;
    const { chatId, turnId } = req.params;
    const db = createServerSupabase();
    const access = await getAccessibleChat(db, { chatId, userId, userEmail });
    if (!access.ok)
        return void res.status(404).json({ detail: "Chat not found" });
    if (!access.isCreator && !can(access.projectRole, "content.edit")) {
        return void res.status(403).json({
            code: "chat_write_forbidden",
            detail: "Only the chat's creator or a project editor can stop this response.",
        });
    }
    const run = getAssistantTurnRun(turnId);
    if (!run || run.chatId !== chatId) {
        return void res.status(404).json({
            code: "turn_not_found",
            detail: "This response is no longer being generated.",
        });
    }
    if (run.finished) return void res.json({ stopped: false, finished: true });
    run.stop();
    res.json({ stopped: true, finished: false });
}));

// GET /chat/:chatId/people
// The chat's creator + every direct grantee, resolved to
// {email, display_name, role} — the same roster shape as
// GET /projects/:projectId/people, including its nullable `owner` (a chat in
// an organization project outlives its author's account). Visible to anyone
// who can see the chat.
chatRouter.get("/:chatId/people", requireAuth, asyncRoute(async (req, res) => {
    const userId = res.locals.userId as string;
    const userEmail = res.locals.userEmail as string | undefined;
    const { chatId } = req.params;
    const db = createServerSupabase();

    const access = await getAccessibleChat(db, { chatId, userId, userEmail });
    if (!access.ok)
        return void res.status(404).json({ detail: "Chat not found" });

    const people = await listChatPeople(db, access.chat);
    if (!people.ok) return void sendInternalError(res, people.detail);
    res.json(people);
}));

// GET /chat/:chatId/access — role-aware direct grants, admin-only.
chatRouter.get("/:chatId/access", requireAuth, asyncRoute(async (req, res) => {
    const userId = res.locals.userId as string;
    const userEmail = res.locals.userEmail as string | undefined;
    const { chatId } = req.params;
    const db = createServerSupabase();
    const access = await getAccessibleChat(db, { chatId, userId, userEmail });
    if (!access.ok)
        return void res.status(404).json({ detail: "Chat not found" });
    if (!can(access.projectRole, "access.manage"))
        return void res.status(403).json({
            detail: "Only a chat owner can change who has access.",
        });
    if (access.chat.project_id)
        return void res.json({
            scope: "project",
            inherited_from_project_id: access.chat.project_id,
            org_id: access.chat.org_id ?? null,
            access_role: access.projectRole,
            grants: [],
        });
    const listed = await listChatGrants(db, chatId);
    if (!listed.ok) return void sendInternalError(res, listed.detail);
    res.json({
        scope: "direct",
        // The organization whose members it can be shared with, or null for
        // a personal chat, which can be shared with anyone.
        org_id: await teamOrgIdOf(db, access.chat.org_id),
        access_role: access.projectRole,
        grants: listed.grants,
    });
}));

// POST /chat/:chatId/access — grant or re-role one recipient.
chatRouter.post("/:chatId/access", requireAuth, asyncRoute(async (req, res) => {
    const userId = res.locals.userId as string;
    const userEmail = res.locals.userEmail as string | undefined;
    const { chatId } = req.params;
    const db = createServerSupabase();
    const access = await getAccessibleChat(db, { chatId, userId, userEmail });
    if (!access.ok)
        return void res.status(404).json({ detail: "Chat not found" });
    if (!can(access.projectRole, "access.manage"))
        return void res.status(403).json({
            detail: "Only a chat owner can change who has access.",
        });
    if (access.chat.project_id)
        return void res.status(409).json({
            code: "access_inherited",
            detail: "Project-owned chats inherit access from their project.",
        });
    const email = normalizeEmail(
        typeof req.body?.email === "string" ? req.body.email : null,
    );
    if (email && normalizeEmail(userEmail) === email)
        return void res
            .status(400)
            .json({ detail: "You cannot share a chat with yourself." });
    if (req.body?.role === "deny")
        return void res.status(400).json({
            detail: "Deny is only available for organization members",
        });
    const result = await grantChatAccess(db, {
        chatId,
        chat: access.chat,
        userId,
        email: req.body?.email,
        role: req.body?.role,
    });
    if (!result.ok) {
        if (result.kind === "validation")
            return void res.status(400).json({ detail: result.detail });
        return void sendInternalError(res, result.detail);
    }
    res.status(201).json(result.grant);
}));

// DELETE /chat/:chatId/access/:email — revoke one recipient.
chatRouter.delete("/:chatId/access/:email", requireAuth, asyncRoute(async (req, res) => {
    const userId = res.locals.userId as string;
    const userEmail = res.locals.userEmail as string | undefined;
    const { chatId } = req.params;
    const db = createServerSupabase();
    const access = await getAccessibleChat(db, { chatId, userId, userEmail });
    if (!access.ok)
        return void res.status(404).json({ detail: "Chat not found" });
    if (!can(access.projectRole, "access.manage"))
        return void res.status(403).json({
            detail: "Only a chat owner can change who has access.",
        });
    if (access.chat.project_id)
        return void res.status(409).json({
            code: "access_inherited",
            detail: "Project-owned chats inherit access from their project.",
        });
    const result = await revokeChatAccess(db, {
        chatId,
        email: decodeURIComponent(req.params.email),
    });
    if (!result.ok) return void sendInternalError(res, result.detail);
    if (!result.removed)
        return void res.status(404).json({ detail: "Access grant not found" });
    res.status(204).send();
}));

// PATCH /chat/:chatId — rename and/or edit sharing.
chatRouter.patch("/:chatId", requireAuth, asyncRoute(async (req, res) => {
    const userId = res.locals.userId as string;
    const userEmail = res.locals.userEmail as string | undefined;
    const { chatId } = req.params;
    let title: string | undefined;
    const body =
        req.body && typeof req.body === "object" && !Array.isArray(req.body)
            ? (req.body as Record<string, unknown>)
            : {};

    // Validate the SHAPE of what arrived instead of coercing it.
    // `String(req.body.title)` accepts anything: `{}` becomes the literal
    // title "[object Object]" and `42` becomes "42", so a client bug is
    // stored as data and discovered later by a human reading a nonsense chat
    // name. Refusing names the problem while it is still fixable.
    if (body.title != null) {
        if (typeof body.title !== "string")
            return void res
                .status(400)
                .json({ detail: "title must be a string" });
        const trimmed = body.title.trim();
        if (!trimmed)
            return void res.status(400).json({ detail: "title is required" });
        title = trimmed;
    }
    if ("shared_with" in body)
        return void res.status(400).json({
            detail:
                "shared_with is no longer supported; use the chat access endpoints.",
        });
    const hasModel = req.body.model != null;
    const parsedModel = parseOptionalModel(req.body.model);
    if (hasModel && !parsedModel.ok) {
        return void res.status(400).json({ detail: parsedModel.detail });
    }
    const hasReasoning = req.body.reasoningLevel != null;
    const parsedReasoning = parseOptionalReasoning(req.body.reasoningLevel);
    if (hasReasoning && !parsedReasoning.ok) {
        return void res.status(400).json({ detail: parsedReasoning.detail });
    }

    if (title === undefined && !hasModel && !hasReasoning)
        return void res.status(400).json({
            detail: "title, model or reasoningLevel is required",
        });

    const db = createServerSupabase();
    const access = await getAccessibleChat(db, { chatId, userId, userEmail });
    if (!access.ok)
        return void res.status(404).json({ detail: "Chat not found" });
    // Managing the chat title belongs to owners; editors can still send
    // messages and choose the model/reasoning used for their responses.
    if (title != null && !can(access.projectRole, "access.manage"))
        return void res
            .status(403)
            .json({ detail: "You do not have permission to modify this chat" });
    if ((hasModel || hasReasoning) && !can(access.projectRole, "content.edit"))
        return void res
            .status(403)
            .json({ detail: "You do not have permission to modify this chat" });

    const result = await updateChatSettings(db, {
        chatId,
        userId,
        chatModel: access.chat.model,
        orgId: access.chat.org_id ?? null,
        ...(title !== undefined ? { title } : {}),
        ...(hasModel
            ? {
                  requestedModel: parsedModel.ok
                      ? parsedModel.value
                      : undefined,
              }
            : {}),
        ...(hasReasoning && parsedReasoning.ok && parsedReasoning.value
            ? { reasoningLevel: parsedReasoning.value }
            : {}),
    });
    if (!result.ok) {
        if (result.kind === "model")
            return void res
                .status(result.status)
                .json({ code: result.code, detail: result.detail });
        if (result.kind === "error")
            return void sendInternalError(res, result.error);
        return void res.status(404).json({ detail: "Chat not found" });
    }
    res.json(result.data);
}));

// DELETE /chat/:chatId
chatRouter.delete("/:chatId", requireAuth, asyncRoute(async (req, res) => {
    const userId = res.locals.userId as string;
    const userEmail = res.locals.userEmail as string | undefined;
    const { chatId } = req.params;
    const db = createServerSupabase();
    const access = await getAccessibleChat(db, { chatId, userId, userEmail });
    if (!access.ok)
        return void res.status(404).json({ detail: "Chat not found" });
    if (!canDeleteChat(access))
        return void res
            .status(403)
            .json({ detail: "You do not have permission to delete this chat" });

    const result = await deleteChat(db, { chatId });
    if (!result.ok) return void sendInternalError(res, result.error);
    res.status(204).send();
}));

// POST /chat — streaming
chatRouter.post("/", requireAuth, asyncRoute(async (req, res) => {
    setOperation("chat.turn");
    const requestId = requestIdOf(res);
    const userId = res.locals.userId as string;
    const body =
        req.body && typeof req.body === "object" && !Array.isArray(req.body)
            ? (req.body as Record<string, unknown>)
            : {};
    const parsedMessages = parseChatMessages(body.messages);
    if (!parsedMessages.ok) {
        return void res.status(400).json({ detail: parsedMessages.detail });
    }
    const parsedChatId = parseOptionalChatId(body.chat_id);
    if (!parsedChatId.ok) {
        return void res.status(400).json({ detail: parsedChatId.detail });
    }
    const parsedProjectId = parseOptionalProjectId(body.project_id);
    if (!parsedProjectId.ok) {
        return void res.status(400).json({ detail: parsedProjectId.detail });
    }
    const parsedModel = parseOptionalModel(body.model);
    if (!parsedModel.ok) {
        return void res.status(400).json({ detail: parsedModel.detail });
    }
    const parsedReasoning = parseOptionalReasoning(body.reasoning);
    if (!parsedReasoning.ok) {
        return void res.status(400).json({ detail: parsedReasoning.detail });
    }
    const parsedAskInputsResponse = parseOptionalAskInputsResponse(
        body.ask_inputs_response,
    );
    if (!parsedAskInputsResponse.ok) {
        return void res
            .status(400)
            .json({ detail: parsedAskInputsResponse.detail });
    }
    const messages = parsedMessages.value;
    const chat_id = parsedChatId.value;
    const project_id = parsedProjectId.value.projectId;
    const model = parsedModel.value;
    const askInputsResponse = parsedAskInputsResponse.value;
    // Reserve a stable assistant identity before streaming. This lets clients
    // associate streamed UI with the same durable message after a reload.
    const assistantMessageId = askInputsResponse ? null : randomUUID();
    const turnMessageId =
        assistantMessageId ?? askInputsResponse?.assistant_message_id ?? "";
    const inputMessageId = askInputsResponse ? null : randomUUID();

    devLog("[chat/stream] incoming request", {
        userId,
        chat_id,
        project_id,
        model,
        messageCount: messages?.length,
    });

    const userEmail = res.locals.userEmail as string | undefined;
    const db = createServerSupabase();

    const prep = await prepareChatStream(db, {
        userId,
        userEmail,
        messages,
        chatId: chat_id ?? null,
        inputMessageId,
        projectIdProvided: parsedProjectId.value.provided,
        projectId: parsedProjectId.value.projectId,
        askInputsResponse,
        requestedModel: model,
        requestedReasoning: parsedReasoning.value,
        requestedTimeZone: req.body?.time_zone,
        requestedOrgId: req.body?.org_id,
    });
    if (!prep.ok) {
        if ("internal" in prep) return void sendInternalError(res, prep.error);
        return void res.status(prep.status).json({
            ...(prep.code ? { code: prep.code } : {}),
            detail: prep.detail,
        });
    }

    const {
        chatId,
        lastUser,
        resolvedProjectId,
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
        webSearch,
        apiKeys,
        orgId,
        titleModel,
        subagentDefaults,
        selectedModel,
        selectedReasoningLevel,
        nonce,
        approvalEvents,
        forceConnectorApproval,
    } = prep.prepared;
    let chatTitle = prep.prepared.chatTitle;
    let completedTurnPersisted = prep.prepared.completedTurnPersisted;
    let memoryTurnScheduled = false;
    const subagentRuns = createSubagentRunStore({
        db,
        userId,
        userEmail,
        chatId,
        messageId: turnMessageId,
    });

    devLog("[chat/stream] starting LLM stream", {
        apiMessageCount: apiMessages.length,
        docCount: Object.keys(docIndex).length,
        skillCount: Object.keys(skillStore).length,
    });

    let journal: Awaited<ReturnType<typeof beginDesktopChatTurn>> | undefined;
    try {
        // The generation is a server-owned run from here on: it survives the
        // caller's socket (a refresh, a closed tab) and only the Stop
        // endpoint aborts it. One run per chat at a time.
        const run = startAssistantTurnRun({
            id: assistantMessageId ?? randomUUID(),
            chatId,
            userId,
            assistantMessageId: turnMessageId,
        });
        if (!run) {
            if (inputMessageId) {
                const discarded = await discardRejectedChatInput(db, {
                    chatId, inputMessageId, userId,
                });
                if (!discarded.ok) return void sendInternalError(res, discarded.error);
            }
            return void res.status(409).json({
                code: "turn_in_progress",
                detail: "A response is already being generated for this chat.",
            });
        }
        // Make the advertised identity durable before the response becomes an
        // SSE stream. If this reservation fails, return a normal HTTP error
        // while headers are still mutable; clients must never receive an ID
        // that cannot subsequently be loaded from chat history.
        if (assistantMessageId) {
            const reservation = {
                id: assistantMessageId, chatId,
                inputMessageId: inputMessageId as string, authorUserId: userId,
            };
            const journalRoot = process.env.MIKE_DESKTOP_PI_JOURNAL_DIR;
            let reserveError: unknown;
            try {
                if (journalRoot) journal = await beginDesktopChatTurn(journalRoot, reservation);
                reserveError = await reserveAssistantMessage({ db, table: "chat_messages", ...reservation });
            } catch (error) {
                reserveError = error;
            }
            if (reserveError) {
                logAssistantMessageFailure({
                    kind: "chat.message_reserve_failed",
                    label: "[chat/stream] failed to reserve assistant message",
                    cause: reserveError,
                    component: "chat-stream",
                });
                run.finish();
                return void res
                    .status(500)
                    .json({ detail: "Failed to start assistant response" });
            }
        }

        const stream = attachAssistantTurnSse(res, run);
        const write = stream.write;
        const writeReservedAssistantMessage =
            createReservedAssistantMessageUpdater({
                db,
                table: "chat_messages",
                id: assistantMessageId ?? "",
                chatId,
                enabled: !!assistantMessageId,
            });

        const updateReservedAssistantMessage = (content: unknown, citations: unknown) =>
            journal ? journal.save(writeReservedAssistantMessage, content, citations, stream.signal)
                    : writeReservedAssistantMessage(content, citations);

        let titlePromise: Promise<void> = Promise.resolve();
        // A holder, not a `let`: it is assigned inside the title promise's
        // catch, which TypeScript's flow analysis cannot see.
        const titleOutcome: { failure: { error: unknown } | null } = { failure: null };
        // Where the finished answer was saved, once it was. A stop that is seen
        // only after the save marks that answer as stopped instead of saving it
        // a second time.
        let savedAnswerMessageId: string | null = null;
        try {
            write(
                `data: ${JSON.stringify({
                    type: "chat_id",
                    chatId,
                    turnId: run.id,
                    ...(assistantMessageId ? { assistantMessageId } : {}),
                })}\n\n`,
            );
            writeApprovedConnectorFrames(write, approvalEvents);

            const shouldGenerateTitle =
                !chatTitle && !!lastUser?.content && !askInputsResponse;
            const titleMessage = lastUser
                ? [
                      lastUser.content,
                      lastUser.skill
                          ? `Skill: ${lastUser.skill.title}`
                          : "",
                      lastUser.playbook
                          ? `Playbook: ${lastUser.playbook.title}`
                          : "",
                      lastUser.files?.length
                          ? `Files: ${lastUser.files.map((file) => file.filename).join(", ")}`
                          : "",
                  ]
                      .filter(Boolean)
                      .join("\n")
                : "";
            titlePromise = shouldGenerateTitle
                ? generateAssistantChatTitle({
                      abortSignal: stream.signal,
                      model: titleModelForChat(selectedModel, titleModel),
                      message: titleMessage,
                      apiKeys,
                      usage: { userId, orgId: orgId ?? null },
                  })
                      .then(async (title) => {
                          if (stream.signal.aborted) return;
                          const saved = await updateChatTitle(db, {
                              chatId,
                              title,
                          });
                          if (!saved.ok) throw saved.error;
                          chatTitle = title;
                          if (!stream.signal.aborted) {
                              write(
                                  `data: ${JSON.stringify({ type: "chat_title", chatId, title })}\n\n`,
                              );
                          }
                      })
                      .catch((error) => {
                          // Decided once the reply has settled: see the
                          // logChatTitleFailure calls below.
                          if (!stream.signal.aborted) titleOutcome.failure = { error };
                      })
                : Promise.resolve();

            const { fullText, events, citations } = await runLLMStream({
                onActivity: run?.touch,
                apiMessages,
                docStore,
                docIndex,
                userId,
                userEmail,
                db,
                write,
                allowDocumentMutation,
                skillStore,
                includeResearchTools: legalResearchUs,
                webSearch,
                subagentRuns,
                subagentDefaults,
                model: selectedModel,
                reasoning: selectedReasoningLevel,
                apiKeys,
                orgId,
                signal: stream.signal,
                projectId: resolvedProjectId,
                conversationId: chatId,
                includeMemory: true,
                connectorApprovals: true,
                forceConnectorApproval,
                memoryProjectId: canReadProjectMemory
                    ? resolvedProjectId
                    : null,
                memorySharedAudience,
                nonce,
                // This route first makes the advertised assistant ID durable.
                // It emits [DONE] only after the reserved row has been
                // populated.
                emitDone: false,
            });
            throwIfTurnStopped(stream.signal, { fullText, events, citations });

            devLog("[chat/stream] LLM stream finished", {
                fullTextLen: fullText?.length ?? 0,
                eventCount: events?.length ?? 0,
            });

            // Upstream providers occasionally end the stream cleanly but empty
            // (observed via OpenRouter). Silence reads as a hung composer, so
            // surface it — unless tools produced visible artifacts, which carry
            // their own completion signal.
            const hasToolOutput =
                approvalEvents.length > 0 ||
                events?.some(isMeaningfulTextlessAssistantOutput);
            if (!fullText?.trim() && !hasToolOutput) {
                write(
                    `data: ${JSON.stringify({
                        type: "error",
                        message:
                            "The model returned an empty response. Try again, or pick a different model.",
                        safe_to_display: true,
                        ...(requestId ? { request_id: requestId } : {}),
                    })}\n\n`,
                );
                write("data: [DONE]\n\n");
                return;
            }

            const persistedEvents = stripTransientAssistantEvents(events);
            if (askInputsResponse) {
                const appended = await appendAssistantEventsToMessage(
                    db,
                    chatId,
                    askInputsResponse.assistant_message_id,
                    userId,
                    persistedEvents,
                    citations,
                );
                completedTurnPersisted = appended;
                if (appended) {
                    savedAnswerMessageId = askInputsResponse.assistant_message_id;
                }
            } else {
                const saveError = await updateReservedAssistantMessage(
                    persistedEvents.length ? persistedEvents : null,
                    citations.length ? citations : null,
                );
                if (saveError) {
                    logAssistantMessageFailure({
                        kind: "chat.message_save_failed",
                        label: "[chat/stream] failed to save assistant response",
                        cause: saveError,
                        component: "chat-stream",
                    });
                    // A turn stopped while the save was pending ends as stopped,
                    // not as a save failure (the stop path saves it again).
                    throwIfTurnStopped(stream.signal, { fullText, events, citations });
                    write(
                        `data: ${JSON.stringify({
                            type: "error",
                            message:
                                "The response was generated but could not be saved.",
                            reporting_owner: BACKEND_REPORTING_OWNER,
                            ...(requestId ? { request_id: requestId } : {}),
                        })}\n\n`,
                    );
                    write("data: [DONE]\n\n");
                    return;
                }
                savedAnswerMessageId = assistantMessageId;
            }
            await subagentRuns.flush();

            await abortable(titlePromise, stream.signal).catch(() => {});
            if (titleOutcome.failure) {
                logChatTitleFailure(
                    "[chat/stream] failed to generate chat title",
                    titleOutcome.failure.error,
                    null,
                );
            }

            // The answer is saved, but the turn may have been stopped while it was
            // being saved (or while the title was awaited). A stop seen here
            // still ends it as stopped: no fallback title, no memory
            // consolidation, and the stored answer gets the stop label.
            throwIfTurnStopped(stream.signal, { fullText, events, citations });

            if (!chatTitle && lastUser?.content) {
                const title = lastUser.content.slice(0, 120);
                // The SSE response is already streaming, so a failure here
                // cannot become an HTTP error — but it must not be announced
                // either: an ignored error pushed a chat_title frame the
                // client rendered and the next reload undid. Log it and leave
                // the chat untitled.
                const saved = await updateChatTitle(db, { chatId, title });
                if (!saved.ok) {
                    logAssistantMessageFailure({
                        kind: "chat.title_failed",
                        label: "[chat/stream] failed to save chat title",
                        cause: saved.error,
                        component: "chat-stream",
                    });
                } else {
                    chatTitle = title;
                    if (shouldGenerateTitle && !stream.signal.aborted) {
                        write(
                            `data: ${JSON.stringify({ type: "chat_title", chatId, title })}\n\n`,
                        );
                    }
                }
            }

            // ask_inputs is an intentional pause, not a completed conversation.
            // A continuation reuses the preceding assistant row, so resolve that
            // durable identity only when there is no newly reserved message id.
            if (
                completedTurnPersisted &&
                !persistedEvents.some(
                    (event) =>
                        event.type === "ask_inputs" || event.type === "error",
                )
            ) {
                const completedTurnId =
                    assistantMessageId ??
                    askInputsResponse?.assistant_message_id ??
                    null;
                if (completedTurnId) {
                    const scheduled = await scheduleMemoryConsolidation({
                        db,
                        surface: "chat",
                        conversationId: chatId,
                        actorUserId: userId,
                        projectId: canCurateProjectMemory
                            ? resolvedProjectId
                            : null,
                        turnId: completedTurnId,
                        turn: memoryTurn,
                    });
                    memoryTurnScheduled = scheduled != null;
                }
            }
            void enqueueChatTurnAudit(
                db,
                {
                    userId,
                    orgId,
                    userEmail,
                    chatId,
                    projectId: resolvedProjectId,
                    title:
                        chatTitle ?? lastUser?.content?.slice(0, 120) ?? null,
                    model: selectedModel,
                },
                persistedEvents,
            );
            write("data: [DONE]\n\n");
        } catch (err) {
            // The title ran in parallel with the reply; only now is it known
            // whether its failure is the reply's failure seen twice.
            await abortable(titlePromise, stream.signal).catch(() => {});
            if (titleOutcome.failure) {
                logChatTitleFailure(
                    "[chat/stream] failed to generate chat title",
                    titleOutcome.failure.error,
                    isAbortError(err) ? null : err,
                );
            }
            if (isAbortError(err)) {
                devLog("[chat/stream] turn stopped", { chatId });
                // The events the turn finished before it stopped: a document
                // it edited or created has a new version even though the turn
                // did not complete, so its audit row is written all the same.
                void enqueueChatTurnAudit(
                    db,
                    {
                        userId,
                        orgId,
                        userEmail,
                        chatId,
                        projectId: resolvedProjectId,
                        title: chatTitle,
                        model: selectedModel,
                        status: stoppedTurnAuditStatus(run?.stopReason),
                    },
                    err instanceof AssistantStreamError ? err.events : null,
                );
                if (err instanceof AssistantStreamError) {
                    const partial = savedAnswerMessageId
                        ? {
                              events: [buildStoppedAssistantEvent(run?.stopReason)],
                              citations: [],
                          }
                        : buildStoppedAssistantMessage({
                              stopReason: run?.stopReason,
                              events: err.events,
                              citations: err.citations,
                          });
                    let saveError: unknown | null = null;
                    if (savedAnswerMessageId) {
                        // The finished answer is already stored: add only what
                        // marks it as stopped (the label after its events).
                        await appendAssistantEventsToMessage(
                            db,
                            chatId,
                            savedAnswerMessageId,
                            userId,
                            partial.events,
                            [],
                        );
                    } else if (askInputsResponse) {
                        await appendAssistantEventsToMessage(
                            db,
                            chatId,
                            askInputsResponse.assistant_message_id,
                            userId,
                            partial.events,
                            partial.citations,
                        );
                    } else {
                        saveError = await updateReservedAssistantMessage(
                            partial.events.length ? partial.events : null,
                            partial.citations.length ? partial.citations : null,
                        );
                    }
                    if (saveError) {
                        logAssistantMessageFailure({
                            kind: "chat.message_save_failed",
                            label: "[chat/stream] failed to save aborted stream",
                            cause: saveError,
                            component: "chat-stream",
                        });
                    } else {
                        await subagentRuns.flush();
                    }
                }
                // Readers still attached (Stop came from another tab, or
                // this one is watching) learn the outcome the same way a
                // reload would: persistence uses the same stop reason.
                write(stopOutcomeFrame(run));
                write("data: [DONE]\n\n");
                return;
            }
            if (!isReported(err)) {
                reportError(err, { tags: { operation: "chat.turn", stage: "chat-stream" } });
            }
            console.error("[chat/stream] error:", err);
            const errorPayload = assistantStreamErrorPayload(err, requestId);
            const message = errorPayload.message;
            const errorEvents =
                err instanceof AssistantStreamError
                    ? stripTransientAssistantEvents(err.events)
                    : [{ type: "error" as const, message }];
            try {
                const citations =
                    err instanceof AssistantStreamError ? err.citations : [];
                const saveError = askInputsResponse
                    ? null
                    : await updateReservedAssistantMessage(
                          errorEvents.length ? errorEvents : null,
                          citations.length ? citations : null,
                      );
                if (askInputsResponse) {
                    await appendAssistantEventsToMessage(
                        db,
                        chatId,
                        askInputsResponse.assistant_message_id,
                        userId,
                        errorEvents,
                        citations,
                    );
                }
                if (saveError)
                    logAssistantMessageFailure({
                        kind: "chat.message_save_failed",
                        label: "[chat/stream] failed to save error",
                        cause: saveError,
                        component: "chat-stream",
                    });
                else await subagentRuns.flush();
            } catch (saveErr) {
                logAssistantMessageFailure({
                    kind: "chat.message_save_failed",
                    label: "[chat/stream] failed to save error",
                    cause: saveErr,
                    component: "chat-stream",
                });
            }
            try {
                write(
                    `data: ${JSON.stringify({
                        type: "error",
                        ...errorPayload,
                    })}\n\n`,
                );
                write("data: [DONE]\n\n");
            } catch {
                /* ignore */
            }
        } finally {
            stream.finish();
        }
    } finally {
        // The chat's runs catch up with this turn, and results remote
        // agents sent back while it generated are taken in now that it has
        // finished (lib/agentRunChats.ts).
        await afterChatTurn(db, chatId).catch(() =>
            log.warn("runs", "after-turn bookkeeping failed", { chatId }),
        );
        if (memoryTurn && !memoryTurnScheduled) {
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
        await journal?.finish();
    }
}));

chatRouter.use(routerErrorHandler("[chat]"));
