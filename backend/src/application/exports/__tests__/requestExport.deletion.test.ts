import { describe, expect, it } from "vitest";
import { scriptedDb } from "../../../__tests__/helpers/scriptedDb";
import { startUserExport } from "../requestExport";

const start = (db: Parameters<typeof startUserExport>[0]) =>
    startUserExport(db, { userId: "u1", type: "account", payload: { userId: "u1", type: "account" } });

describe("an export requested as the account is being deleted", () => {
    it("is taken back when the deletion was asked for before it was queued", async () => {
        const fake = scriptedDb([
            { table: "db_jobs", op: "insert", data: { id: "export-1" } },
            { table: "user_profiles", data: { account_deletion_requested_at: "2026-12-28T00:00:00Z" } },
            { table: "db_jobs", op: "delete" },
        ]);
        expect(await start(fake.db)).toMatchObject({ ok: false, forbidden: true });
        expect(fake.calls[2].filters).toEqual([["eq", "id", "export-1"]]);
        fake.done();
    });

    it("goes ahead for an account that stays", async () => {
        const fake = scriptedDb([
            { table: "db_jobs", op: "insert", data: { id: "export-1" } },
            { table: "user_profiles", data: { account_deletion_requested_at: null } },
        ]);
        expect(await start(fake.db)).toEqual({ ok: true, exportId: "export-1" });
        fake.done();
    });
});
