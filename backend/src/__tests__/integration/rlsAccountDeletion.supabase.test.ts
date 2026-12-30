import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { deleteUserAccount } from "../../application/accounts/deleteAccount";
import { handleAccountDelete } from "../../application/jobs/accountDelete";
import { createRequestAdminAuth } from "../../lib/auth/admin";
import { createRequestAuth } from "../../lib/auth/request";
import type { DbJob } from "../../lib/dbq/types";
import { createRlsStack, rlsStackAvailable, sql, type RlsStack, type RlsUser } from "../helpers/rlsStack";
import { stackDb, useStackForSignIn } from "../helpers/stack";

// An account deleted the way a deployment whose requests act as their user
// (DB_ACCESS_MODE=user) deletes one: the request asks, as the user and with
// nothing but the user's own session, and the worker does it. The two halves
// run here as each process runs them, against the stack's real sign-in, so
// that what the request leaves behind is what the worker needs to find: with
// the backend's own sign-in that includes the record of who asked, which the
// worker refuses to delete anything without.
const maybeDescribe = rlsStackAvailable ? describe : describe.skip;

maybeDescribe("account deletion where requests act as their user", () => {
    let stack: RlsStack;
    let doomed: RlsUser;
    let bystander: RlsUser;

    beforeAll(async () => {
        vi.stubEnv("DB_ACCESS_MODE", "user");
        useStackForSignIn();
        stack = createRlsStack();
        doomed = await stack.createUser("deletion-doomed");
        bystander = await stack.createUser("deletion-bystander");
        for (const user of [doomed, bystander]) {
            sql(`insert into public.user_profiles (user_id, email) values ('${user.id}', '${user.email}') on conflict (user_id) do nothing`);
            sql(`insert into public.projects (user_id, name) values ('${user.id}', 'Kept until the account goes')`);
        }
    }, 60_000);

    afterAll(async () => {
        vi.unstubAllEnvs();
        sql(`delete from public.db_jobs where kind = 'account.delete' and payload->>'userId' in ('${doomed?.id}', '${bystander?.id}')`);
        await stack?.cleanup();
    });

    it("is asked for by the request and carried out by the worker, to the account's removal", async () => {
        const asked = await deleteUserAccount(doomed.db, createRequestAdminAuth(), createRequestAuth(), doomed.id, doomed.email, doomed.token);
        expect(asked).toEqual({ ok: true });

        // The request deleted nothing itself: it has no rights to.
        expect(sql(`select count(*) from auth.users where id = '${doomed.id}'`)).toBe("1");
        expect(sql(`select account_deletion_requested_at is not null from public.user_profiles where user_id = '${doomed.id}'`)).toBe("t");
        // And its session is over, at the database.
        expect((await doomed.db.from("projects").select("id")).error).not.toBeNull();

        const admin = stackDb();
        const { data: jobs, error } = await admin
            .from("db_jobs")
            .select("*")
            .eq("kind", "account.delete")
            .eq("payload->>userId", doomed.id);
        expect(error).toBeNull();
        expect(jobs).toHaveLength(1);

        // The worker's half, with the worker's own account administration.
        await handleAccountDelete(admin, (jobs as DbJob[])[0]);

        expect(sql(`select count(*) from auth.users where id = '${doomed.id}'`)).toBe("0");
        expect(sql(`select count(*) from public.user_profiles where user_id = '${doomed.id}'`)).toBe("0");
        expect(sql(`select count(*) from public.projects where user_id = '${doomed.id}'`)).toBe("0");
        // Nobody else's went with it.
        expect(sql(`select count(*) from auth.users where id = '${bystander.id}'`)).toBe("1");
        expect(sql(`select count(*) from public.projects where user_id = '${bystander.id}'`)).toBe("1");
    }, 60_000);

    // Supabase Auth keeps no such record: there the queue is written only by
    // the function that checks who is asking.
    // Defined only there, not skipped elsewhere: the run of every suite on
    // every setup takes a skipped test for one that could not run.
    const builtinIt = process.env.AUTH_DRIVER === "builtin" ? it : () => undefined;
    builtinIt("does not delete for a job the account never asked for", async () => {
        // What anything able to write to the queue could leave there.
        const forged = sql(
            `insert into public.db_jobs (kind, payload, max_attempts) values ('account.delete', '{"userId":"${bystander.id}","userEmail":"${bystander.email}"}', 1) returning id`,
        ).split("\n")[0];
        const { data: jobs } = await stackDb().from("db_jobs").select("*").eq("id", forged);
        await expect(handleAccountDelete(stackDb(), (jobs as DbJob[])[0])).rejects.toThrow("not a deletion the account asked for");
        expect(sql(`select count(*) from auth.users where id = '${bystander.id}'`)).toBe("1");
    }, 60_000);
});
