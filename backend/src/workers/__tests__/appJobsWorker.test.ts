import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";

// The outbox contract, unit-level: enqueue writes the durable row AND hands
// its id to BullMQ; the delivery worker claims through Postgres so duplicate
// deliveries no-op; a retry is redelivered at its backoff time.

process.env.QUEUE_DRIVER = "redis";
afterAll(() => {
    delete process.env.QUEUE_DRIVER;
});

// Typed with the real enqueueAppJobDelivery's argument list so the recorded
// calls are a proper tuple rather than an untyped rest array.
type DeliveryOpts = {
    delayMs?: number;
    attempt?: number;
    kind?: string | null;
    jobId?: string;
};
const enqueueAppJobDelivery = vi.fn<
    (dbJobId: string, opts?: DeliveryOpts) => Promise<unknown>
>(async () => ({}));
vi.mock("../../lib/queue/appJobsQueue", async (importOriginal) => {
    const actual =
        await importOriginal<typeof import("../../lib/queue/appJobsQueue")>();
    return {
        ...actual,
        enqueueAppJobDelivery: (dbJobId: string, opts?: DeliveryOpts) =>
            enqueueAppJobDelivery(dbJobId, opts),
    };
});
vi.mock("../../lib/supabase", () => ({ createServerSupabase: vi.fn() }));
const reportError = vi.fn();
vi.mock("../../lib/observability/sentry", async (importOriginal) => {
    const actual =
        await importOriginal<typeof import("../../lib/observability/sentry")>();
    return { ...actual, reportError: (...args: unknown[]) => reportError(...args) };
});
vi.mock("../../lib/storage", () => ({ deleteFile: vi.fn() }));

import { deliveredJobId, runAppJobDelivery } from "../appJobsWorker";
import type { AppJobDelivery } from "../../lib/queue/appJobsQueue";
import { enqueueDbJob } from "../../lib/dbq/enqueue";
import { DbJobDeferredError } from "../../lib/dbq/types";
import { processClaimedJob } from "../../lib/dbq/runner";
import type { DbJob } from "../../lib/dbq/types";

const ROW = "11111111-1111-4111-8111-111111111111";
const CLAIMED: DbJob = {
    id: ROW,
    kind: "test.kind",
    payload: {},
    status: "running",
    attempts: 1,
    max_attempts: 3,
    run_at: "",
    claimed_at: "",
    finished_at: null,
    last_error: null,
    dedupe_key: null,
    result: null,
    created_at: "",
};

function makeDb(opts: {
    claimRows?: DbJob[];
    claimError?: string;
    insertId?: string;
}) {
    const updates: Record<string, unknown>[] = [];
    const rpcCalls: [string, Record<string, unknown>][] = [];
    return {
        updates,
        rpcCalls,
        rpc(fn: string, args: Record<string, unknown>) {
            rpcCalls.push([fn, args]);
            if (fn === "enqueue_job")
                return Promise.resolve({
                    data: [{ job_id: opts.insertId ?? ROW, deduped: false }],
                    error: null,
                });
            return Promise.resolve(
                opts.claimError
                    ? { data: null, error: { message: opts.claimError } }
                    : { data: opts.claimRows ?? [], error: null },
            );
        },
        from() {
            const b: Record<string, unknown> = {
                update(payload: Record<string, unknown>) {
                    updates.push(payload);
                    return b;
                },
                eq: () => b,
                then: (onF: (v: unknown) => unknown) =>
                    Promise.resolve({ data: null, error: null }).then(onF),
            };
            return b;
        },
    };
}

beforeEach(() => enqueueAppJobDelivery.mockClear());

describe("outbox delivery on enqueue", () => {
    it("hands the inserted row's id to BullMQ when the Redis driver is active", async () => {
        const db = makeDb({ insertId: "row-9" });
        await enqueueDbJob(db as never, { kind: "x", payload: {} });
        expect(enqueueAppJobDelivery).toHaveBeenCalledWith("row-9", {
            delayMs: 0,
            kind: "x",
        });
    });

    it("delivers conversion and extraction ids on their own queues, keyed by dedupe key", async () => {
        const db = makeDb({ insertId: "row-7" });
        await enqueueDbJob(db as never, {
            kind: "extraction.extract",
            payload: {},
            dedupeKey: "extract_r_w",
        });
        expect(enqueueAppJobDelivery).toHaveBeenCalledWith("row-7", {
            delayMs: 0,
            kind: "extraction.extract",
            jobId: "extract_r_w",
        });
    });

    it("delivers nothing for a deduplicated enqueue", async () => {
        const db = {
            rpc: () =>
                Promise.resolve({ data: [{ job_id: "live", deduped: true }], error: null }),
        };
        await expect(
            enqueueDbJob(db as never, { kind: "x", payload: {}, dedupeKey: "k" }),
        ).resolves.toEqual({ id: "live", deduped: true });
        expect(enqueueAppJobDelivery).not.toHaveBeenCalled();
    });

    it("a failed delivery does not fail the enqueue — the poll backstop covers it", async () => {
        enqueueAppJobDelivery.mockRejectedValueOnce(new Error("redis down"));
        const db = makeDb({ insertId: "row-9" });
        await expect(
            enqueueDbJob(db as never, { kind: "x", payload: {} }),
        ).resolves.toEqual({ id: "row-9", deduped: false });
    });
});

describe("runAppJobDelivery", () => {
    it("claims through Postgres and runs the claimed row", async () => {
        const handled: string[] = [];
        // processClaimedJob needs a handler registry — but runAppJobDelivery
        // uses the real DB_JOB_HANDLERS; instead verify via the claim + the
        // done-update the state machine writes for an unknown kind (failed).
        const db = makeDb({ claimRows: [CLAIMED] });
        await runAppJobDelivery({ dbJobId: ROW }, db as never);
        expect(db.rpcCalls[0][0]).toBe("claim_db_job");
        expect(db.rpcCalls[0][1]).toMatchObject({ p_id: ROW });
        // test.kind is not registered → the state machine marks it failed,
        // proving the claimed row went through processClaimedJob.
        expect(db.updates[0]).toMatchObject({ status: "failed" });
        void handled;
    });

    it("no-ops when the claim matches nothing (duplicate delivery)", async () => {
        const db = makeDb({ claimRows: [] });
        await runAppJobDelivery({ dbJobId: ROW }, db as never);
        expect(db.updates).toHaveLength(0);
    });

    it("leaves the row untouched on claim errors (poll backstop will claim it)", async () => {
        const db = makeDb({ claimError: "connection refused" });
        await runAppJobDelivery({ dbJobId: ROW }, db as never);
        expect(db.updates).toHaveLength(0);
    });

    it("reports a claim error once, and logs the same Error object so the console bridge files no duplicate", async () => {
        // A PostgREST failure is a plain object; wrapped as an Error it gets a
        // stack and keeps its code on the cause chain. The log line must carry
        // that same object: a logged message string cannot be matched to the
        // reported error and became a second "Failure in application" issue.
        const consoleError = vi
            .spyOn(console, "error")
            .mockImplementation(() => {});
        reportError.mockClear();
        try {
            const db = makeDb({ claimError: "connection refused" });
            await runAppJobDelivery({ dbJobId: ROW }, db as never);
            expect(reportError).toHaveBeenCalledTimes(1);
            const [reported, context] = reportError.mock.calls[0]!;
            expect(reported).toBeInstanceOf(Error);
            expect(context).toMatchObject({
                tags: { component: "app-jobs", stage: "claim" },
                fingerprint: ["app-jobs-claim-failed"],
            });
            expect(consoleError).toHaveBeenCalledTimes(1);
            const [, payload] = consoleError.mock.calls[0]!;
            expect((payload as { error: unknown }).error).toBe(reported);
        } finally {
            consoleError.mockRestore();
        }
    });
});

describe("a delivery is trusted for a row id and nothing else", () => {
    it("ignores every other field and runs the row the claim returns", async () => {
        const db = makeDb({ claimRows: [CLAIMED] });
        const forged = {
            dbJobId: ROW,
            kind: "account.delete",
            payload: { userId: "victim" },
        } as unknown as AppJobDelivery;
        await runAppJobDelivery(forged, db as never);
        expect(db.rpcCalls).toEqual([
            ["claim_db_job", { p_id: ROW, p_stale_seconds: 600 }],
        ]);
        // The row's own kind (unregistered here) decided what ran, not the
        // delivery's: the state machine failed it as an unknown kind.
        expect(db.updates[0]).toMatchObject({
            status: "failed",
            last_error: "unknown job kind: test.kind",
        });
    });

    it.each([
        ["no id", {}],
        ["a non-uuid id", { dbJobId: "../../etc" }],
        ["a number", { dbJobId: 42 }],
        ["a legacy payload", { documentId: "d", versionId: "v", userId: "u", storagePath: "k" }],
    ])("drops a delivery with %s without touching the database", async (_name, data) => {
        const db = makeDb({ claimRows: [CLAIMED] });
        await runAppJobDelivery(data as unknown as AppJobDelivery, db as never);
        expect(db.rpcCalls).toEqual([]);
        expect(db.updates).toEqual([]);
    });

    it("accepts only a uuid as the delivered id", () => {
        expect(deliveredJobId({ dbJobId: ROW })).toBe(ROW);
        expect(deliveredJobId({ dbJobId: "x" })).toBeNull();
        expect(deliveredJobId(null)).toBeNull();
    });
});

describe("retry redelivery", () => {
    it("redelivers a failed job at its backoff time instead of waiting for the poll", async () => {
        const db = makeDb({});
        await processClaimedJob(
            db as never,
            {
                "test.kind": async () => {
                    throw new Error("transient");
                },
            },
            { ...CLAIMED, attempts: 1, max_attempts: 3 },
        );
        expect(enqueueAppJobDelivery).toHaveBeenCalledWith(ROW, {
            delayMs: 30_000,
            attempt: 1,
            kind: "test.kind",
        });
    });

    it("gives a job deferred twice two deliveries, though its attempt stays the same", async () => {
        for (const delayMs of [5_000, 6_000]) {
            await processClaimedJob(
                makeDb({}) as never,
                {
                    "test.kind": async () => {
                        throw new DbJobDeferredError(new Date(Date.now() + delayMs).toISOString(), "wait");
                    },
                },
                { ...CLAIMED, attempts: 1 },
            );
        }
        const [first, second] = enqueueAppJobDelivery.mock.calls.map(([, opts]) => opts?.attempt);
        expect(first).toBeGreaterThan(1);
        expect(second).not.toBe(first);
    });
});
