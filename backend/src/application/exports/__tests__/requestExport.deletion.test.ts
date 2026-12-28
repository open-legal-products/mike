import { describe, expect, it } from "vitest";
import { scriptedDb } from "../../../__tests__/helpers/scriptedDb";
import { startUserExport } from "../requestExport";

describe("an export requested as the account is being deleted", () => {
    it.each([
        ["55000", { ok: false, forbidden: true, detail: "This account is being deleted." }],
        ["57014", { ok: false, error: expect.anything() }],
    ])("answers a database refusal with code %s as what it is", async (code, answer) => {
        const fake = scriptedDb([
            { table: "db_jobs", op: "insert", error: { code, message: "refused" } },
        ]);
        expect(
            await startUserExport(fake.db, {
                userId: "u1", type: "account", payload: { userId: "u1", type: "account" },
            }),
        ).toMatchObject(answer);
        fake.done();
    });
});
