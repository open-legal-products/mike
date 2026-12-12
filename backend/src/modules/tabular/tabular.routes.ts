import { BACKEND_REPORTING_OWNER } from "../../lib/reportedUpstreamCodes";
// HTTP layer of the tabular-review module. Handlers parse and validate the
// request, call the module's service files, and map their typed results onto
// status codes. No handler queries the database.
//
// Two endpoints keep more than that, because streaming is an HTTP concern a
// return value cannot express: POST /:reviewId/generate keeps its SSE loop and
// abort/heartbeat wiring, and POST /:reviewId/chat keeps its SSE loop.
// Everything either of them does before the first frame and after the last one
// is a service call. (The async generate stream's loop is the module's one
// documented layering exception and lives in tabular.generateStream.ts — see
// the note in that file's header.)

import { Router, type Response } from "express";
import { randomUUID } from "node:crypto";
import { requireAuth } from "../../middleware/auth";
import {
    attachStreamRunSse,
    getActiveStreamRun,
    startStreamRun,
    stopOutcomeFrame,
} from "../../lib/streamRuns";
import {
    attachAssistantTurnSse,
    getActiveAssistantTurn,
    getAssistantTurnRun,
    startAssistantTurnRun,
} from "../../lib/assistantTurnRuns";
import { openAssistantSse } from "../../lib/assistantSse";
import { asyncRoute, routerErrorHandler } from "../../middleware/asyncRoute";
import { createServerSupabase } from "../../lib/supabase";
import { recordAudit } from "../../lib/audit";
import { sendInternalError } from "../../lib/httpError";
import { clientOutOfDateBody } from "../../lib/legacyWorkflowsApi";
import { isReported, reportError, setOperation } from "../../lib/observability/sentry";
import { AppError } from "../../lib/appError";
import { sendServiceFailure } from "../../lib/serviceResult";
import {
    AssistantStreamError,
    assistantStreamErrorPayload,
    ASSISTANT_ERROR_MESSAGE,
    buildStoppedAssistantMessage,
    isAbortError,
    runLLMStream,
    stripTransientAssistantEvents,
    TABULAR_TOOLS,
    throwIfTurnStopped,
    type ChatMessage,
    parseOptionalModel,
    parseOptionalReasoning,
} from "../chat/chat.service";
import {
    finishGeneration,
    startGenerationHeartbeat,
    type TabularFailure,
} from "./tabular.shared";
import {
    claimTabularGeneration,
    loadTabularGenerateWork,
    preparedGenerateFailure,
    ensureReviewGenerateStopAccess,
    prepareTabularGenerate,
    prepareTabularRunView,
    runFrameFilterFor,
} from "./tabular.generate";
import {
    claimCellsForGeneration,
    streamTabularGenerateAsync,
    streamTabularGenerateSync,
    streamTabularRunView,
} from "./tabular.generateStream";
import { type ReviewRow } from "./tabular.rows";
import {
    createTabularReview,
    deleteTabularReview,
    getTabularReviewAccess,
    getTabularReviewDetail,
    getTabularReviewPeople,
    getTabularReviewHistoryStatuses,
    grantTabularReviewAccess,
    listProjectReviewCreators,
    listTabularReviewIds,
    listTabularReviews,
    revokeTabularReviewAccess,
    updateTabularReview,
    type DocumentGrouping,
} from "./tabular.reviews";
import {
    clearTabularReviewCells,
    regenerateTabularCell,
} from "./tabular.cells";
import {
    deleteTabularReviewChat,
    ensureReviewChatReadAccess,
    ensureReviewChatWriteAccess,
    listTabularReviewChatMessages,
    listTabularReviewChats,
    markSavedTabularChatTurnStopped,
    prepareTabularChat,
    saveTabularChatTurn,
    titleTabularChat,
    updateTabularReviewChat,
} from "./tabular.chats";
import { draftColumnPrompt } from "./tabular.prompt";
// The memory fence spans the chat stream itself: it opens before the first
// frame and has to be released (or handed to the curator) after the last one,
// so it is wired here alongside the stream it guards rather than inside a
// service that cannot see how the stream ended.
import {
    releaseMemoryConversationTurn,
    scheduleMemoryConsolidation,
} from "../../lib/memory/schedule";
import { parsePaginationQuery } from "../../lib/pagination";
import { normalizeSearchTerm } from "../../lib/search";
import {
    resolveWorkspaceFilter,
    sendWorkspaceFailure,
} from "../../lib/workspace";
import { parseTabularReviewSort } from "../../lib/sort";
import { parseTabularReviewScope } from "./tabular.overview";
import { log } from "../../lib/log";

export const tabularRouter = Router();
// The lease timings live in modules/tabular/tabular.shared.ts because the queue
// workers hold the same lease on the async path and must agree on them.

/**
 * Map a tabular service failure onto the response.
 *
 * Most failures speak the shared `ServiceFailure` vocabulary and go through
 * `sendServiceFailure`. `kind: "status"` carries the handful this module
 * answers with a status/body the shared table does not name — see the note in
 * tabular.shared.ts.
 */
function sendTabularFailure(res: Response, failure: TabularFailure): void {
    if (failure.kind === "status") {
        res.status(failure.status).json(failure.body);
        return;
    }
    sendServiceFailure(res, failure);
}

/**
 * A review may have one synchronous generation at a time, so its run is keyed
 * by review id — the same slot the generation lease guards in the database,
 * held here for the frames the lease knows nothing about.
 */
const reviewRunKey = (reviewId: string) => `review:${reviewId}`;

/** `?owner_user_id=` as a creator filter, or null when absent or empty. */
function ownerUserIdFilterOf(query: Record<string, unknown>): string | null {
    return typeof query.owner_user_id === "string" && query.owner_user_id
        ? query.owner_user_id
        : null;
}

/** `?project_id=` as a filter, or null when it is absent or empty. */
function projectIdFilterOf(query: Record<string, unknown>): string | null {
    return typeof query.project_id === "string" && query.project_id
        ? query.project_id
        : null;
}

// GET /tabular-review
tabularRouter.get("/", requireAuth, asyncRoute(async (req, res) => {
    const query = req.query as Record<string, unknown>;
    const db = createServerSupabase();
    const userId = res.locals.userId as string;
    const workspace = await resolveWorkspaceFilter(db, userId, query.workspace);
    if (!workspace.ok) return void sendWorkspaceFailure(res, workspace);
    const result = await listTabularReviews(db, {
        userId,
        userEmail: res.locals.userEmail as string | undefined,
        projectIdFilter: projectIdFilterOf(query),
        scope: parseTabularReviewScope(query.scope),
        pagination: parsePaginationQuery(query),
        searchTerm: normalizeSearchTerm(query.search),
        sort: parseTabularReviewSort(query),
        workspace: workspace.workspace,
        includeStatus: query.include === "status",
        ownerUserIdFilter: ownerUserIdFilterOf(query),
    });
    if (!result.ok) return void sendTabularFailure(res, result);
    res.json(result.data);
}));

// Only small status snapshots; the RPC rechecks review access for every id.
tabularRouter.get("/history-status", requireAuth, asyncRoute(async (req, res) => {
    const ids = typeof req.query.ids === "string" ? req.query.ids.split(",") : [];
    if (ids.length === 0 || ids.length > 100 || ids.some(id => !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))) {
        return void res.status(400).json({ detail: "Provide between 1 and 100 valid review ids" });
    }
    const result = await getTabularReviewHistoryStatuses(
        createServerSupabase(), res.locals.userId as string,
        res.locals.userEmail as string | undefined, [...new Set(ids)],
    );
    if (!result.ok) return void sendTabularFailure(res, result);
    res.json(result.data);
}));

// GET /tabular-review/ids (must come before /:reviewId routes)
// Lightweight id + owner list for every review matching the current
// filters — backs "select all matching" bulk actions so the client doesn't
// have to page through full review payloads just to collect checkboxes.
tabularRouter.get("/ids", requireAuth, asyncRoute(async (req, res) => {
    const query = req.query as Record<string, unknown>;
    const db = createServerSupabase();
    const userId = res.locals.userId as string;
    const workspace = await resolveWorkspaceFilter(db, userId, query.workspace);
    if (!workspace.ok) return void sendWorkspaceFailure(res, workspace);
    const result = await listTabularReviewIds(db, {
        userId,
        userEmail: res.locals.userEmail as string | undefined,
        projectIdFilter: projectIdFilterOf(query),
        scope: parseTabularReviewScope(query.scope),
        searchTerm: normalizeSearchTerm(query.search),
        workspace: workspace.workspace,
        ownerUserIdFilter: ownerUserIdFilterOf(query),
    });
    if (!result.ok) return void sendTabularFailure(res, result);
    res.json(result.data);
}));

// GET /tabular-review/creators?project_id= (must come before /:reviewId)
// The people behind a project's reviews, for its Creator filter.
tabularRouter.get("/creators", requireAuth, asyncRoute(async (req, res) => {
    const projectId = projectIdFilterOf(req.query as Record<string, unknown>);
    if (!projectId) return void res.status(400).json({ detail: "project_id is required" });
    const result = await listProjectReviewCreators(createServerSupabase(), {
        projectId,
        userId: res.locals.userId as string,
        userEmail: res.locals.userEmail as string | undefined,
    });
    if (!result.ok) return void sendTabularFailure(res, result);
    res.json(result.data);
}));

// POST /tabular-review
tabularRouter.post("/", requireAuth, asyncRoute(async (req, res) => {
    // A pre-rename client names the skill `workflow_id`; without this the
    // review would be created with no skill link.
    if (
        req.body?.workflow_id !== undefined &&
        req.body?.skill_id === undefined
    ) {
        return void res.status(400).json(clientOutOfDateBody());
    }
    const {
        title,
        document_ids,
        columns_config,
        skill_id,
        project_id,
        org_id,
        document_grouping,
        model,
    } = req.body as {
        title?: string;
        document_ids: string[];
        columns_config: { index: number; name: string; prompt: string }[];
        skill_id?: string;
        project_id?: string;
        org_id?: unknown;
        document_grouping?: DocumentGrouping;
        model?: string;
    };

    const result = await createTabularReview(createServerSupabase(), {
        userId: res.locals.userId as string,
        userEmail: res.locals.userEmail as string | undefined,
        title,
        document_ids,
        columns_config,
        skill_id,
        project_id,
        org_id,
        document_grouping,
        model,
    });
    if (!result.ok) return void sendTabularFailure(res, result);
    res.status(201).json(result.data);
}));

// POST /tabular-review/prompt (must come before /:reviewId routes)
tabularRouter.post("/prompt", requireAuth, asyncRoute(async (req, res) => {
    const result = await draftColumnPrompt(createServerSupabase(), {
        userId: res.locals.userId as string,
        title: typeof req.body.title === "string" ? req.body.title.trim() : "",
        format: typeof req.body.format === "string" ? req.body.format : "text",
        documentName:
            typeof req.body.documentName === "string"
                ? req.body.documentName.trim()
                : "",
        tags: Array.isArray(req.body.tags)
            ? req.body.tags.filter((t: unknown) => typeof t === "string")
            : [],
        workspace: req.body.workspace,
    });
    if (!result.ok) return void sendTabularFailure(res, result);
    res.json(result.data);
}));

// GET /tabular-review/:reviewId
tabularRouter.get("/:reviewId", requireAuth, asyncRoute(async (req, res) => {
    const { reviewId } = req.params;
    const result = await getTabularReviewDetail(createServerSupabase(), {
        reviewId,
        cellRevision: typeof req.query.cell_revision === "string" ? req.query.cell_revision : undefined,
        userId: res.locals.userId as string,
        userEmail: res.locals.userEmail as string | undefined,
    });
    if (!result.ok) return void sendTabularFailure(res, result);
    // A generation this process is running, so a client that has just loaded
    // (a refresh, a second tab) knows to attach to it — and that it may stop
    // it. `review.is_running` is the lease, which an async or another
    // replica's run also holds; this is the stronger, stoppable statement.
    const run = getActiveStreamRun(reviewRunKey(reviewId));
    res.json({
        ...result.data,
        active_generation:
            run && !run.finished ? { id: run.id, seq: run.seq } : null,
    });
}));

// GET /tabular-review/:reviewId/people
// Owner email + display_name plus member display_names — the analog of
// /projects/:id/people. Used by the standalone TR detail page's People
// modal so the roster can show display_names alongside emails.
tabularRouter.get("/:reviewId/people", requireAuth, asyncRoute(async (req, res) => {
    const result = await getTabularReviewPeople(createServerSupabase(), {
        reviewId: req.params.reviewId,
        userId: res.locals.userId as string,
        userEmail: res.locals.userEmail as string | undefined,
    });
    if (!result.ok) return void sendTabularFailure(res, result);
    res.json(result.data);
}));

// GET /tabular-review/:reviewId/access — role-aware direct grants, admin-only.
tabularRouter.get("/:reviewId/access", requireAuth, asyncRoute(async (req, res) => {
    const result = await getTabularReviewAccess(createServerSupabase(), {
        reviewId: req.params.reviewId,
        userId: res.locals.userId as string,
        userEmail: res.locals.userEmail as string | undefined,
    });
    if (!result.ok) return void sendTabularFailure(res, result);
    res.json(result.data);
}));

// POST /tabular-review/:reviewId/access — grant or re-role one recipient.
tabularRouter.post("/:reviewId/access", requireAuth, asyncRoute(async (req, res) => {
    const result = await grantTabularReviewAccess(createServerSupabase(), {
        reviewId: req.params.reviewId,
        userId: res.locals.userId as string,
        userEmail: res.locals.userEmail as string | undefined,
        email: req.body?.email,
        role: req.body?.role,
    });
    if (!result.ok) return void sendTabularFailure(res, result);
    res.status(201).json(result.data);
}));

// DELETE /tabular-review/:reviewId/access/:email — revoke one recipient.
tabularRouter.delete(
    "/:reviewId/access/:email",
    requireAuth,
    asyncRoute(async (req, res) => {
        const result = await revokeTabularReviewAccess(createServerSupabase(), {
            reviewId: req.params.reviewId,
            userId: res.locals.userId as string,
            userEmail: res.locals.userEmail as string | undefined,
            email: decodeURIComponent(req.params.email),
        });
        if (!result.ok) return void sendTabularFailure(res, result);
        res.status(204).send();
    }),
);

// PATCH /tabular-review/:reviewId
tabularRouter.patch("/:reviewId", requireAuth, asyncRoute(async (req, res) => {
    const result = await updateTabularReview(createServerSupabase(), {
        reviewId: req.params.reviewId,
        userId: res.locals.userId as string,
        userEmail: res.locals.userEmail as string | undefined,
        body: (req.body ?? {}) as Record<string, unknown>,
    });
    if (!result.ok) return void sendTabularFailure(res, result);
    res.json(result.data);
}));

// DELETE /tabular-review/:reviewId
tabularRouter.delete("/:reviewId", requireAuth, asyncRoute(async (req, res) => {
    const result = await deleteTabularReview(createServerSupabase(), {
        reviewId: req.params.reviewId,
        userId: res.locals.userId as string,
        userEmail: res.locals.userEmail as string | undefined,
    });
    if (!result.ok) return void sendTabularFailure(res, result);
    res.status(204).send();
}));

// POST /tabular-review/:reviewId/clear-cells
// Reset cells to an empty/pending state for the given row_ids. Does not
// delete the rows — it blanks `content` and sets `status` back to "pending".
tabularRouter.post("/:reviewId/clear-cells", requireAuth, asyncRoute(async (req, res) => {
    const { row_ids } = req.body as { row_ids?: string[] };
    if (!Array.isArray(row_ids) || row_ids.length === 0)
        return void res.status(400).json({ detail: "row_ids is required" });

    const result = await clearTabularReviewCells(createServerSupabase(), {
        reviewId: req.params.reviewId,
        userId: res.locals.userId as string,
        userEmail: res.locals.userEmail as string | undefined,
        rowIds: row_ids,
        log: console,
    });
    if (!result.ok) return void sendTabularFailure(res, result);
    res.status(204).send();
}));

// POST /tabular-review/:reviewId/regenerate-cell
tabularRouter.post(
    "/:reviewId/regenerate-cell",
    requireAuth,
    asyncRoute(async (req, res) => {
        setOperation("tabular.cell");
        const { row_id, column_index } = req.body as {
            row_id?: string;
            column_index: number;
        };
        if (!row_id || column_index == null)
            return void res
                .status(400)
                .json({ detail: "row_id and column_index are required" });

        const result = await regenerateTabularCell(createServerSupabase(), {
            reviewId: req.params.reviewId,
            userId: res.locals.userId as string,
            userEmail: res.locals.userEmail as string | undefined,
            rowId: row_id,
            columnIndex: column_index,
            log: console,
        });
        if (!result.ok) return void sendTabularFailure(res, result);
        res.status(result.data.status).json(result.data.body);
    }),
);

// POST /tabular-review/:reviewId/generate
tabularRouter.post("/:reviewId/generate", requireAuth, asyncRoute(async (req, res) => {
    setOperation("tabular.run");
    const userId = res.locals.userId as string;
    const userEmail = res.locals.userEmail as string | undefined;
    const { reviewId } = req.params;
    const db = createServerSupabase();
    // Phase 1 (the pre-lease guards) is still tied to the request: nothing has
    // been claimed yet, so a caller that walks away costs nothing to drop.
    // Once the lease is claimed the SYNCHRONOUS path hands ownership to a
    // server-owned run and this controller stops being consulted; the async
    // path keeps it, because there the request is only a view over the queue.
    const requestAbort = new AbortController();
    const generationId = randomUUID();
    const asyncPath = process.env.ASYNC_TABULAR_EXTRACTION === "true";
    let leaseHeartbeat: ReturnType<typeof setInterval> | null = null;
    req.on("aborted", () => requestAbort.abort());

    // Pre-lease guards only (review, access, columns, model policy). Row and
    // cell state is deliberately NOT read here — see the note at the lease
    // claim.
    const prepared = await prepareTabularGenerate(db, {
        reviewId,
        userId,
        userEmail,
    });
    if (!prepared.ok)
        return void sendTabularFailure(res, preparedGenerateFailure(prepared));
    const { columns, tabular_model, api_keys } = prepared.data;

    const expectedUpdatedAt = req.body?.expected_updated_at;
    if (
        typeof expectedUpdatedAt !== "string" ||
        !Number.isFinite(Date.parse(expectedUpdatedAt))
    ) {
        return void res.status(400).json({
            detail: "expected_updated_at must be a valid timestamp",
        });
    }
    if (requestAbort.signal.aborted || res.destroyed) return;

    const claim = await claimTabularGeneration(db, {
        reviewId,
        expectedUpdatedAt,
        generationId,
    });
    if (!claim.ok) return void sendTabularFailure(res, claim);

    // The synchronous generation is a SERVER-OWNED RUN from here on: the
    // frames go into the run's buffer, every attached response is fed from
    // it, and the caller's socket closing is a detach rather than an abort.
    // Only POST /generate/stop cancels. (The async path never registers one —
    // its durability comes from the queue, and its request is only a view.)
    const run = asyncPath
        ? null
        : startStreamRun({
              id: generationId,
              key: reviewRunKey(reviewId),
              userId,
              forcedStopFrames: [
                  `data: ${JSON.stringify({ type: "cancelled" })}\n\n`,
                  "data: [DONE]\n\n",
              ],
          });
    if (!asyncPath && !run) {
        // The lease was free but the previous run for this review has not let
        // go of its frame buffer yet (it releases the lease just before it
        // finishes). Hand the lease straight back and answer like any other
        // concurrent run.
        await finishGeneration(
            db,
            reviewId,
            generationId,
            console,
            "[tabular/generate]",
        );
        return void res.status(409).json({
            code: "review_running",
            detail: "This tabular review is already running elsewhere.",
        });
    }
    // What stops the work, and what tells us it has been stopped. On the sync
    // path that is the run (Stop endpoint); on the async path the request.
    const generationSignal = run ? run.signal : requestAbort.signal;
    const abortGeneration = () => (run ? run.stop() : requestAbort.abort());

    // Everything used to decide which cells need work is loaded only after
    // the atomic lease claim. Otherwise, a request can snapshot pending cells
    // while another run is finishing, acquire the newly released lease, and
    // regenerate results that were completed after its stale snapshot.
    let rows: ReviewRow[] = [];
    let cellMap = new Map<string, Record<string, unknown>>();

    // The async path hands the lease to the queue workers (they renew it, and
    // the last one out releases it) because the work outlives this request.
    // While that is true this handler must neither release the lease nor end
    // the response in its `finally`.
    let leaseHandedOff = false;
    let streamFinished = false;
    if (!run) {
        res.on("close", () => {
            if (!streamFinished) requestAbort.abort();
        });
    }
    const write = (line: string) => {
        if (run) return run.write(line);
        if (res.destroyed || res.writableEnded) return false;
        return res.write(line);
    };

    try {
        // Losing the lease means a successor now owns these cells, so the
        // only safe response is to stop writing: abort, and let `finally`
        // close the stream.
        leaseHeartbeat = startGenerationHeartbeat({
            db,
            reviewId,
            generationId,
            skip: () => generationSignal.aborted,
            onLost: abortGeneration,
        });

        const work = await loadTabularGenerateWork(db, {
            reviewId,
            userId,
            userEmail,
        });
        if (!work.ok) {
            sendInternalError(res, work.error);
            return;
        }
        rows = work.data.rows;
        cellMap = work.data.cellMap;

        // A closed socket is only a reason to stop when nothing owns the work
        // for us: with a run registered the generation carries on regardless.
        if (generationSignal.aborted || (!run && res.destroyed)) return;

        // Async path: hand extraction to the durable BullMQ queue and turn this
        // request into a reconnectable view that tails progress. The work
        // survives a disconnect and retries on failure. Falls through to the
        // historical inline path when the flag is off (no Redis required).
        if (asyncPath) {
            // The workers renew the lease from here on, so stop our heartbeat
            // before handing over — two renewers would just race each other.
            if (leaseHeartbeat) {
                clearInterval(leaseHeartbeat);
                leaseHeartbeat = null;
            }
            leaseHandedOff = await streamTabularGenerateAsync({
                res,
                db,
                reviewId,
                userId,
                generationId,
                columns,
                rows,
                cellMap,
                log: console,
            });
            void recordAudit(db, {
                userId,
                userEmail,
                action: "tabular.generated",
                surface: "tabular",
                reviewId,
            });
            return;
        }

        // Past the async branch there is always a run — it is only null when
        // `asyncPath` is, and that returned above. Stated rather than
        // asserted so the rest of this handler is narrowed honestly.
        if (!run) return;

        // Synchronous path: claim the cells this run intends to fill by
        // stamping them with the generation id — the same call the async path
        // makes before enqueuing. Every write extractRowColumns then performs
        // is guarded on that stamp, so a run that loses the lease mid-flight
        // (a wedged process, a renew that failed) can no longer blank or
        // overwrite the cells its successor has already filled. Doing it here,
        // right after the atomic lease claim, is the only window in which no
        // other generation can be running.
        try {
            await claimCellsForGeneration({
                db,
                reviewId,
                generationId,
                columns,
                rows,
                cellMap,
            });
        } catch (claimErr) {
            sendInternalError(res, claimErr);
            return;
        }

        // Only now does the response become a stream: everything above can
        // still answer with a status code, and attaching earlier would make
        // an internal error unreportable.
        attachStreamRunSse(res, run);

        const completed = await streamTabularGenerateSync({
            onActivity: run.touch,
            write,
            db,
            reviewId,
            columns,
            rows,
            cellMap,
            model: tabular_model,
            apiKeys: api_keys,
            usage: {
                userId,
                orgId: (prepared.data.review.org_id as string | null) ?? null,
                surface: "tabular_extract",
            },
            generationId,
            abortSignal: generationSignal,
        });

        if (completed) {
            void recordAudit(db, {
                userId,
                userEmail,
                action: "tabular.generated",
                surface: "tabular",
                reviewId,
                model: tabular_model,
            });
            write("data: [DONE]\n\n");
        } else {
            // Stopped. The cells are already back to "pending"; tell every
            // attached reader how the run ended, the way a chat turn does,
            // so a second tab does not sit on a spinner.
            write(stopOutcomeFrame(run));
            write("data: [DONE]\n\n");
        }
    } catch (err) {
        if (!generationSignal.aborted) {
            if (!isReported(err)) reportError(err, { tags: { operation: "tabular.generate", stage: "generation-stream" } });
            console.error("[tabular/generate] stream error", err);
            if (res.headersSent) {
                try {
                    write(
                        `data: ${JSON.stringify({ type: "error", message: ASSISTANT_ERROR_MESSAGE, reporting_owner: BACKEND_REPORTING_OWNER })}\n\ndata: [DONE]\n\n`,
                    );
                } catch {
                    /* ignore */
                }
            } else if (!res.destroyed && !res.writableEnded) {
                res.status(500).json({
                    detail: "Failed to prepare tabular review generation",
                    reporting_owner: BACKEND_REPORTING_OWNER,
                });
            }
        }
    } finally {
        streamFinished = true;
        if (leaseHeartbeat) clearInterval(leaseHeartbeat);
        // On the async path the lease now belongs to the workers and the SSE
        // view is still tailing them, so neither is ours to close.
        if (!leaseHandedOff) {
            await finishGeneration(
                db,
                reviewId,
                generationId,
                console,
                "[tabular/generate]",
            );
            // Ending the run ends every response attached to it — this one,
            // a reload, a second tab — and starts its retention window, so a
            // client reconnecting a moment later still gets the last frames.
            run?.finish();
            if (!res.writableEnded) res.end();
        }
    }
}));

// POST /tabular-review/:reviewId/generate/stop
// The one way to cut a synchronous generation short. Closing the SSE socket
// no longer does it, so the client's Stop control calls this. Stopping is a
// write on the review, so it needs exactly what starting the run needed —
// a viewer is refused here as they are at POST /generate.
//
// A deployment running the async path (ASYNC_TABULAR_EXTRACTION) registers no
// run: its work belongs to the queue, so there is nothing in this process to
// stop and the answer is 404 generation_not_found. The same answer covers a
// run owned by another replica.
tabularRouter.post(
    "/:reviewId/generate/stop",
    requireAuth,
    asyncRoute(async (req, res) => {
        setOperation("tabular.run");
        const { reviewId } = req.params;
        // Edit standing only — not a usable model or keys for the caller, who
        // may not be the collaborator who started the run.
        const gate = await ensureReviewGenerateStopAccess(
            createServerSupabase(),
            {
                reviewId,
                userId: res.locals.userId as string,
                userEmail: res.locals.userEmail as string | undefined,
            },
        );
        if (!gate.ok)
            return void sendTabularFailure(res, preparedGenerateFailure(gate));

        const run = getActiveStreamRun(reviewRunKey(reviewId));
        if (!run) {
            return void res.status(404).json({
                code: "generation_not_found",
                detail: "No generation is running for this review.",
            });
        }
        if (run.finished)
            return void res.json({ stopped: false, finished: true });
        run.stop();
        res.json({ stopped: true, finished: false });
    }),
);

// GET /tabular-review/:reviewId/generate/stream — reconnect to an in-flight (or
// just-finished) generate run without re-triggering work. A client whose POST
// /generate stream dropped can resume here and catch up on the remaining cells.
// Pure observer: it never enqueues and takes NO generation lease, so watching a
// run can never block it or make a legitimate POST 409. (Registered before the
// /:reviewId/chats group; no path collision since the segments differ.)
tabularRouter.get(
    "/:reviewId/generate/stream",
    requireAuth,
    asyncRoute(async (req, res) => {
        setOperation("tabular.run");
        const { reviewId } = req.params;
        const db = createServerSupabase();
        const view = await prepareTabularRunView(db, {
            reviewId,
            userId: res.locals.userId as string,
            userEmail: res.locals.userEmail as string | undefined,
        });
        if (!view.ok) return void sendTabularFailure(res, view);

        // An in-process run is the better answer: it has every frame this
        // generation has emitted, so a client that dropped replays from the
        // sequence number it last saw and then tails the live ones. Replaying
        // `cell_update` frames is idempotent, so `from` defaults to the start.
        const run = getActiveStreamRun(reviewRunKey(reviewId));
        if (run) {
            const rawFrom = Number.parseInt(String(req.query.from ?? "1"), 10);
            const from = Number.isFinite(rawFrom) && rawFrom > 0 ? rawFrom : 1;
            // The run's frames are its starter's; this viewer gets only the
            // rows they can read, as the review read gives them.
            return void attachStreamRunSse(
                res,
                run,
                from,
                runFrameFilterFor(view.data.rows),
            );
        }

        // No run here: the async path (the work is the queue's), another
        // replica, or a lease with nothing attached. Tail the DB instead.
        await streamTabularRunView({
            res,
            db,
            reviewId,
            columns: view.data.columns,
            rows: view.data.rows,
            cellMap: view.data.cellMap,
            log: console,
        });
    }),
);

// GET /tabular-review/:reviewId/chats — list chats (metadata only, no messages)
tabularRouter.get("/:reviewId/chats", requireAuth, asyncRoute(async (req, res) => {
    const result = await listTabularReviewChats(createServerSupabase(), {
        reviewId: req.params.reviewId,
        userId: res.locals.userId as string,
        userEmail: res.locals.userEmail as string | undefined,
    });
    if (!result.ok) return void sendTabularFailure(res, result);
    // Each row carries the turn this process is still generating into it, if
    // any, so a panel that has just loaded (a refresh, a second tab, a chat
    // opened from the list while its answer runs elsewhere) attaches instead
    // of showing a finished-looking transcript with the answer missing. The
    // messages endpoint keeps its bare array shape: it is the transcript, and
    // the transcript does not have the running turn in it yet.
    res.json(
        result.data.map((chat) => ({
            ...chat,
            active_turn: getActiveAssistantTurn(chat.id, "tabular"),
        })),
    );
}));

// GET /tabular-review/:reviewId/chats/:chatId/turn/:turnId/stream?from=<seq>
// Attach to a turn that is (or was, within the retention window) generating
// into this review chat. Frames with a sequence number >= `from` are
// replayed, then the live ones follow until the turn ends. Seeing the review
// is enough to watch, exactly as it is enough to read the transcript.
tabularRouter.get(
    "/:reviewId/chats/:chatId/turn/:turnId/stream",
    requireAuth,
    asyncRoute(async (req, res) => {
        setOperation("tabular.chat");
        const { reviewId, chatId, turnId } = req.params;
        const gate = await ensureReviewChatReadAccess(
            createServerSupabase(),
            reviewId,
            chatId,
            res.locals.userId as string,
            res.locals.userEmail as string | undefined,
        );
        if (!gate.ok) return void sendTabularFailure(res, gate);

        const run = getAssistantTurnRun(turnId, "tabular");
        if (!run || run.chatId !== chatId) {
            return void res.status(404).json({
                code: "turn_not_found",
                detail: "This response is no longer being generated.",
            });
        }
        const rawFrom = Number.parseInt(String(req.query.from ?? "1"), 10);
        const from = Number.isFinite(rawFrom) && rawFrom > 0 ? rawFrom : 1;
        attachAssistantTurnSse(res, run, from);
    }),
);

// POST /tabular-review/:reviewId/chats/:chatId/turn/:turnId/stop
// The one way to cut a review-chat answer short. Closing the SSE socket no
// longer does it, so the panel's Stop control calls this. Stopping needs the
// same standing as sending into the thread: review chats are creator-write,
// so this is the gate PATCH and DELETE use.
tabularRouter.post(
    "/:reviewId/chats/:chatId/turn/:turnId/stop",
    requireAuth,
    asyncRoute(async (req, res) => {
        setOperation("tabular.chat");
        const { reviewId, chatId, turnId } = req.params;
        const gate = await ensureReviewChatWriteAccess(
            createServerSupabase(),
            reviewId,
            chatId,
            res.locals.userId as string,
            res.locals.userEmail as string | undefined,
        );
        if (!gate.ok) return void sendTabularFailure(res, gate);

        const run = getAssistantTurnRun(turnId, "tabular");
        if (!run || run.chatId !== chatId) {
            return void res.status(404).json({
                code: "turn_not_found",
                detail: "This response is no longer being generated.",
            });
        }
        if (run.finished) return void res.json({ stopped: false, finished: true });
        run.stop();
        res.json({ stopped: true, finished: false });
    }),
);

// DELETE /tabular-review/:reviewId/chats/:chatId — delete a single chat
tabularRouter.delete(
    "/:reviewId/chats/:chatId",
    requireAuth,
    asyncRoute(async (req, res) => {
        const result = await deleteTabularReviewChat(createServerSupabase(), {
            reviewId: req.params.reviewId,
            chatId: req.params.chatId,
            userId: res.locals.userId as string,
            userEmail: res.locals.userEmail as string | undefined,
        });
        if (!result.ok) return void sendTabularFailure(res, result);
        res.status(204).send();
    }),
);

// PATCH /tabular-review/:reviewId/chats/:chatId — update chat settings
tabularRouter.patch(
    "/:reviewId/chats/:chatId",
    requireAuth,
    asyncRoute(async (req, res) => {
        const result = await updateTabularReviewChat(createServerSupabase(), {
            reviewId: req.params.reviewId,
            chatId: req.params.chatId,
            userId: res.locals.userId as string,
            userEmail: res.locals.userEmail as string | undefined,
            body:
                req.body &&
                typeof req.body === "object" &&
                !Array.isArray(req.body)
                    ? (req.body as Record<string, unknown>)
                    : {},
        });
        if (!result.ok) return void sendTabularFailure(res, result);
        res.json(result.data);
    }),
);

// GET /tabular-review/:reviewId/chats/:chatId/messages — messages for a single chat
tabularRouter.get(
    "/:reviewId/chats/:chatId/messages",
    requireAuth,
    asyncRoute(async (req, res) => {
        const result = await listTabularReviewChatMessages(
            createServerSupabase(),
            {
                reviewId: req.params.reviewId,
                chatId: req.params.chatId,
                userId: res.locals.userId as string,
                userEmail: res.locals.userEmail as string | undefined,
            },
        );
        if (!result.ok) return void sendTabularFailure(res, result);
        res.json(result.data);
    }),
);

// ---------------------------------------------------------------------------
// POST /tabular-review/:reviewId/chat — agentic streaming
// ---------------------------------------------------------------------------

// POST /tabular-review/:reviewId/chat
tabularRouter.post("/:reviewId/chat", requireAuth, asyncRoute(async (req, res) => {
    setOperation("tabular.chat");
    const userId = res.locals.userId as string;
    const userEmail = res.locals.userEmail as string | undefined;
    const { reviewId } = req.params;
    const {
        messages,
        chat_id: existingChatId,
        review_title: clientReviewTitle,
        project_name: clientProjectName,
        model: rawModel,
        reasoning: rawReasoning,
    } = req.body as {
        messages: ChatMessage[];
        chat_id?: string;
        review_title?: string;
        project_name?: string;
        model?: unknown;
        reasoning?: unknown;
    };

    const parsedModel = parseOptionalModel(rawModel);
    if (!parsedModel.ok) {
        return void res.status(400).json({ detail: parsedModel.detail });
    }
    const parsedReasoning = parseOptionalReasoning(rawReasoning);
    if (!parsedReasoning.ok) {
        return void res.status(400).json({ detail: parsedReasoning.detail });
    }

    const lastUser = [...(messages ?? [])]
        .reverse()
        .find((m) => m.role === "user");
    if (!lastUser?.content?.trim()) {
        return void res
            .status(400)
            .json({ detail: "messages must include a user message" });
    }

    const db = createServerSupabase();
    // Everything before the first SSE byte: the review and its grid, the chat
    // record, the model policy, the persisted user turn, the prompt.
    const preparation = await prepareTabularChat(db, {
        reviewId,
        userId,
        userEmail,
        messages,
        lastUserContent: lastUser.content,
        chatId: existingChatId,
        requestedModel: parsedModel.value,
        requestedReasoning: parsedReasoning.value,
        requestedTimeZone: req.body?.time_zone,
    });
    if (!preparation.ok) return void sendTabularFailure(res, preparation);
    const {
        apiMessages,
        apiKeys: api_keys,
        chatId,
        chatTitle,
        inputMessageId,
        isFirstExchange,
        memorySharedAudience,
        memoryTurn,
        model: selectedChatModel,
        nonce,
        orgId,
        readableMemoryProjectId,
        reasoningLevel: selectedReasoningLevel,
        reviewTitle,
        tabularStore,
        titleModel,
        writableMemoryProjectId,
    } = preparation.data;
    // The fence `prepareTabularChat` opened is released here unless this turn
    // hands it to the curator (`scheduleMemoryConsolidation`).
    let memoryTurnScheduled = false;
    const assistantMessageId = randomUUID();
    const releaseMemoryFence = async () => {
        if (!memoryTurn) return;
        try {
            await releaseMemoryConversationTurn({
                db,
                surface: "tabular",
                conversationId: chatId as string,
                turn: memoryTurn,
            });
        } catch (error) {
            // The lease lapses on its own; the turn is answered either way.
            // Reported as a warning, with the database's error as the cause.
            reportError(
                new AppError(
                    "memory.consolidation_failed",
                    "Memory activity lease could not be released",
                    { cause: error },
                ),
                { level: "warning" },
            );
            log.warn("memory", "tabular activity release failed", {
                chatId,
            });
        }
    };

    // The answer is a server-owned run from here on: it survives the caller's
    // socket (a refresh, a closed panel, a second tab taking over) and only
    // POST .../turn/:turnId/stop aborts it. A chat may have one at a time.
    const run = chatId
        ? startAssistantTurnRun({
              id: assistantMessageId,
              chatId,
              userId,
              assistantMessageId,
              surface: "tabular",
          })
        : null;
    if (chatId && !run) {
        // Refused before the first SSE byte, so the caller gets a status code
        // rather than an error frame — but the user turn is already stored,
        // so the fence this request opened has to be handed back here.
        await releaseMemoryFence();
        return void res.status(409).json({
            code: "turn_in_progress",
            detail: "A response is already being generated for this chat.",
        });
    }

    // `prepareTabularChat` is allowed to return no chat id (chat creation was
    // skipped); there is then no thread to key a run on and nothing that
    // could ever attach to it, so THAT request alone keeps the old
    // single-socket contract: closing the socket aborts it.
    const stream = run
        ? attachAssistantTurnSse(res, run)
        : openAssistantSse(res);
    const write = stream.write;

    if (chatId && run) {
        write(
            `data: ${JSON.stringify({
                type: "chat_id",
                chatId,
                turnId: run.id,
            })}\n\n`,
        );
    }

    // Whether the finished answer was stored, once it was. A stop that is seen
    // only after the save marks that row as stopped instead of inserting the
    // turn a second time.
    let assistantSaved = false;
    try {
        const { fullText, events, citations } = await runLLMStream({
            usageSurface: "tabular_chat",
            onActivity: run?.touch,
            apiMessages,
            docStore: new Map(),
            docIndex: {},
            userId,
            db,
            write,
            extraTools: TABULAR_TOOLS,
            nonce,
            includeResearchTools: false,
            tabularStore,
            citationSources: "tabular_cells",
            model: selectedChatModel,
            reasoning: selectedReasoningLevel,
            apiKeys: api_keys,
            orgId,
            signal: stream.signal,
            conversationId: chatId,
            includeMemory: true,
            memoryProjectId: readableMemoryProjectId,
            memorySharedAudience,
            emitDone: false,
        });
        // A stream that returns after the turn was stopped must not be saved
        // as a completed answer: the abort handler below stores the stop.
        throwIfTurnStopped(stream.signal, { fullText, events, citations });

        const persistedEvents = stripTransientAssistantEvents(events);
        const annotations = citations;

        if (chatId) {
            const saved = await saveTabularChatTurn(db, {
                chatId,
                messageId: assistantMessageId,
                authorUserId: userId,
                memoryInputMessageId: inputMessageId,
                content: persistedEvents,
                annotations,
                touch: "when-saved",
            });
            if (saved.error)
                console.error(
                    "[tabular/chat] failed to save assistant response",
                    saved.error,
                );
            assistantSaved = saved.saved;
        }

        // The answer is saved, but the turn may have been stopped while it
        // was being saved. A stop seen here still ends it as stopped: no
        // title, no memory consolidation, and the stored answer gets the stop
        // label.
        throwIfTurnStopped(stream.signal, { fullText, events, citations });

        // Generate title on first exchange
        if (chatId && isFirstExchange && !chatTitle && lastUser.content) {
            const title = await titleTabularChat(db, {
                chatId,
                titleModel,
                userContent: lastUser.content,
                reviewTitle: clientReviewTitle ?? reviewTitle ?? null,
                projectName: clientProjectName ?? null,
                apiKeys: api_keys,
                usage: { userId, orgId: orgId ?? null },
            });
            if (title) {
                write(
                    `data: ${JSON.stringify({ type: "chat_title", chatId, title })}\n\n`,
                );
            }
            // Titling is a model call of its own; a stop during it ends the
            // turn as stopped too, before it is curated.
            throwIfTurnStopped(stream.signal, { fullText, events, citations });
        }

        // Only a durably saved, successful turn is worth consolidating: an
        // `ask_inputs` continuation is not finished, and an `error` frame is
        // not a turn at all.
        if (
            chatId &&
            assistantSaved &&
            !persistedEvents.some(
                (event) =>
                    event.type === "ask_inputs" || event.type === "error",
            )
        ) {
            const scheduled = await scheduleMemoryConsolidation({
                db,
                surface: "tabular",
                conversationId: chatId,
                actorUserId: userId,
                projectId: writableMemoryProjectId,
                turnId: assistantMessageId,
                turn: memoryTurn,
            });
            memoryTurnScheduled = scheduled != null;
        }
        write("data: [DONE]\n\n");
    } catch (err) {
        if (isAbortError(err)) {
            log.info("tabular/chat", "turn stopped", { chatId });
            if (chatId && err instanceof AssistantStreamError) {
                const partial = buildStoppedAssistantMessage({
                    stopReason: run?.stopReason,
                    events: err.events,
                    citations: err.citations,
                });
                // Once the finished answer is stored, only mark that row as
                // stopped; inserting it again would fail on its id.
                const { error: saveError } = assistantSaved
                    ? await markSavedTabularChatTurnStopped(db, {
                          chatId,
                          messageId: assistantMessageId,
                          content: partial.events,
                          annotations: partial.citations,
                      })
                    : await saveTabularChatTurn(db, {
                          chatId,
                          messageId: assistantMessageId,
                          authorUserId: userId,
                          memoryInputMessageId: inputMessageId,
                          content: partial.events,
                          annotations: partial.citations,
                          touch: "always",
                      });
                if (saveError)
                    console.error(
                        "[tabular/chat] failed to save aborted stream",
                        saveError,
                    );
            }
            // Readers still attached (Stop came from another tab, or this one
            // is only watching) learn the outcome the same way a reload
            // would: persistence uses the same stop reason.
            write(stopOutcomeFrame(run));
            write("data: [DONE]\n\n");
            return;
        }
        if (!isReported(err)) reportError(err, { tags: { operation: "tabular.chat", stage: "chat-stream" } });
        console.error("[tabular/chat] error", err);
        const errorPayload = assistantStreamErrorPayload(err);
        const message = errorPayload.message;
        const errorEvents =
            err instanceof AssistantStreamError
                ? stripTransientAssistantEvents(err.events)
                : [{ type: "error" as const, message }];
        if (chatId) {
            try {
                const { error: saveError } = await saveTabularChatTurn(db, {
                    chatId,
                    messageId: assistantMessageId,
                    authorUserId: userId,
                    memoryInputMessageId: inputMessageId,
                    content: errorEvents,
                    annotations:
                        err instanceof AssistantStreamError ? err.citations : [],
                    touch: "never",
                });
                if (saveError)
                    console.error(
                        "[tabular/chat] failed to save error",
                        saveError,
                    );
            } catch (saveErr) {
                console.error("[tabular/chat] failed to save error", saveErr);
            }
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
        // Ends every response attached to the run — this one, a reload, a
        // second tab — and starts its retention window, so a client
        // reconnecting a moment later still gets the last frames.
        stream.finish();
        // Whatever ended the stream, the fence must not outlive it: released
        // here unless this turn already handed it to the curator, which owns
        // it from that point on.
        if (!memoryTurnScheduled) await releaseMemoryFence();
    }
}));

tabularRouter.use(routerErrorHandler("[tabular]"));
