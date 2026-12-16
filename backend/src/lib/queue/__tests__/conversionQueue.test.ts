import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import type { Db } from "../../supabase";
import type {
    EnqueueDbJobInput,
    EnqueueDbJobResult,
} from "../../dbq/enqueue";

// These suites pin the REDIS driver's BullMQ semantics; the Postgres-driver
// routing (same identities, DB queue transport) is pinned separately below.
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

// One stable object per mock: the real getter returns the SAME instance
// until a wedge replaces it, and the queue getters rebuild on identity
// change — a fresh {} per call would look like a replacement every time.
const fakeProducerConnection = {};
vi.mock("../connection", () => ({
    getRedisConnection: () => ({}),
    getRedisProducerConnection: () => fakeProducerConnection,
    withRedisTimeout: <T,>(_label: string, run: () => Promise<T>) => run(),
    watchQueueErrors: () => {},
}));

const add = vi.fn();
vi.mock("bullmq", () => ({
    Queue: class {
        add = add;
    },
}));
const reportError = vi.hoisted(() => vi.fn());
vi.mock("../../observability/sentry", async (importOriginal) => {
    const actual =
        await importOriginal<typeof import("../../observability/sentry")>();
    reportError.mockImplementation(actual.reportError);
    return { ...actual, reportError };
});

import {
    conversionJobId,
    enqueueConversion,
    type ConversionJobData,
} from "../conversionQueue";

const DATA: ConversionJobData = {
    documentId: "doc-1",
    versionId: "ver-1",
    userId: "user-1",
    storagePath: "uploads/user-1/doc-1.docx",
    fileType: "docx",
};

beforeEach(() => {
    add.mockReset();
    reportError.mockClear();
});

describe("conversionJobId", () => {
    it("is deterministic on (versionId, storagePath)", () => {
        expect(conversionJobId("ver-1", DATA.storagePath)).toBe(
            conversionJobId("ver-1", DATA.storagePath),
        );
        expect(conversionJobId("ver-1", DATA.storagePath)).toMatch(
            /^convert_ver-1_[0-9a-f]{12}$/,
        );
    });

    // Replace-file reuses the versionId but always mints a NEW storage key.
    // A version-only id therefore collapses the second replace into the job
    // still carrying the first upload's key: the enqueue reports success and
    // the new bytes are never converted.
    it("gives a re-uploaded file its own id so a re-replace is not deduped away", () => {
        expect(conversionJobId("ver-1", "uploads/user-1/aaa.docx")).not.toBe(
            conversionJobId("ver-1", "uploads/user-1/bbb.docx"),
        );
    });

    it("keeps colons out of the id (BullMQ reserves them)", () => {
        expect(conversionJobId("ver-1", DATA.storagePath)).not.toContain(":");
    });
});

describe("enqueueConversion", () => {
    // Redis carries a db_jobs id and nothing else: the whole job is a row
    // queued through enqueue_job, which authorises it for a signed-in caller.
    it.each(["redis", "postgres"])(
        "queues a conversion.convert row and pushes no job data to Redis (%s driver)",
        async (driver) => {
            process.env.QUEUE_DRIVER = driver;
            try {
                enqueueDbJob.mockClear();
                await expect(enqueueConversion(DATA)).resolves.toEqual({
                    id: "dbjob-1",
                    deduped: false,
                });
                expect(add).not.toHaveBeenCalled();
                expect(enqueueDbJob).toHaveBeenCalledTimes(1);
                const [, input] = enqueueDbJob.mock.calls[0];
                expect(input).toEqual({
                    kind: "conversion.convert",
                    payload: DATA,
                    dedupeKey: conversionJobId(DATA.versionId, DATA.storagePath),
                    maxAttempts: 3,
                });
            } finally {
                process.env.QUEUE_DRIVER = "redis";
            }
        },
    );

    it("queues with the caller's database handle", async () => {
        enqueueDbJob.mockClear();
        const userDb = { rpc: vi.fn() } as unknown as Db;
        await enqueueConversion(DATA, userDb);
        expect(enqueueDbJob.mock.calls[0][0]).toBe(userDb);
    });

    it("does not dedupe a second replace of the same version", async () => {
        enqueueDbJob.mockClear();
        await enqueueConversion(DATA);
        await enqueueConversion({
            ...DATA,
            storagePath: "uploads/user-1/doc-1-replaced.docx",
        });
        expect(enqueueDbJob.mock.calls[0][1].dedupeKey).not.toBe(
            enqueueDbJob.mock.calls[1][1].dedupeKey,
        );
    });

    it("carries the version-flow fields (pdfKey, finalizeDocumentStatus) through", async () => {
        enqueueDbJob.mockClear();
        await enqueueConversion({
            ...DATA,
            pdfKey: "converted-pdfs/user-1/doc-1/slug.pdf",
            finalizeDocumentStatus: false,
        });
        const payload = enqueueDbJob.mock.calls[0][1].payload;
        expect(payload.pdfKey).toBe("converted-pdfs/user-1/doc-1/slug.pdf");
        expect(payload.finalizeDocumentStatus).toBe(false);
    });

    it("surfaces an enqueue failure to the caller", async () => {
        enqueueDbJob.mockRejectedValueOnce(new Error("job not allowed"));
        await expect(enqueueConversion(DATA)).rejects.toThrow("job not allowed");
    });
});
