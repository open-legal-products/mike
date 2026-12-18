// The stale-cell sweep's own queries. supabase-js resolves a refused
// statement as a plain object; logged raw, it reached Sentry with no stack
// and no code. The sweep now reports it under `db.query_failed` with that
// object as the cause (its SQLSTATE arrives as failure_code), and still
// answers the way it did: nothing swept, nothing thrown.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../tabular.shared", () => ({
    finishGenerationIfIdle: vi.fn(),
}));
// A current BullMQ entry is only a delivery of a db_jobs row id: it must not
// keep a cell alive. Every lookup finds one.
const getJob = vi.hoisted(() => vi.fn(async (): Promise<unknown> => ({ id: "delivery", data: { dbJobId: "row-1" } })));
vi.mock("../../../lib/queue/extractionQueue", () => ({
    getExtractionQueue: () => ({ getJob }),
    extractionJobId: (...parts: unknown[]) => parts.filter((p) => p != null).join("_"),
}));
vi.mock("../../../lib/dbq/driver", () => ({ redisEnabled: () => true }));
vi.mock("../../../lib/dbq/enqueue", () => ({ liveDbJobDedupeKeys: vi.fn(async () => new Set()) }));
vi.mock("../../../lib/supabase", () => ({ createServerSupabase: () => ({}) }));
const reportError = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/observability/sentry", async (importOriginal) => ({
    ...(await importOriginal<
        typeof import("../../../lib/observability/sentry")
    >()),
    reportError,
}));

import { AppError } from "../../../lib/appError";
import { diagnosticErrorTags } from "../../../lib/observability/sentryPrivacy";
import { sweepStaleGeneratingCells } from "../tabular.maintenance";
import { makeFakeDb } from "./fakeDb";

let consoleError: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
    getJob.mockImplementation(async () => ({ id: "delivery", data: { dbJobId: "row-1" } }));
    vi.clearAllMocks();
    process.env.ASYNC_TABULAR_EXTRACTION = "true";
    consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
    delete process.env.ASYNC_TABULAR_EXTRACTION;
    consoleError.mockRestore();
});

describe("sweepStaleGeneratingCells", () => {
    it("reports a refused cells query under its kind with the SQLSTATE, and sweeps nothing", async () => {
        const refused = { code: "57014", message: "canceling statement" };
        const fake = makeFakeDb({
            tables: { tabular_cells: { data: null, error: refused } },
        });

        await expect(sweepStaleGeneratingCells(fake.db)).resolves.toBe(0);

        expect(reportError).toHaveBeenCalledTimes(1);
        const [reported, context] = reportError.mock.calls[0];
        expect(reported).toBeInstanceOf(AppError);
        expect(reported.kind).toBe("db.query_failed");
        expect(reported.cause).toBe(refused);
        expect(context).toEqual({ tags: { component: "stale-sweep" } });
        expect(diagnosticErrorTags(reported)).toEqual({
            error_kind: "db.query_failed",
            failure_code: "57014",
        });
        expect(consoleError).toHaveBeenCalledWith(
            "[stale-sweep] cells query failed",
            reported,
        );
    });

    it("reports nothing when there is nothing to sweep", async () => {
        const fake = makeFakeDb({
            tables: { tabular_cells: { data: [], error: null } },
        });
        await expect(sweepStaleGeneratingCells(fake.db)).resolves.toBe(0);
        expect(reportError).not.toHaveBeenCalled();
    });

    it("spares cells whose extraction an earlier release left waiting in Redis", async () => {
        getJob.mockImplementation(async () => ({ id: "legacy", data: { reviewId: "r1", rowId: "w1", generationId: "g1" } }));
        const fake = makeFakeDb({
            tables: {
                tabular_cells: {
                    data: [{ id: "c1", review_id: "r1", row_id: "w1", column_index: 0, generation_id: "g1" }],
                    error: null,
                },
                tabular_reviews: {
                    data: [{ id: "r1", active_generation_id: null, generation_lease_expires_at: null }],
                    error: null,
                },
            },
        });

        await expect(sweepStaleGeneratingCells(fake.db)).resolves.toBe(0);

        expect(fake.calls.filter((call) => call.op === "update")).toHaveLength(0);
    });

    it("flips cells of a lapsed run with no live db_jobs row, whatever Redis holds", async () => {
        const fake = makeFakeDb({
            tables: {
                tabular_cells: {
                    data: [
                        { id: "c1", review_id: "r1", row_id: "w1", column_index: 0, generation_id: "g1" },
                        { id: "c2", review_id: "r1", row_id: "w2", column_index: 0, generation_id: "g1" },
                    ],
                    error: null,
                },
                tabular_reviews: {
                    data: [{ id: "r1", active_generation_id: null, generation_lease_expires_at: null }],
                    error: null,
                },
            },
        });

        await expect(sweepStaleGeneratingCells(fake.db)).resolves.toBe(2);

        expect(fake.calls.filter((call) => call.op === "update")).toHaveLength(1);
    });
});
