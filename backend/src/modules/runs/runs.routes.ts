// HTTP layer for runs: the person's runs in a workspace, and the schedules
// that start them. `?workspace=` names the workspace ("personal" or a team
// organization the caller belongs to); without it, Personal.
import { Router, type Request, type Response } from "express";
import { requireAuth } from "../../middleware/auth";
import { asyncRoute, routerErrorHandler } from "../../middleware/asyncRoute";
import { createServerSupabase } from "../../lib/supabase";
import { sendServiceFailure } from "../../lib/serviceResult";
import { PERSONAL_WORKSPACE, resolveWorkspaceFilter, sendWorkspaceFailure } from "../../lib/workspace";
import {
    cancelAgentRun,
    countWaitingRuns,
    createSchedule,
    deleteSchedule,
    listAgentRuns,
    listSchedules,
    runScheduleNow,
    updateSchedule,
    viewAgentRun,
    type RunOwner,
} from "./runs.service";

export const runsRouter = Router();
runsRouter.use(requireAuth);

async function runOwner(req: Request, res: Response): Promise<(RunOwner & { userEmail: string | undefined }) | null> {
    const userId = res.locals.userId as string;
    const resolved = await resolveWorkspaceFilter(createServerSupabase(), userId, req.query.workspace);
    if (!resolved.ok) {
        sendWorkspaceFailure(res, resolved);
        return null;
    }
    return {
        userId,
        userEmail: res.locals.userEmail as string | undefined,
        orgId: resolved.workspace && resolved.workspace !== PERSONAL_WORKSPACE ? resolved.workspace : null,
    };
}

// A timestamp as Postgres writes it (to the microsecond, with an offset) and
// a UUID: the next page's cursor, passed back exactly as it was sent.
const CURSOR_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/;
const CURSOR_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// GET /runs?before_created_at=&before_id=&limit=
// A page of runs; the first also carries every run that waits for the person.
runsRouter.get("/", asyncRoute(async (req, res) => {
    const beforeCreatedAt = typeof req.query.before_created_at === "string" ? req.query.before_created_at : null;
    const beforeId = typeof req.query.before_id === "string" ? req.query.before_id : null;
    if ((beforeCreatedAt === null) !== (beforeId === null))
        return void res.status(400).json({ detail: "before_created_at and before_id must be provided together" });
    if (beforeCreatedAt !== null && (!CURSOR_TIME.test(beforeCreatedAt) || !CURSOR_ID.test(beforeId!) || !Number.isFinite(Date.parse(beforeCreatedAt))))
        return void res.status(400).json({ detail: "Invalid runs cursor" });
    const requestedLimit = Number.parseInt(String(req.query.limit ?? ""), 10);

    const owner = await runOwner(req, res);
    if (!owner) return;
    const result = await listAgentRuns(createServerSupabase(), owner, {
        before: beforeCreatedAt !== null ? { createdAt: beforeCreatedAt, id: beforeId! } : null,
        ...(Number.isFinite(requestedLimit) ? { limit: requestedLimit } : {}),
    });
    if (!result.ok) return void sendServiceFailure(res, result);
    const { runs, next } = result.data;
    res.json({ runs, next: next ? { before_created_at: next.createdAt, before_id: next.id } : null });
}));

runsRouter.get("/summary", asyncRoute(async (req, res) => {
    const owner = await runOwner(req, res);
    if (!owner) return;
    const result = await countWaitingRuns(createServerSupabase(), owner);
    if (!result.ok) return void sendServiceFailure(res, result);
    res.json(result.data);
}));

runsRouter.get("/schedules", asyncRoute(async (req, res) => {
    const owner = await runOwner(req, res);
    if (!owner) return;
    const result = await listSchedules(createServerSupabase(), owner);
    if (!result.ok) return void sendServiceFailure(res, result);
    res.json({ schedules: result.data });
}));

runsRouter.post("/schedules", asyncRoute(async (req, res) => {
    const owner = await runOwner(req, res);
    if (!owner) return;
    const result = await createSchedule(createServerSupabase(), owner, req.body ?? {});
    if (!result.ok) return void sendServiceFailure(res, result);
    res.status(201).json(result.data);
}));

runsRouter.patch("/schedules/:scheduleId", asyncRoute(async (req, res) => {
    const owner = await runOwner(req, res);
    if (!owner) return;
    const result = await updateSchedule(createServerSupabase(), owner, String(req.params.scheduleId), req.body ?? {});
    if (!result.ok) return void sendServiceFailure(res, result);
    res.json(result.data);
}));

runsRouter.delete("/schedules/:scheduleId", asyncRoute(async (req, res) => {
    const owner = await runOwner(req, res);
    if (!owner) return;
    const result = await deleteSchedule(createServerSupabase(), owner, String(req.params.scheduleId));
    if (!result.ok) return void sendServiceFailure(res, result);
    res.status(204).end();
}));

runsRouter.post("/schedules/:scheduleId/run", asyncRoute(async (req, res) => {
    const owner = await runOwner(req, res);
    if (!owner) return;
    const result = await runScheduleNow(createServerSupabase(), owner, String(req.params.scheduleId));
    if (!result.ok) return void sendServiceFailure(res, result);
    res.status(202).json({ id: result.data.id, chat_id: result.data.chat_id, status: result.data.status });
}));

// GET /runs/:runId — one run, for a link to a run outside the loaded pages.
runsRouter.get("/:runId", asyncRoute(async (req, res) => {
    const owner = await runOwner(req, res);
    if (!owner) return;
    const result = await viewAgentRun(createServerSupabase(), owner, String(req.params.runId));
    if (!result.ok) return void sendServiceFailure(res, result);
    res.json(result.data);
}));

runsRouter.post("/:runId/cancel", asyncRoute(async (req, res) => {
    const owner = await runOwner(req, res);
    if (!owner) return;
    const result = await cancelAgentRun(createServerSupabase(), owner, String(req.params.runId));
    if (!result.ok) return void sendServiceFailure(res, result);
    res.json(result.data);
}));

runsRouter.use(routerErrorHandler("[runs]"));
