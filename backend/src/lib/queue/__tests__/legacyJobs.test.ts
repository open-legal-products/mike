import { describe, it, expect, vi, beforeEach } from "vitest";

const redisOn = vi.fn(() => true);
const getJob = vi.fn();
vi.mock("../../dbq/driver", () => ({ redisEnabled: () => redisOn() }));
vi.mock("../connection", () => ({
    withRedisTimeout: (_label: string, run: () => Promise<unknown>) => run(),
}));
vi.mock("../conversionQueue", () => ({ getConversionQueue: () => ({ getJob }) }));
vi.mock("../extractionQueue", () => ({ getExtractionQueue: () => ({ getJob }) }));

import { queuedRedisJobs } from "../legacyJobs";

beforeEach(() => {
    redisOn.mockReturnValue(true);
    getJob.mockReset();
});

describe("queuedRedisJobs", () => {
    it("returns the ids an earlier release left in Redis, not current deliveries", async () => {
        getJob.mockImplementation(async (id: string) =>
            id === "extract_old"
                ? { id, data: { reviewId: "r", rowId: "w", generationId: "g" } }
                : id === "extract_new"
                  ? { id, data: { dbJobId: "row-1" } }
                  : undefined,
        );
        expect(await queuedRedisJobs("extraction", ["extract_old", "extract_new", "extract_gone"])).toEqual([
            "extract_old",
        ]);
    });

    it("asks nothing without Redis", async () => {
        redisOn.mockReturnValue(false);
        expect(await queuedRedisJobs("conversion", ["convert_a"])).toEqual([]);
        expect(getJob).not.toHaveBeenCalled();
    });

    it("throws when Redis does not answer, so callers count the jobs as live", async () => {
        getJob.mockRejectedValue(new Error("[redis] timed out"));
        await expect(queuedRedisJobs("conversion", ["convert_a"])).rejects.toThrow("timed out");
    });
});
