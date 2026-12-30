import { beforeEach, describe, expect, it, vi } from "vitest";

// A release that carried conversion and extraction payloads through Redis can
// leave such jobs waiting or delayed on the same queues at deploy. The new
// worker must run them, not acknowledge and lose them.

process.env.QUEUE_DRIVER = "redis";

const enqueueAppJobDelivery = vi.fn(async (..._args: unknown[]) => ({}));
vi.mock("../../lib/queue/appJobsQueue", async (importOriginal) => {
    const actual =
        await importOriginal<typeof import("../../lib/queue/appJobsQueue")>();
    return {
        ...actual,
        enqueueAppJobDelivery: (...args: unknown[]) => enqueueAppJobDelivery(...args),
    };
});
vi.mock("../../lib/supabase", () => ({ createServerSupabase: vi.fn() }));
vi.mock("../../lib/storage", () => ({ deleteFile: vi.fn() }));
const processClaimedJob = vi.fn(async (..._args: unknown[]) => {});
vi.mock("../../lib/dbq/runner", () => ({
    processClaimedJob: (...args: unknown[]) => processClaimedJob(...args),
}));
vi.mock("../../jobs/registry", () => ({ DB_JOB_HANDLERS: {}, DB_JOB_FAILURE_HOOKS: {} }));
// Whose the document and the review are, by the rules a request goes by: the
// account the tests' rows name may edit them, and nobody else may anything.
const ensureDocAccess = vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ ok: false }));
const ensureReviewAccess = vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ ok: false }));
vi.mock("../../lib/access", () => ({
    ensureDocAccess: (...args: unknown[]) => ensureDocAccess(...args),
    ensureReviewAccess: (...args: unknown[]) => ensureReviewAccess(...args),
}));

import { runAppJobDelivery } from "../appJobsWorker";
import { CONVERSION_QUEUE, EXTRACTION_QUEUE } from "../../lib/queue/appJobsQueue";
import { conversionJobId } from "../../lib/queue/conversionQueue";
import { extractionJobId } from "../../lib/queue/extractionQueue";

const USER = "11111111-1111-4111-8111-111111111111";
const DOC = "22222222-2222-4222-8222-222222222222";
const VERSION = "33333333-3333-4333-8333-333333333333";
const REVIEW = "44444444-4444-4444-8444-444444444444";
const ROW = "55555555-5555-4555-8555-555555555555";
const GENERATION = "66666666-6666-4666-8666-666666666666";
const NEW_ROW = "77777777-7777-4777-8777-777777777777";
const STRANGER = "88888888-8888-4888-8888-888888888888";
const access = (role: "owner" | "editor" | "viewer") => ({ ok: true, isCreator: role === "owner", orgRole: null, projectRole: role });
const asAccountOf = (owner: string, role: "owner" | "editor" | "viewer" = "owner") =>
    async (_row: unknown, userId: unknown) => (userId === owner ? access(role) : { ok: false });

/** The payloads origin/main's enqueueConversion / enqueueExtraction put in Redis. */
const CONVERSION = {
    documentId: DOC,
    versionId: VERSION,
    userId: USER,
    storagePath: `documents/${USER}/${DOC}/file.doc`,
    fileType: "doc",
    pdfKey: `converted-pdfs/${USER}/${DOC}/abc123.pdf`,
    finalizeDocumentStatus: false,
};
const EXTRACTION = {
    reviewId: REVIEW,
    userId: USER,
    rowId: ROW,
    generationId: GENERATION,
};

function makeDb(state: {
    versionPath?: string | null;
    rowInReview?: boolean;
    activeGeneration?: string | null;
}) {
    const rpcCalls: [string, Record<string, unknown>][] = [];
    const claimed: Record<string, unknown>[] = [];
    return {
        rpcCalls,
        claimed,
        rpc(fn: string, args: Record<string, unknown>) {
            rpcCalls.push([fn, args]);
            if (fn === "enqueue_job") {
                return Promise.resolve({ data: [{ job_id: NEW_ROW, deduped: false }], error: null });
            }
            if (fn === "claim_db_job") {
                const job = { id: args.p_id, kind: "k", payload: {} };
                claimed.push(job);
                return Promise.resolve({ data: [job], error: null });
            }
            return Promise.resolve({ data: null, error: null });
        },
        from(table: string) {
            const filters: Record<string, unknown> = {};
            const b = {
                select: () => b,
                eq: (column: string, value: unknown) => {
                    filters[column] = value;
                    return b;
                },
                is: () => b,
                maybeSingle: () => {
                    if (table === "document_versions") {
                        const hit = state.versionPath != null && filters.storage_path === state.versionPath;
                        return Promise.resolve({ data: hit ? { id: VERSION } : null, error: null });
                    }
                    if (table === "tabular_review_rows") {
                        return Promise.resolve({ data: state.rowInReview ? { id: ROW } : null, error: null });
                    }
                    if (table === "tabular_reviews") {
                        return Promise.resolve({
                            data: { id: REVIEW, user_id: USER, project_id: null, org_id: null, active_generation_id: state.activeGeneration ?? null },
                            error: null,
                        });
                    }
                    if (table === "documents") {
                        return Promise.resolve({ data: { id: DOC, user_id: USER, project_id: null, org_id: null, skill_id: null }, error: null });
                    }
                    return Promise.resolve({ data: null, error: null });
                },
            };
            return b;
        },
    };
}

beforeEach(() => {
    enqueueAppJobDelivery.mockClear();
    processClaimedJob.mockClear();
    ensureDocAccess.mockReset().mockImplementation(asAccountOf(USER));
    ensureReviewAccess.mockReset().mockImplementation(asAccountOf(USER));
});

describe("a previous release's conversion and extraction deliveries", () => {
    it("runs a waiting conversion: written to db_jobs under its dedupe key, then claimed", async () => {
        const db = makeDb({ versionPath: CONVERSION.storagePath });
        await runAppJobDelivery(CONVERSION as never, db as never, CONVERSION_QUEUE);
        expect(db.rpcCalls[0]).toEqual([
            "enqueue_job",
            expect.objectContaining({
                p_kind: "conversion.convert",
                p_payload: CONVERSION,
                p_dedupe_key: conversionJobId(VERSION, CONVERSION.storagePath),
                p_max_attempts: 3,
            }),
        ]);
        expect(db.rpcCalls[1]).toEqual(["claim_db_job", expect.objectContaining({ p_id: NEW_ROW })]);
        expect(processClaimedJob).toHaveBeenCalledTimes(1);
    });

    it("runs a delayed extraction retry the same way, without its cancel flag", async () => {
        const db = makeDb({ rowInReview: true, activeGeneration: GENERATION });
        // A delayed BullMQ retry carries the same data as the first attempt.
        await runAppJobDelivery({ ...EXTRACTION, columnIndex: 2 } as never, db as never, EXTRACTION_QUEUE);
        expect(db.rpcCalls[0]).toEqual([
            "enqueue_job",
            expect.objectContaining({
                p_kind: "extraction.extract",
                p_payload: { ...EXTRACTION, columnIndex: 2 },
                p_dedupe_key: extractionJobId(REVIEW, ROW, 2, GENERATION),
            }),
        ]);
        expect(processClaimedJob).toHaveBeenCalledTimes(1);
    });

    it("drops a payload whose version no longer holds that file", async () => {
        const db = makeDb({ versionPath: "documents/other.doc" });
        await runAppJobDelivery(CONVERSION as never, db as never, CONVERSION_QUEUE);
        expect(db.rpcCalls).toEqual([]);
        expect(processClaimedJob).not.toHaveBeenCalled();
    });

    it("drops an extraction for a generation that is no longer active, or one cleared before it ran", async () => {
        const stale = makeDb({ rowInReview: true, activeGeneration: null });
        await runAppJobDelivery(EXTRACTION as never, stale as never, EXTRACTION_QUEUE);
        const canceled = makeDb({ rowInReview: true, activeGeneration: GENERATION });
        await runAppJobDelivery({ ...EXTRACTION, canceled: true } as never, canceled as never, EXTRACTION_QUEUE);
        expect(stale.rpcCalls).toEqual([]);
        expect(canceled.rpcCalls).toEqual([]);
    });

    // Whoever can write to Redis can put a delivery there. The work runs as
    // the account it names, with that account's keys and credits, on a
    // document or a review that the worker reaches with every right.
    it("drops a delivery naming an account that may not edit the document or the review", async () => {
        const db = makeDb({ versionPath: `documents/${STRANGER}/${DOC}/file.doc`, rowInReview: true, activeGeneration: GENERATION });
        // A stranger's name on somebody's document and review.
        await runAppJobDelivery(
            { ...CONVERSION, userId: STRANGER, storagePath: `documents/${STRANGER}/${DOC}/file.doc`, pdfKey: `converted-pdfs/${STRANGER}/${DOC}/abc123.pdf` } as never,
            db as never,
            CONVERSION_QUEUE,
        );
        await runAppJobDelivery({ ...EXTRACTION, userId: STRANGER } as never, db as never, EXTRACTION_QUEUE);
        expect(ensureDocAccess).toHaveBeenCalledWith(expect.objectContaining({ id: DOC }), STRANGER, null, db);
        expect(ensureReviewAccess).toHaveBeenCalledWith(expect.objectContaining({ id: REVIEW }), STRANGER, null, db);
        expect(db.rpcCalls).toEqual([]);

        // Somebody who may only read them.
        ensureDocAccess.mockImplementation(asAccountOf(USER, "viewer"));
        ensureReviewAccess.mockImplementation(asAccountOf(USER, "viewer"));
        const own = makeDb({ versionPath: CONVERSION.storagePath, rowInReview: true, activeGeneration: GENERATION });
        await runAppJobDelivery(CONVERSION as never, own as never, CONVERSION_QUEUE);
        await runAppJobDelivery(EXTRACTION as never, own as never, EXTRACTION_QUEUE);
        expect(own.rpcCalls).toEqual([]);

        // An editor's is run.
        ensureReviewAccess.mockImplementation(asAccountOf(USER, "editor"));
        await runAppJobDelivery(EXTRACTION as never, own as never, EXTRACTION_QUEUE);
        expect(own.rpcCalls[0]?.[0]).toBe("enqueue_job");
        expect(processClaimedJob).not.toHaveBeenCalledTimes(0);
    });

    it("drops unknown keys, a pdfKey outside the user's namespace, and payloads on other queues", async () => {
        const db = makeDb({ versionPath: CONVERSION.storagePath, rowInReview: true });
        await runAppJobDelivery({ ...CONVERSION, extra: 1 } as never, db as never, CONVERSION_QUEUE);
        await runAppJobDelivery(
            { ...CONVERSION, pdfKey: `converted-pdfs/${USER}/other.pdf` } as never,
            db as never,
            CONVERSION_QUEUE,
        );
        await runAppJobDelivery(CONVERSION as never, db as never, "app-jobs");
        expect(db.rpcCalls).toEqual([]);
    });
});
