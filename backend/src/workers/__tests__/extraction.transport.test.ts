import { afterEach, describe, expect, it, vi } from "vitest";
import type { Job } from "bullmq";
import type { AppJobDelivery } from "../../lib/queue/appJobsQueue";

// The conversion and extraction workers are delivery workers: each Redis job
// names a db_jobs row and nothing else. The row is claimed through Postgres
// and run by the registry handler; nothing in the Redis job reaches it.
const mocks = vi.hoisted(() => ({ on: vi.fn(), worker: vi.fn(), rpc: vi.fn() }));
vi.mock("bullmq", async (importOriginal) => ({
    ...await importOriginal<typeof import("bullmq")>(),
    Worker: class {
        constructor(...args: unknown[]) { mocks.worker(...args); }
        on = mocks.on;
        close = vi.fn();
    },
}));
vi.mock("../../lib/queue/connection", () => ({ getRedisConnection: () => ({}), watchQueueErrors: vi.fn() }));
vi.mock("../../lib/supabase", () => ({ createServerSupabase: () => ({ rpc: mocks.rpc }) }));

import { createExtractionWorker, stopExtractionWorker } from "../extraction.transport";
import { createConversionWorker, stopConversionWorker } from "../conversion.transport";

const ROW = "11111111-1111-4111-8111-111111111111";

afterEach(async () => {
    await stopExtractionWorker();
    await stopConversionWorker();
    vi.resetAllMocks();
});

describe.each([
    ["extraction", createExtractionWorker, "tabular-extraction", 3],
    ["conversion", createConversionWorker, "document-conversion", 2],
] as const)("the %s worker", (_name, create, queue, concurrency) => {
    it("consumes its own queue at its own concurrency", () => {
        create();
        const [name, , options] = mocks.worker.mock.calls[0] as [string, unknown, { concurrency: number }];
        expect(name).toBe(queue);
        expect(options.concurrency).toBe(concurrency);
    });

    it("claims the delivered row and ignores every other field", async () => {
        mocks.rpc.mockResolvedValue({ data: [], error: null });
        create();
        const processJob = mocks.worker.mock.calls[0][1] as (job: Job<AppJobDelivery>) => Promise<void>;
        await processJob({
            data: {
                dbJobId: ROW,
                reviewId: "victim-review",
                userId: "victim",
                storagePath: "documents/victim/secret.doc",
            },
        } as unknown as Job<AppJobDelivery>);
        expect(mocks.rpc.mock.calls).toEqual([
            ["claim_db_job", { p_id: ROW, p_stale_seconds: 600 }],
        ]);
    });

    it("drops a job that carries a payload instead of a row id", async () => {
        create();
        const processJob = mocks.worker.mock.calls[0][1] as (job: Job<AppJobDelivery>) => Promise<void>;
        await processJob({
            data: { reviewId: "r", userId: "u", rowId: "w" },
        } as unknown as Job<AppJobDelivery>);
        expect(mocks.rpc).not.toHaveBeenCalled();
    });
});
