import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";

process.env.SUPABASE_URL = "http://supabase.test.local";
process.env.SUPABASE_PUBLISHABLE_KEY = "test-publishable-key";
process.env.SUPABASE_SECRET_KEY = "test-service-key";

vi.mock("@supabase/supabase-js", () => ({
    createClient: vi.fn(() => ({
        auth: { getUser: () => Promise.resolve({ data: { user: null }, error: null }) },
    })),
}));

vi.mock("../../middleware/auth", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../middleware/auth")>()),
    requireAuth: (_req: unknown, res: { locals: Record<string, unknown> }, next: () => void) => {
        res.locals.userId = "user-1";
        next();
    },
}));

// The paging itself is runs.store's (tested there); this covers the cursor
// the route accepts and the shape it answers with.
const list = vi.hoisted(() => vi.fn());
const view = vi.hoisted(() => vi.fn());
const count = vi.hoisted(() => vi.fn());
vi.mock("../../modules/runs/runs.store", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../modules/runs/runs.store")>()),
    listAgentRuns: list,
    viewAgentRun: view,
    countWaitingRuns: count,
}));

import { app } from "../../app";

const CREATED_AT = "2026-12-24T08:00:00.123456+00:00";
const RUN_ID = "4df573e3-1280-4738-a379-7e7529a767a0";

beforeEach(() => {
    list.mockReset();
    view.mockReset();
    count.mockReset();
    list.mockResolvedValue({ ok: true, data: { runs: [], next: { createdAt: CREATED_AT, id: RUN_ID } } });
});

describe("GET /runs", () => {
    it("answers the first page with the cursor for the next", async () => {
        const res = await request(app).get("/runs?limit=20");
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ runs: [], next: { before_created_at: CREATED_AT, before_id: RUN_ID } });
        expect(list).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ userId: "user-1" }), {
            before: null,
            limit: 20,
        });
    });

    it("passes a cursor through exactly, to the microsecond", async () => {
        const res = await request(app).get(
            `/runs?before_created_at=${encodeURIComponent(CREATED_AT)}&before_id=${RUN_ID}`,
        );
        expect(res.status).toBe(200);
        expect(list).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
            before: { createdAt: CREATED_AT, id: RUN_ID },
        });
    });

    it.each([
        ["half a cursor", `before_id=${RUN_ID}`],
        ["a time that is not a timestamp", `before_created_at=yesterday&before_id=${RUN_ID}`],
        ["a filter smuggled into the time", `before_created_at=${encodeURIComponent(`${CREATED_AT}",id.gt.0`)}&before_id=${RUN_ID}`],
        ["an id that is not a UUID", `before_created_at=${encodeURIComponent(CREATED_AT)}&before_id=1)`],
    ])("refuses %s", async (_name, query) => {
        const res = await request(app).get(`/runs?${query}`);
        expect(res.status).toBe(400);
        expect(list).not.toHaveBeenCalled();
    });
});

describe("GET /runs/:runId", () => {
    it("answers one of the person's runs", async () => {
        view.mockResolvedValue({ ok: true, data: { id: RUN_ID, status: "completed" } });
        const res = await request(app).get(`/runs/${RUN_ID}`);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ id: RUN_ID, status: "completed" });
        expect(view).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ userId: "user-1" }), RUN_ID);
    });

    it("answers 404 for a run that is not theirs", async () => {
        view.mockResolvedValue({ ok: false, kind: "not_found", detail: "Run not found" });
        const res = await request(app).get(`/runs/${RUN_ID}`);
        expect(res.status).toBe(404);
    });

    it("leaves /runs/summary to its own route", async () => {
        count.mockResolvedValue({ ok: true, data: { waiting: 2 } });
        const res = await request(app).get("/runs/summary");
        expect(res.body).toEqual({ waiting: 2 });
        expect(view).not.toHaveBeenCalled();
    });
});
