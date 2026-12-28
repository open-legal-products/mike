import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, expect, it, describe } from "vitest";
import { startUserExport } from "../../application/exports/requestExport";
import type { Db } from "../../lib/supabase";

// An export and the deletion of its account, asked for at the same moment:
// either the deletion sees the export, or the export is refused. Runs against
// a real stack; see scripts/test-stack.sh.
const url = process.env.SUPABASE_TEST_URL;
const serviceKey = process.env.SUPABASE_TEST_SERVICE_ROLE_KEY;
const dbUrl = process.env.SUPABASE_TEST_DB_URL;

/** Run SQL as the database owner, in a session of its own. */
function sql(statement: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const child = spawn("psql", [dbUrl!, "-XAtq", "--set", "ON_ERROR_STOP=1", "-c", statement]);
        let out = "";
        child.stdout.on("data", (data) => (out += data));
        child.stderr.on("data", (data) => (out += data));
        child.on("close", (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(out))));
    });
}

describe.skipIf(!url || !serviceKey || !dbUrl)("exports of an account being deleted", () => {
    let admin: SupabaseClient;
    const users: string[] = [];

    async function person() {
        const email = `${randomUUID()}@export-deletion.test`;
        const { data, error } = await admin.auth.admin.createUser({ email, email_confirm: true });
        if (error) throw error;
        users.push(data.user.id);
        return { id: data.user.id, email };
    }
    const requestExport = (userId: string) =>
        startUserExport(admin as unknown as Db, {
            userId, type: "account", payload: { userId, type: "account" },
        });
    const refused = { ok: false, forbidden: true };

    beforeAll(() => {
        admin = createClient(url!, serviceKey!, { auth: { persistSession: false } });
    });
    afterAll(async () => {
        for (const id of users) {
            await admin.from("db_jobs").delete().eq("payload->>userId", id);
            await admin.auth.admin.deleteUser(id);
        }
    });

    it("are refused once the deletion is requested, and once the account is gone", async () => {
        const { id, email } = await person();
        expect(await requestExport(id)).toMatchObject({ ok: true });
        await admin.from("db_jobs").delete().eq("payload->>userId", id);

        const { error } = await admin.rpc("request_account_deletion", { p_user_id: id, p_user_email: email });
        expect(error).toBeNull();
        expect(await requestExport(id)).toMatchObject(refused);

        await admin.auth.admin.deleteUser(id);
        expect(await requestExport(id)).toMatchObject(refused);
    });

    it("are refused to an account without a profile only once its deletion is requested", async () => {
        const { id, email } = await person();
        await sql(`delete from public.user_profiles where user_id = '${id}'`);
        expect(await requestExport(id)).toMatchObject({ ok: true });
        await admin.from("db_jobs").delete().eq("payload->>userId", id);
        const { error } = await admin.rpc("request_account_deletion", { p_user_id: id, p_user_email: email });
        expect(error).toBeNull();
        expect(await requestExport(id)).toMatchObject(refused);
    });

    it("wait for a deletion request that has not committed yet", async () => {
        const { id, email } = await person();
        const deletion = sql(
            `begin; select public.request_account_deletion('${id}', '${email}'); select pg_sleep(1.5); commit;`,
        );
        await new Promise((resolve) => setTimeout(resolve, 500));
        expect(await requestExport(id)).toMatchObject(refused);
        await deletion;
    });

    it("are seen by a deletion requested while they are being queued", async () => {
        const { id, email } = await person();
        const queued = sql(
            `begin; insert into public.db_jobs (kind, payload) values ('export.build', '{"userId":"${id}"}'); select pg_sleep(1.5); commit;`,
        );
        await new Promise((resolve) => setTimeout(resolve, 500));
        const { error } = await admin.rpc("request_account_deletion", { p_user_id: id, p_user_email: email });
        expect(error).toBeNull();
        const { data } = await admin.from("db_jobs").select("id").eq("kind", "export.build").eq("payload->>userId", id);
        expect(data).toHaveLength(1);
        await queued;
    });
});
