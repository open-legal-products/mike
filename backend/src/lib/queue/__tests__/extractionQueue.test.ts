import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import type { Db } from "../../supabase";
import type {
    EnqueueDbJobInput,
    EnqueueDbJobResult,
} from "../../dbq/enqueue";

process.env.QUEUE_DRIVER = "redis";
afterAll(() => {
    delete process.env.QUEUE_DRIVER;
});

// Both stubs carry the signature of what they replace, so the recorded calls
// below are real argument tuples instead of untyped rest arrays.
const enqueueDbJob = vi.fn<
    (db: Db, input: EnqueueDbJobInput) => Promise<EnqueueDbJobResult>
>(async () => ({ id: "dbjob-1", deduped: false }));
vi.mock("../../dbq/enqueue", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../../dbq/enqueue")>();
    return {
        ...actual,
        enqueueDbJob: (db: Db, input: EnqueueDbJobInput) =>
            enqueueDbJob(db, input),
    };
});
const rpc = vi.fn<
    (
        fn: string,
        params: Record<string, unknown>,
    ) => Promise<{ data: unknown; error: { message: string } | null }>
>(async () => ({ data: 0, error: null }));
vi.mock("../../supabase", () => ({
    createServerSupabase: () => ({
        rpc: (fn: string, params: Record<string, unknown>) => rpc(fn, params),
    }),
}));

vi.mock("../connection", () => ({
    getRedisConnection: () => ({}),
    getRedisProducerConnection: () => ({}),
    withRedisTimeout: <T,>(_label: string, run: () => Promise<T>) => run(),
    watchQueueErrors: () => {},
}));

const add = vi.fn();
vi.mock("bullmq", () => ({
    Queue: class {
        add = add;
    },
}));

import {
    extractionJobId,
    enqueueExtraction,
    removeQueuedExtractionJobs,
    type ExtractionJobData,
} from "../extractionQueue";

const DATA: ExtractionJobData = {
    reviewId: "rev-1",
    userId: "user-1",
    rowId: "row-1",
};

beforeEach(() => {
    add.mockReset();
    rpc.mockClear();
    enqueueDbJob.mockClear();
});

describe("extractionJobId", () => {
    it("is deterministic on (reviewId, rowId)", () => {
        expect(extractionJobId("rev-1", "row-1")).toBe("extract_rev-1_row-1");
    });

    it("suffixes single-cell jobs so they never dedupe against full-row jobs", () => {
        expect(extractionJobId("rev-1", "row-1", 2)).toBe(
            "extract_rev-1_row-1_2",
        );
        expect(extractionJobId("rev-1", "row-1", 0)).toBe(
            "extract_rev-1_row-1_0",
        );
    });

    it("keys a full-row job on its generation", () => {
        expect(extractionJobId("rev-1", "row-1", undefined, "gen-1")).toBe(
            "extract_rev-1_row-1_gen-1",
        );
    });
});

describe("enqueueExtraction", () => {
    // Redis carries a db_jobs id and nothing else: the job is a row queued
    // through enqueue_job, which authorises it for a signed-in caller.
    it.each(["redis", "postgres"])(
        "queues an extraction.extract row and pushes no job data to Redis (%s driver)",
        async (driver) => {
            process.env.QUEUE_DRIVER = driver;
            try {
                await enqueueExtraction({ ...DATA, generationId: "gen-1" });
                expect(add).not.toHaveBeenCalled();
                expect(enqueueDbJob).toHaveBeenCalledTimes(1);
                expect(enqueueDbJob.mock.calls[0][1]).toEqual({
                    kind: "extraction.extract",
                    payload: { ...DATA, generationId: "gen-1" },
                    dedupeKey: "extract_rev-1_row-1_gen-1",
                    maxAttempts: 3,
                });
            } finally {
                process.env.QUEUE_DRIVER = "redis";
            }
        },
    );

    it("uses the column-suffixed key for a single-cell job", async () => {
        await enqueueExtraction({ ...DATA, columnIndex: 3, generationId: "gen-1" });
        const input = enqueueDbJob.mock.calls[0][1];
        expect(input.dedupeKey).toBe("extract_rev-1_row-1_3");
        expect(input.payload.columnIndex).toBe(3);
    });

    it("queues with the caller's database handle", async () => {
        const userDb = { rpc: vi.fn() } as unknown as Db;
        await enqueueExtraction(DATA, userDb);
        expect(enqueueDbJob.mock.calls[0][0]).toBe(userDb);
    });
});

describe("removeQueuedExtractionJobs", () => {
    it("cancels the full-row, generation and single-cell jobs of each row through one call", async () => {
        rpc.mockResolvedValueOnce({ data: 4, error: null });
        const out = await removeQueuedExtractionJobs(
            "rev-1",
            ["row-1", "row-2"],
            [0, 1],
            "gen-1",
        );
        expect(out).toEqual({ removed: 4, canceled: 0 });
        expect(rpc).toHaveBeenCalledTimes(1);
        expect(rpc).toHaveBeenCalledWith("cancel_extraction_jobs", {
            p_review_id: "rev-1",
            p_dedupe_keys: [
                "extract_rev-1_row-1",
                "extract_rev-1_row-1_gen-1",
                "extract_rev-1_row-1_0",
                "extract_rev-1_row-1_1",
                "extract_rev-1_row-2",
                "extract_rev-1_row-2_gen-1",
                "extract_rev-1_row-2_0",
                "extract_rev-1_row-2_1",
            ],
        });
        expect(add).not.toHaveBeenCalled();
    });

    it("uses the caller's database handle", async () => {
        const userRpc = vi.fn(async () => ({ data: 1, error: null }));
        await removeQueuedExtractionJobs(
            "rev-1",
            ["row-1"],
            [],
            null,
            { rpc: userRpc } as unknown as Db,
        );
        expect(userRpc).toHaveBeenCalledWith("cancel_extraction_jobs", {
            p_review_id: "rev-1",
            p_dedupe_keys: ["extract_rev-1_row-1"],
        });
        expect(rpc).not.toHaveBeenCalled();
    });

    it("makes no call when there is nothing to cancel", async () => {
        await expect(
            removeQueuedExtractionJobs("rev-1", [], [0]),
        ).resolves.toEqual({ removed: 0, canceled: 0 });
        expect(rpc).not.toHaveBeenCalled();
    });

    it("throws when the cancellation is refused", async () => {
        rpc.mockResolvedValueOnce({ data: null, error: { message: "not allowed" } });
        await expect(
            removeQueuedExtractionJobs("rev-1", ["row-1"], []),
        ).rejects.toThrow("not allowed");
    });
});
