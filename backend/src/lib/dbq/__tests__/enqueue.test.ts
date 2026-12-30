import { describe, it, expect, vi, beforeEach } from "vitest";

// Typed with the real deleteFile's signature so the recorded calls are a
// proper argument tuple rather than an untyped rest array.
const deleteFile = vi.fn<(key: string) => Promise<void>>(async () => {});
vi.mock("../../storage", () => ({
    deleteFile: (key: string) => deleteFile(key),
}));
const reportError = vi.hoisted(() => vi.fn());
vi.mock("../../observability/sentry", async (importOriginal) => {
    const actual =
        await importOriginal<typeof import("../../observability/sentry")>();
    reportError.mockImplementation(actual.reportError);
    return { ...actual, reportError };
});

// Redis is off unless a test turns it on; its delivery is a stub.
const redis = vi.hoisted(() => ({
    enabled: false,
    deliver: vi.fn(async (_id: string, _opts?: unknown) => {}),
}));
vi.mock("../driver", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../driver")>()),
    redisEnabled: () => redis.enabled,
}));
vi.mock("../../queue/appJobsQueue", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../queue/appJobsQueue")>()),
    enqueueAppJobDelivery: (id: string, opts?: unknown) => redis.deliver(id, opts),
}));

import { diagnosticErrorTags } from "../../observability/sentryPrivacy";
import {
    enqueueDbJob,
    enqueueStorageCleanup,
    liveDbJobDedupeKeys,
    liveDbJobExists,
} from "../enqueue";

// db double: rpc("enqueue_job", args) resolves `rpcResult`; every call's
// function and arguments are recorded.
function makeDb(opts: {
    rpcResult: { data: unknown; error: { code?: string; message: string } | null };
}) {
    const calls: { fn: string; args: Record<string, unknown> }[] = [];
    return {
        calls,
        rpc(fn: string, args: Record<string, unknown>) {
            calls.push({ fn, args });
            return Promise.resolve(opts.rpcResult);
        },
    };
}

const queued = (id: string, deduped = false) => ({
    data: [{ job_id: id, deduped }],
    error: null,
});

beforeEach(() => {
    deleteFile.mockClear();
    reportError.mockClear();
    redis.enabled = false;
    redis.deliver.mockReset();
});

describe("enqueueDbJob", () => {
    it("keeps the queued row when Redis refuses its delivery, and reports one named warning", async () => {
        redis.enabled = true;
        redis.deliver.mockRejectedValueOnce(
            Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
        );
        const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
        try {
            const db = makeDb({ rpcResult: queued("j-redis") });
            const out = await enqueueDbJob(db as never, {
                kind: "conversion.convert",
                payload: { documentId: "d" },
                dedupeKey: "convert_v_k",
            });
            // The row is the job: the poll backstop runs it.
            expect(out).toEqual({ id: "j-redis", deduped: false });
            expect(redis.deliver).toHaveBeenCalledTimes(1);
            expect(redis.deliver.mock.calls[0][0]).toBe("j-redis");
            expect(reportError).toHaveBeenCalledTimes(1);
            const [error, context] = reportError.mock.calls[0];
            expect(diagnosticErrorTags(error).error_kind).toBe("queue.enqueue_failed");
            expect(context).toEqual({
                level: "warning",
                tags: { component: "dbq", stage: "delivery", job_kind: "conversion.convert" },
            });
        } finally {
            consoleError.mockRestore();
        }
    });

    it("queues through enqueue_job and returns the new job's id", async () => {
        const db = makeDb({ rpcResult: queued("j1") });
        const out = await enqueueDbJob(db as never, {
            kind: "export.build",
            payload: { userId: "u" },
            dedupeKey: "export:u:account",
            maxAttempts: 3,
        });
        expect(out).toEqual({ id: "j1", deduped: false });
        // Never the table: db_jobs is closed to signed-in users.
        expect(db.calls).toEqual([
            {
                fn: "enqueue_job",
                args: {
                    p_kind: "export.build",
                    p_payload: { userId: "u" },
                    p_dedupe_key: "export:u:account",
                    p_max_attempts: 3,
                    p_run_at: null,
                },
            },
        ]);
    });

    it("passes the optional fields as nulls when the caller leaves them out", async () => {
        const db = makeDb({ rpcResult: queued("j2") });
        await enqueueDbJob(db as never, { kind: "audit.chat_turn", payload: {} });
        expect(db.calls[0].args).toEqual({
            p_kind: "audit.chat_turn",
            p_payload: {},
            p_dedupe_key: null,
            p_max_attempts: null,
            p_run_at: null,
        });
    });

    it("forwards a delayed start", async () => {
        const db = makeDb({ rpcResult: queued("j3") });
        const runAt = new Date(Date.now() + 60_000).toISOString();
        await enqueueDbJob(db as never, { kind: "x", payload: {}, runAt });
        expect(db.calls[0].args.p_run_at).toBe(runAt);
    });

    it("reports a deduplicated enqueue as success with the live job's id", async () => {
        const db = makeDb({ rpcResult: queued("live-1", true) });
        const out = await enqueueDbJob(db as never, {
            kind: "export.build",
            payload: {},
            dedupeKey: "export:u:account",
        });
        expect(out).toEqual({ id: "live-1", deduped: true });
    });

    it("reports a dedupe whose live job finished meanwhile with a null id", async () => {
        const db = makeDb({ rpcResult: { data: [{ job_id: null, deduped: true }], error: null } });
        const out = await enqueueDbJob(db as never, {
            kind: "export.build",
            payload: {},
            dedupeKey: "export:u:account",
        });
        expect(out).toEqual({ id: null, deduped: true });
    });

    // The thrown error names the kind and keeps PostgREST's answer as the
    // cause, so the caller that reports it gets the SQLSTATE as failure_code
    // instead of a bare "[dbq] enqueue ... failed" string.
    it("throws a dbq.enqueue_failed error carrying the PostgREST cause", async () => {
        const pgError = { code: "42501", message: "job not allowed: documentId" };
        const db = makeDb({ rpcResult: { data: null, error: pgError } });
        const thrown = await enqueueDbJob(db as never, {
            kind: "export.build",
            payload: {},
        }).catch((error: unknown) => error);
        expect(thrown).toMatchObject({
            message: expect.stringContaining("enqueue export.build failed"),
            cause: pgError,
        });
        expect(diagnosticErrorTags(thrown)).toEqual({
            error_kind: "dbq.enqueue_failed",
            failure_code: "42501",
        });
    });

    it("throws on real failures so callers can fall back", async () => {
        const db = makeDb({
            rpcResult: {
                data: null,
                error: { code: "XX000", message: "connection refused" },
            },
        });
        await expect(
            enqueueDbJob(db as never, { kind: "x", payload: {} }),
        ).rejects.toThrow(/connection refused/);
    });

    it("throws when the function answers with no row", async () => {
        const db = makeDb({ rpcResult: { data: [], error: null } });
        await expect(
            enqueueDbJob(db as never, { kind: "x", payload: {} }),
        ).rejects.toThrow(/enqueue x failed/);
    });
});

describe("job liveness", () => {
    it("asks live_db_job_keys once for the whole batch", async () => {
        const db = makeDb({ rpcResult: { data: ["a", "c"], error: null } });
        const live = await liveDbJobDedupeKeys(db as never, ["a", "b", "c"]);
        expect([...live].sort()).toEqual(["a", "c"]);
        expect(db.calls).toEqual([
            { fn: "live_db_job_keys", args: { p_dedupe_keys: ["a", "b", "c"] } },
        ]);
    });

    it("makes no call for an empty batch", async () => {
        const db = makeDb({ rpcResult: { data: [], error: null } });
        expect(await liveDbJobDedupeKeys(db as never, [])).toEqual(new Set());
        expect(db.calls).toHaveLength(0);
    });

    it("answers one key through the same function", async () => {
        const db = makeDb({ rpcResult: { data: ["k"], error: null } });
        expect(await liveDbJobExists(db as never, "k")).toBe(true);
        const none = makeDb({ rpcResult: { data: [], error: null } });
        expect(await liveDbJobExists(none as never, "k")).toBe(false);
    });

    it("throws when liveness cannot be answered", async () => {
        const db = makeDb({ rpcResult: { data: null, error: { code: "42501", message: "not allowed" } } });
        await expect(liveDbJobDedupeKeys(db as never, ["a"])).rejects.toMatchObject({ code: "42501" });
    });
});

describe("enqueueStorageCleanup", () => {
    it("is a no-op with nothing to clean", async () => {
        const db = makeDb({ rpcResult: queued("j") });
        await enqueueStorageCleanup(db as never, []);
        expect(db.calls).toHaveLength(0);
    });

    it("falls back to inline best-effort deletes when the enqueue fails", async () => {
        const db = makeDb({
            rpcResult: {
                data: null,
                error: { code: "XX000", message: "db down" },
            },
        });
        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        await enqueueStorageCleanup(db as never, ["a.pdf", "b.pdf"]);
        expect(deleteFile).toHaveBeenCalledTimes(2);

        // Losing the durable record is reported once, named: the enqueue
        // error is the object, the job it was for is on the tags, and the
        // console line carries the same object (no second bridge event).
        expect(reportError).toHaveBeenCalledOnce();
        const [reported, context] = reportError.mock.calls[0]!;
        expect(diagnosticErrorTags(reported)).toEqual({
            error_kind: "dbq.enqueue_failed",
        });
        expect(context).toMatchObject({
            tags: { component: "dbq", job_kind: "storage.cleanup" },
            extra: { keys: 2, prefixes: 0 },
        });
        expect(log).toHaveBeenCalledWith(expect.any(String), reported);
        // The storage keys never reach the report.
        expect(JSON.stringify(context)).not.toContain("a.pdf");
        log.mockRestore();
    });

    it("never throws even when the inline fallback also fails", async () => {
        deleteFile.mockRejectedValueOnce(new Error("storage down"));
        const db = makeDb({
            rpcResult: {
                data: null,
                error: { code: "XX000", message: "db down" },
            },
        });
        await expect(
            enqueueStorageCleanup(db as never, ["a.pdf"]),
        ).resolves.toBeUndefined();
        expect(deleteFile).toHaveBeenCalledTimes(1);
    });
});
