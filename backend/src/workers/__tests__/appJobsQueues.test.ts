import { beforeEach, describe, expect, it, vi } from "vitest";

// BullMQ as far as routing goes: which queue a job is put in, and how many
// jobs of each queue a process runs at once.
const { added, started, ready } = vi.hoisted(() => ({
    ready: vi.fn(async () => {}),
    added: [] as { queue: string; id: string }[],
    started: [] as { queue: string; concurrency: number; close: ReturnType<typeof vi.fn> }[],
}));
vi.mock("bullmq", () => ({
    Queue: class {
        constructor(private readonly name: string) {}
        on() {}
        async close() {}
        waitUntilReady = ready;
        async add(_name: string, data: { dbJobId: string }) {
            added.push({ queue: this.name, id: data.dbJobId });
        }
    },
    Worker: class {
        close = vi.fn(async () => {});
        constructor(queue: string, _run: unknown, options: { concurrency: number }) {
            started.push({ queue, concurrency: options.concurrency, close: this.close });
        }
        on() {}
    },
}));
vi.mock("../../lib/queue/connection", async (importOriginal) => {
    const connection = {};
    return {
        ...(await importOriginal<typeof import("../../lib/queue/connection")>()),
        getRedisConnection: () => connection,
        getRedisProducerConnection: () => connection,
        withRedisTimeout: (_label: string, run: () => Promise<unknown>) => run(),
        watchQueueErrors: () => {},
    };
});

import { enqueueAppJobDelivery, getAppJobsQueue } from "../../lib/queue/appJobsQueue";
import { createAppJobsWorker, stopAppJobsWorker } from "../appJobsWorker";

beforeEach(() => {
    added.length = 0;
    started.length = 0;
});

describe("the delivery queues", () => {
    it("keeps text extraction out of the queue the other jobs share", async () => {
        await enqueueAppJobDelivery("text", { kind: "document.extract_text" });
        await enqueueAppJobDelivery("export", { kind: "export.build" });
        await enqueueAppJobDelivery("unnamed");
        expect(added).toEqual([
            { queue: "app-jobs-text", id: "text" },
            { queue: "app-jobs", id: "export" },
            { queue: "app-jobs", id: "unnamed" },
        ]);
    });

    it("keeps a text retry on the shared queue where the text worker does not run", async () => {
        vi.stubEnv("DB_JOBS_ENABLED", "false");
        await enqueueAppJobDelivery("text", { kind: "document.extract_text" });
        vi.unstubAllEnvs();
        expect(added).toEqual([{ queue: "app-jobs", id: "text" }]);
    });

    it("replaces a queue whose first connection failed", async () => {
        await enqueueAppJobDelivery("unnamed");
        const working = getAppJobsQueue("app-jobs");
        ready.mockRejectedValueOnce(new Error("Command timed out"));
        const failed = getAppJobsQueue("fresh");
        await vi.waitFor(() => expect(getAppJobsQueue("fresh")).not.toBe(failed));
        expect(getAppJobsQueue("app-jobs")).toBe(working);
    });

    it("works both queues, reading one document at a time, and stops both", async () => {
        createAppJobsWorker();
        createAppJobsWorker();
        expect(started.map(({ queue, concurrency }) => [queue, concurrency])).toEqual([
            ["app-jobs", 5],
            ["app-jobs-text", 1],
        ]);
        await stopAppJobsWorker();
        for (const worker of started) expect(worker.close).toHaveBeenCalledOnce();
    });

    it("leaves text extraction to the requests when DB jobs are off", async () => {
        vi.stubEnv("DB_JOBS_ENABLED", "false");
        createAppJobsWorker();
        await stopAppJobsWorker();
        vi.unstubAllEnvs();
        expect(started.map(({ queue }) => queue)).toEqual(["app-jobs"]);
    });
});
