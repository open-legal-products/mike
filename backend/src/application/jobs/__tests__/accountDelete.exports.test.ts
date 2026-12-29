import { beforeEach, describe, expect, it, vi } from "vitest";
import { scriptedDb } from "../../../__tests__/helpers/scriptedDb";
import type { AdminAuth } from "../../../lib/auth/types";
import { DbJobDeferredError, type DbJob } from "../../../lib/dbq/types";

const { deleteUserAccountData, deleteFile } = vi.hoisted(() => ({
    deleteUserAccountData: vi.fn(async () => {}),
    deleteFile: vi.fn(async (_key: string) => {}),
}));
vi.mock("../../accounts/dataCleanup", () => ({
    deleteUserAccountData,
    listOrgsBlockingAccountDeletion: async () => [],
}));
vi.mock("../../../lib/storage", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../../lib/storage")>()),
    deleteFile,
}));

import { handleAccountDelete } from "../accountDelete";

const job = { id: "job-1", kind: "account.delete", payload: { userId: "u1" }, status: "running", attempts: 1 } as unknown as DbJob;
const auth = { deleteUser: async () => ({ error: null }) } as unknown as AdminAuth;

beforeEach(() => {
    deleteUserAccountData.mockClear();
    deleteFile.mockClear();
});

describe("exports still being built when an account is deleted", () => {
    it("cancels them and comes back, erasing nothing until they have ended", async () => {
        const fake = scriptedDb([
            { table: "db_jobs", op: "delete" },
            { table: "db_jobs", data: [{ id: "export-1", payload: { userId: "u1", type: "account" } }] },
            { table: "db_jobs", op: "update" },
        ]);
        const before = Date.now();
        const deferred = await handleAccountDelete(fake.db, job, auth).catch((error) => error);
        expect(deferred).toBeInstanceOf(DbJobDeferredError);
        expect(Date.parse(deferred.runAt) - before).toBeLessThan(60_000);
        // One that failed after the first statement is pending again by now.
        expect(fake.calls[1].filters).toContainEqual(["in", "status", ["pending", "running"]]);
        expect(fake.calls[2].payload).toEqual({
            payload: { userId: "u1", type: "account", canceled: true },
        });
        expect(fake.calls[2].filters).toEqual(
            expect.arrayContaining([["eq", "id", "export-1"], ["in", "status", ["pending", "running"]]]),
        );
        expect(deleteUserAccountData).not.toHaveBeenCalled();
        fake.done();
    });

    it("deletes every part of an export that finished first", async () => {
        const fake = scriptedDb([
            { table: "db_jobs", op: "delete" },
            { table: "db_jobs", data: [] },
            { table: "db_jobs", data: [{ id: "export-1", result: { storage_path: "a.zip", parts: [{ storage_path: "a.zip" }, { storage_path: "b.zip" }] } }] },
            { table: "db_jobs", data: [] },
            { table: "db_jobs", op: "delete" },
            { table: "db_jobs", op: "delete" },
            { table: "db_jobs", op: "delete" },
        ]);
        await handleAccountDelete(fake.db, job, auth);
        expect(deleteFile.mock.calls.map(([key]) => key).sort()).toEqual(["a.zip", "b.zip"]);
        fake.done();
    });
});
