import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "../../../lib/supabase";

const { enqueueAppJobDelivery, reportError } = vi.hoisted(() => ({
    enqueueAppJobDelivery: vi.fn(),
    reportError: vi.fn(),
}));
vi.mock("../../../lib/queue/appJobsQueue", () => ({ enqueueAppJobDelivery }));
vi.mock("../../../lib/observability/sentry", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../../lib/observability/sentry")>()),
    reportError,
}));
vi.mock("../dataCleanup", () => ({
    deleteUserAccountData: vi.fn(async () => {}),
    listOrgsBlockingAccountDeletion: vi.fn(async () => []),
}));

import { deleteUserAccount } from "../deleteAccount";

const endSessions = vi.fn();
const deleteUser = vi.fn();
const rpc = vi.fn();
const db = { rpc } as unknown as Db;
const remove = () => deleteUserAccount(db, { deleteUser }, { endSessions }, "u1", "u1@test.local", "token");

beforeEach(() => {
    vi.stubEnv("QUEUE_DRIVER", "redis");
    vi.spyOn(console, "error").mockImplementation(() => {});
    rpc.mockReset().mockResolvedValue({ data: "job-1", error: null });
    endSessions.mockReset().mockResolvedValue({ error: null });
    enqueueAppJobDelivery.mockReset().mockResolvedValue(undefined);
    reportError.mockReset();
});
afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
});

describe("delivery of the account deletion job", () => {
    it("delivers the job the database created, once the sessions are revoked", async () => {
        expect(await remove()).toEqual({ ok: true });
        expect(enqueueAppJobDelivery).toHaveBeenCalledExactlyOnceWith("job-1", { delayMs: 0 });
        // The job deletes the account the revocation needs.
        expect(endSessions.mock.invocationCallOrder[0]).toBeLessThan(
            enqueueAppJobDelivery.mock.invocationCallOrder[0],
        );
    });

    it("leaves the job to the poller without Redis", async () => {
        vi.stubEnv("QUEUE_DRIVER", "postgres");
        expect(await remove()).toEqual({ ok: true });
        expect(enqueueAppJobDelivery).not.toHaveBeenCalled();
    });

    it("accepts the deletion although Redis did not take the delivery", async () => {
        enqueueAppJobDelivery.mockRejectedValue(new Error("Connection is closed."));
        expect(await remove()).toEqual({ ok: true });
        expect(reportError).toHaveBeenCalledWith(
            expect.objectContaining({ kind: "queue.enqueue_failed" }),
            expect.objectContaining({
                level: "warning",
                tags: expect.objectContaining({ job_kind: "account.delete" }),
            }),
        );
    });

    it("delivers nothing when the database refused the request", async () => {
        rpc.mockResolvedValue({ data: null, error: { code: "57014", message: "timeout" } });
        expect(await remove()).toMatchObject({ ok: false });
        expect(enqueueAppJobDelivery).not.toHaveBeenCalled();
    });
});
