import { BACKEND_REPORTING_OWNER } from "../../lib/reportedUpstreamCodes";
import { abortable } from "../../lib/abortable";
import {
    attachAssistantTurnSse,
    startAssistantTurnRun,
} from "../../lib/assistantTurnRuns";
import { stopOutcomeFrame } from "../../lib/streamRuns";
// HTTP layer for the project-chat module.
//
// The route handler parses the request body, calls
// prepareProjectChatStream for the pre-stream DB work, and owns the SSE
// streaming loop (header flush, runLLMStream, abort handling,
// assistant-message persistence) — its ordering is delicate.

import { Router } from "express";
import { randomUUID } from "node:crypto";
import { requireAuth } from "../../middleware/auth";
import { asyncRoute, routerErrorHandler } from "../../middleware/asyncRoute";
import { requestDb } from "../../lib/userDb";
import { enqueueChatTurnAudit, stoppedTurnAuditStatus } from "../../lib/audit";
import { setOperation, isReported, reportError } from "../../lib/observability/sentry";
import {
    appendAssistantEventsToMessage,
    AssistantStreamError,
    assistantStreamErrorPayload,
    buildStoppedAssistantEvent,
    buildStoppedAssistantMessage,
    closeAssistantTurn,
    createSubagentRunStore,
    isAbortError,
    logAssistantMessageFailure,
    requestIdOf,
    runLLMStream,
    stripTransientAssistantEvents,
    throwIfTurnStopped,
    writeApprovedConnectorFrames,
    PROJECT_EXTRA_TOOLS,
    parseChatMessages,
    parseOptionalAskInputsResponse,
    parseOptionalAttachedDocuments,
    parseOptionalChatId,
    parseOptionalDisplayedDoc,
    parseOptionalModel,
    parseOptionalReasoning,
} from "../chat/chat.service";
import {
    generateAssistantChatTitle,
    logChatTitleFailure,
} from "../chat/chat.service";
import { titleModelForChat } from "../../lib/modelSelection";
import {
    releaseMemoryConversationTurn,
    scheduleMemoryConsolidation,
} from "../../lib/memory/schedule";
import { sendInternalError } from "../../lib/httpError";
import {
    insertAssistantMessage,
    openProjectAssistantTurn,
    prepareProjectChatStream,
    updateChatTitle,
} from "./projectChat.service";
import { log } from "../../lib/log";

export const projectChatRouter = Router({ mergeParams: true });

// POST /projects/:projectId/chat — streaming
projectChatRouter.post("/", requireAuth, asyncRoute(async (req, res) => {
    setOperation("project_chat.turn");
    const requestId = requestIdOf(res);
    const userId = res.locals.userId as string;
    const userEmail = res.locals.userEmail as string | undefined;
    const { projectId } = req.params;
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
    const parsedModel = parseOptionalModel(body.model);
    if (!parsedModel.ok) {
        return void res.status(400).json({ detail: parsedModel.detail });
    }
    const parsedReasoning = parseOptionalReasoning(body.reasoning);
    if (!parsedReasoning.ok) {
        return void res.status(400).json({ detail: parsedReasoning.detail });
    }
    const parsedDisplayedDoc = parseOptionalDisplayedDoc(body.displayed_doc);
    if (!parsedDisplayedDoc.ok) {
        return void res.status(400).json({ detail: parsedDisplayedDoc.detail });
    }
    const parsedAttachedDocuments = parseOptionalAttachedDocuments(
        body.attached_documents,
    );
    if (!parsedAttachedDocuments.ok) {
        return void res
            .status(400)
            .json({ detail: parsedAttachedDocuments.detail });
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
    const model = parsedModel.value;
    const displayed_doc = parsedDisplayedDoc.value;
    const attached_documents = parsedAttachedDocuments.value;
    const askInputsResponse = parsedAskInputsResponse.value;
    const assistantMessageId = askInputsResponse ? null : randomUUID();
    const turnMessageId =
        assistantMessageId ?? askInputsResponse?.assistant_message_id ?? "";
    const inputMessageId = askInputsResponse ? null : randomUUID();

    const db = requestDb(res);

    const prep = await prepareProjectChatStream(db, {
        userId,
        userEmail,
        projectId,
        messages,
        chatId: chat_id ?? null,
        inputMessageId,
        displayed_doc,
        attached_documents,
        askInputsResponse,
        requestedModel: model,
        requestedReasoning: parsedReasoning.value,
        requestedTimeZone: req.body?.time_zone,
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
        allowDocumentMutation,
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
    } = prep.prepared;
    // Mutable: the title-generation flow below reassigns it once a title
    // has been persisted.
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

    try {
        // The generation is a server-owned run: it survives the caller's
        // socket and only the Stop endpoint (POST /chat/:chatId/turn/:turnId/
        // stop) aborts it. `attachAssistantTurnSse` gives the same
        // { signal, write, finish } the chat route drives its stream with.
        const run = startAssistantTurnRun({
            id: assistantMessageId ?? randomUUID(),
            chatId,
            userId,
            assistantMessageId: turnMessageId,
        });
        if (!run) {
            return void res.status(409).json({
                code: "turn_in_progress",
                detail: "A response is already being generated for this chat.",
            });
        }
        if (assistantMessageId) {
            const reserveError = await openProjectAssistantTurn(db, {
                chatId,
                assistantMessageId,
                inputMessageId,
                authorUserId: userId,
            });
            if (reserveError) {
                logAssistantMessageFailure({
                    kind: "chat.message_reserve_failed",
                    label: "[project-chat/stream] failed to reserve assistant message",
                    cause: reserveError,
                    component: "assistant-chat",
                });
                run.finish();
                return void res
                    .status(500)
                    .json({ detail: "Failed to start assistant response" });
            }
        }
        const stream = attachAssistantTurnSse(res, run);
        const write = stream.write;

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
                usageSurface: "project_chat",
                onActivity: run?.touch,
                apiMessages,
                docStore,
                docIndex,
                userId,
                userEmail,
                db,
                write,
                extraTools: PROJECT_EXTRA_TOOLS,
                // Read-only collaborators keep the conversational surface
                // (read_document, find_in_document, list/fetch_documents, the
                // skill and research tools) and lose only the writers.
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
                projectId,
                conversationId: chatId,
                includeMemory: true,
                connectorApprovals: true,
                memoryProjectId: projectId,
                memorySharedAudience,
                nonce,
                emitDone: false,
            });
            throwIfTurnStopped(stream.signal, { fullText, events, citations });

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
                const saved = await insertAssistantMessage(db, {
                    chatId,
                    assistantMessageId,
                    events: persistedEvents,
                    citations,
                    authorUserId: userId,
                    inputMessageId,
                });
                if (!saved.ok) {
                    logAssistantMessageFailure({
                        kind: "chat.message_save_failed",
                        label: "[project-chat/stream] failed to save assistant response",
                        cause: saved.error,
                        component: "assistant-chat",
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
                    "[project-chat/stream] failed to generate chat title",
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
                await updateChatTitle(db, { chatId, title });
                chatTitle = title;
                if (shouldGenerateTitle && !stream.signal.aborted) {
                    write(
                        `data: ${JSON.stringify({ type: "chat_title", chatId, title })}\n\n`,
                    );
                }
            }

            // A completed, durable assistant turn is the debounce trigger for the
            // asynchronous memory curator. ask_inputs is a pause, so continuations
            // resolve the existing assistant row and only schedule once it closes.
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
                        projectId: allowDocumentMutation ? projectId : null,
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
                    projectId,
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
                    "[project-chat/stream] failed to generate chat title",
                    titleOutcome.failure.error,
                    isAbortError(err) ? null : err,
                );
            }
            if (isAbortError(err)) {
                log.info("project-chat/stream", "turn stopped", {
                    chatId,
                });
                // Same record as the assistant chat's stop path: the turn,
                // marked stopped, with the documents it changed before it did.
                void enqueueChatTurnAudit(
                    db,
                    {
                        userId,
                        orgId,
                        userEmail,
                        chatId,
                        projectId,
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
                        const saved = await insertAssistantMessage(db, {
                            chatId,
                            assistantMessageId,
                            events: partial.events,
                            citations: partial.citations,
                            authorUserId: userId,
                            inputMessageId,
                        });
                        if (!saved.ok) saveError = saved.error;
                    }
                    if (saveError) {
                        logAssistantMessageFailure({
                            kind: "chat.message_save_failed",
                            label: "[project-chat/stream] failed to save aborted stream",
                            cause: saveError,
                            component: "assistant-chat",
                        });
                    } else {
                        await subagentRuns.flush();
                    }
                }
                write(stopOutcomeFrame(run));
                write("data: [DONE]\n\n");
                return;
            }
            if (!isReported(err)) {
                reportError(err, { tags: { operation: "project_chat.turn", stage: "chat-stream" } });
            }
            console.error("[project-chat/stream] error:", err);
            const errorPayload = assistantStreamErrorPayload(err, requestId);
            const message = errorPayload.message;
            const errorEvents =
                err instanceof AssistantStreamError
                    ? stripTransientAssistantEvents(err.events)
                    : [{ type: "error" as const, message }];
            try {
                const citations =
                    err instanceof AssistantStreamError ? err.citations : [];
                const saved = askInputsResponse
                    ? null
                    : await insertAssistantMessage(db, {
                          chatId,
                          assistantMessageId,
                          events: errorEvents,
                          citations,
                          authorUserId: userId,
                          inputMessageId,
                      });
                const saveError = saved && !saved.ok ? saved.error : null;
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
                        label: "[project-chat/stream] failed to save error",
                        cause: saveError,
                        component: "assistant-chat",
                    });
                else await subagentRuns.flush();
            } catch (saveErr) {
                logAssistantMessageFailure({
                    kind: "chat.message_save_failed",
                    label: "[project-chat/stream] failed to save error",
                    cause: saveErr,
                    component: "assistant-chat",
                });
            }
            try {
                write(
                    `data: ${JSON.stringify({ type: "error", ...errorPayload })}\n\n`,
                );
                write("data: [DONE]\n\n");
            } catch {
                /* ignore */
            }
        } finally {
            stream.finish();
        }
    } finally {
        if (memoryTurn && !memoryTurnScheduled) {
            try {
                await releaseMemoryConversationTurn({
                    db,
                    surface: "chat",
                    conversationId: chatId,
                    turn: memoryTurn,
                });
            } catch {
                log.warn("memory", "project chat activity release failed", {
                    chatId,
                });
            }
        }
        await closeAssistantTurn(db, turnMessageId);
    }
}));

projectChatRouter.use(routerErrorHandler("[project-chat]"));
