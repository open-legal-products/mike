import { firstRow } from "../../lib/db/types";
import { randomUUID } from "node:crypto";
import { createRequestAdminAuth } from "../../lib/auth/admin";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
    createRlsStack,
    outcome,
    rlsStackAvailable,
    sql,
    type RlsStack,
    type RlsUser,
    asDb,
    addVerifiedFactor,
    secondFactorToken,
    userDbFor,
} from "../helpers/rlsStack";
import {
    findMissingUserEmails,
    findProfileUserByEmail,
    loadCreatorProfiles,
    loadProfileUsersByEmail,
} from "../../lib/userLookup";
import {
    getUserApiKeyStatus,
    getUserApiKeys,
    loadCourtListenerConnection,
    saveApiKeyFor,
    saveCourtListenerConnection,
    updateApiKeySettings,
    userKeyOwner,
} from "../../lib/providerCredentials/store";
import { setApiKeyEnabledFor } from "../../lib/providerCredentials/enabled";
import { recordStoredCredentialUse, resetRecordedStoredCredentialUse } from "../../lib/storedCredentials";
import { consumeAuthHandoff, issueAuthHandoff } from "../../lib/authHandoff";
import { getUserProfile, updateUserProfile, recordPasswordSet } from "../../modules/user/user.profile.operations";
import { setMfaOnLogin } from "../../modules/user/user.mfa";
import { saveResponseStyle } from "../../modules/user/user.responseStyle";
import { saveWebSearchSettings } from "../../modules/user/user.webSearch";

// Row-level security for the accounts domain (20261229_15_rls_accounts.sql):
// profiles and the lookups of other people, personal settings, provider keys,
// the CourtListener connector, quick actions, usage totals, the Word sign-in
// handoff and the CourtListener reference index. Runs against a real stack;
// see scripts/test-stack.sh.
const maybeDescribe = rlsStackAvailable ? describe : describe.skip;

const PERMISSION_DENIED = "42501";

const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;

maybeDescribe("accounts: row-level security and guarded functions", () => {
    let stack: RlsStack;
    let alice: RlsUser; // owns a project, a team organization and skills
    let bob: RlsUser; // a stranger
    let carol: RlsUser; // a member of alice's organization
    let dave: RlsUser; // granted on alice's project by address
    let uncon: RlsUser; // address granted on alice's project, never confirmed
    let eve: RlsUser; // has a verified second factor
    let doomed: RlsUser; // asks for their account to be deleted
    let orgId: string;
    let otherOrgId: string;
    let projectId: string;
    let aliceSkill: string;
    let bobSkill: string;
    let aliceNotAssistant: string;

    beforeAll(async () => {
        stack = createRlsStack();
        alice = await stack.createUser("alice");
        bob = await stack.createUser("bob");
        carol = await stack.createUser("carol");
        dave = await stack.createUser("dave");
        uncon = await stack.createUser("uncon", { confirmed: false });
        eve = await stack.createUser("eve");
        doomed = await stack.createUser("doomed");

        for (const [user, name] of [
            [alice, "Alice A"],
            [bob, "Bob B"],
            [carol, "Carol C"],
            [dave, "Dave D"],
            [uncon, "Uncon U"],
        ] as const) {
            sql(
                `update public.user_profiles set display_name = ${quote(name)}, profile_photo = 'data:image/png;base64,AAAA' where user_id = '${user.id}'`,
            );
        }

        orgId = sql(
            `insert into public.organizations (name, kind, created_by) values ('RLS accounts org', 'team', '${alice.id}') returning id`,
        );
        sql(
            `insert into public.org_members (org_id, user_id, role) values ('${orgId}', '${alice.id}', 'owner'), ('${orgId}', '${carol.id}', 'member')`,
        );
        otherOrgId = sql(
            `insert into public.organizations (name, kind, created_by) values ('RLS accounts other org', 'team', '${bob.id}') returning id`,
        );
        sql(
            `insert into public.org_members (org_id, user_id, role) values ('${otherOrgId}', '${bob.id}', 'owner')`,
        );
        projectId = sql(
            `insert into public.projects (user_id, name) values ('${alice.id}', 'RLS accounts project') returning id`,
        );
        sql(
            `insert into public.project_access_grants (project_id, email, role) values ('${projectId}', ${quote(dave.email)}, 'viewer'), ('${projectId}', ${quote(uncon.email)}, 'viewer')`,
        );
        aliceSkill = sql(
            `insert into public.skills (user_id, title, type) values ('${alice.id}', 'Alice assistant', 'assistant') returning id`,
        );
        bobSkill = sql(
            `insert into public.skills (user_id, title, type) values ('${bob.id}', 'Bob assistant', 'assistant') returning id`,
        );
        aliceNotAssistant = sql(
            `insert into public.skills (user_id, title, type) values ('${alice.id}', 'Alice tabular', 'tabular') returning id`,
        );
        addVerifiedFactor(eve);
    });

    afterAll(async () => {
        sql(`delete from public.db_jobs where dedupe_key like 'account.delete:%' and payload->>'userId' in ('${doomed.id}', '${alice.id}')`);
        sql(`delete from public.organizations where id in ('${orgId}', '${otherOrgId}')`);
        sql(`delete from public.courtlistener_citation_index where id between 990000001 and 990000003`);
        sql(`delete from public.courtlistener_opinion_cluster_index where id between 990000001 and 990000003`);
        await stack.cleanup();
    });

    // -----------------------------------------------------------------------
    // The gate
    // -----------------------------------------------------------------------

    it("refuses a user's own token without the gate header, for a table and a function", async () => {
        expect((await outcome(alice.direct.from("user_profiles").select("user_id"))).errorCode).toBe(PERMISSION_DENIED);
        expect((await outcome(alice.direct.from("quick_actions").select("id"))).errorCode).toBe(PERMISSION_DENIED);
        expect((await alice.direct.rpc("lookup_profiles_by_ids", { p_user_ids: [bob.id] })).error?.code).toBe(PERMISSION_DENIED);
        expect((await alice.direct.rpc("user_api_key_rows", { p_user_id: alice.id })).error?.code).toBe(PERMISSION_DENIED);
    });

    // -----------------------------------------------------------------------
    // user_profiles
    // -----------------------------------------------------------------------

    describe("user_profiles", () => {
        it("reads only the caller's own row", async () => {
            const all = await alice.db.from("user_profiles").select("user_id, email, account_deletion_requested_at, mfa_on_login");
            expect(all.error).toBeNull();
            expect(all.data).toEqual([
                { user_id: alice.id, email: alice.email, account_deletion_requested_at: null, mfa_on_login: false },
            ]);
            expect((await outcome(alice.db.from("user_profiles").select("user_id").eq("user_id", bob.id))).rows).toBe(0);
            expect((await outcome(alice.db.from("user_profiles").select("email").eq("email", bob.email))).rows).toBe(0);
        });

        it("writes the caller's preference columns", async () => {
            const result = await alice.db
                .from("user_profiles")
                .update({ display_name: "Alice Updated", custom_instructions: "be brief", dark_mode: true, updated_at: new Date().toISOString() })
                .eq("user_id", alice.id)
                .select("display_name");
            expect(result.error).toBeNull();
            expect(result.data).toEqual([{ display_name: "Alice Updated" }]);
            expect(sql(`select display_name || '|' || custom_instructions || '|' || dark_mode from public.user_profiles where user_id = '${alice.id}'`)).toBe("Alice Updated|be brief|true");
            sql(`update public.user_profiles set display_name = 'Alice A', custom_instructions = '', dark_mode = false where user_id = '${alice.id}'`);
        });

        it("refuses every server-owned column", async () => {
            const before = sql(`select row_to_json(p)::text from public.user_profiles p where user_id = '${alice.id}'`);
            const attempts: Record<string, unknown>[] = [
                { email: bob.email },
                { account_deletion_requested_at: null },
                { mfa_on_login: false },
                { tier: "Enterprise" },
                { message_credits_used: 0 },
                { credits_reset_date: new Date().toISOString() },
                { password_set_at: new Date().toISOString() },
                { response_style: { tone: "x" } },
                { web_search: { backend: "x" } },
                { user_id: bob.id },
                { id: randomUUID() },
                { created_at: new Date().toISOString() },
            ];
            for (const patch of attempts) {
                const result = await outcome(alice.db.from("user_profiles").update(patch).eq("user_id", alice.id));
                expect(result.errorCode, JSON.stringify(patch)).toBe(PERMISSION_DENIED);
            }
            expect(sql(`select row_to_json(p)::text from public.user_profiles p where user_id = '${alice.id}'`)).toBe(before);
        });

        it("cannot change another user's row", async () => {
            const result = await outcome(
                alice.db.from("user_profiles").update({ display_name: "hijacked" }).eq("user_id", bob.id).select("user_id"),
            );
            expect(result.rows).toBe(0);
            expect(sql(`select display_name from public.user_profiles where user_id = '${bob.id}'`)).toBe("Bob B");
        });

        it("inserts only the caller's own row, with nothing but its id", async () => {
            expect((await outcome(alice.db.from("user_profiles").insert({ user_id: bob.id }))).errorCode).toBe(PERMISSION_DENIED);
            expect((await outcome(alice.db.from("user_profiles").insert({ user_id: alice.id, email: "x@y.z" }))).errorCode).toBe(PERMISSION_DENIED);
            expect((await outcome(alice.db.from("user_profiles").insert({ user_id: alice.id, tier: "Enterprise" }))).errorCode).toBe(PERMISSION_DENIED);
            // ensureProfileRow: an existing row is left alone.
            const ensured = await alice.db.from("user_profiles").upsert({ user_id: alice.id }, { onConflict: "user_id", ignoreDuplicates: true });
            expect(ensured.error).toBeNull();
            // A missing row is created by its owner, address-less until synced.
            sql(`delete from public.user_profiles where user_id = '${doomed.id}'`);
            const created = await doomed.db.from("user_profiles").upsert({ user_id: doomed.id }, { onConflict: "user_id", ignoreDuplicates: true });
            expect(created.error).toBeNull();
            expect(sql(`select coalesce(email, 'null') from public.user_profiles where user_id = '${doomed.id}'`)).toBe("null");
        });

        it("never deletes a profile", async () => {
            expect((await outcome(alice.db.from("user_profiles").delete().eq("user_id", alice.id))).errorCode).toBe(PERMISSION_DENIED);
            expect(sql(`select count(*) from public.user_profiles where user_id = '${alice.id}'`)).toBe("1");
        });

        it("shows the deletion fence to its owner only through the session-state call, and keeps it out of their reach", async () => {
            sql(`update public.user_profiles set account_deletion_requested_at = now() where user_id = '${bob.id}'`);
            try {
                // The request gate refuses the account everything else (20261229_11).
                const read = await bob.db.from("user_profiles").select("account_deletion_requested_at").eq("user_id", bob.id).maybeSingle();
                expect(read.error?.message).toBe("account_deletion_pending");
                const state = await bob.db.rpc("auth_session_state");
                expect(state.error).toBeNull();
                expect(state.data?.[0]?.account_deletion_requested_at).not.toBeNull();
                expect((await outcome(bob.db.from("user_profiles").update({ account_deletion_requested_at: null }).eq("user_id", bob.id))).errorCode).toBe(PERMISSION_DENIED);
                expect(sql(`select account_deletion_requested_at is not null from public.user_profiles where user_id = '${bob.id}'`)).toBe("t");
            } finally {
                sql(`update public.user_profiles set account_deletion_requested_at = null where user_id = '${bob.id}'`);
            }
            // Without the fence the column is still not theirs to write.
            expect((await outcome(bob.db.from("user_profiles").update({ account_deletion_requested_at: null }).eq("user_id", bob.id))).errorCode).toBe(PERMISSION_DENIED);
        });
    });

    describe("sync_own_profile_email", () => {
        it("copies the caller's own address from auth.users, creating the row if missing", async () => {
            sql(`update public.user_profiles set email = 'stale@test.local' where user_id = '${alice.id}'`);
            expect((await alice.db.rpc("sync_own_profile_email")).error).toBeNull();
            expect(sql(`select email from public.user_profiles where user_id = '${alice.id}'`)).toBe(alice.email);

            sql(`delete from public.user_profiles where user_id = '${doomed.id}'`);
            expect((await doomed.db.rpc("sync_own_profile_email")).error).toBeNull();
            expect(sql(`select email from public.user_profiles where user_id = '${doomed.id}'`)).toBe(doomed.email);
        });

        it("takes no argument that could name somebody else", async () => {
            const result = await alice.db.rpc("sync_own_profile_email", { p_user_id: bob.id } as never);
            expect(result.error).not.toBeNull();
            expect(sql(`select email from public.user_profiles where user_id = '${bob.id}'`)).toBe(bob.email);
        });
    });

    // -----------------------------------------------------------------------
    // Looking other people up
    // -----------------------------------------------------------------------

    describe("profile lookups", () => {
        type Row = { user_id: string; display_name: string | null; email: string | null; profile_photo: string | null };
        const byIds = async (caller: RlsUser, ids: string[]) => {
            const { data, error } = await caller.db.rpc("lookup_profiles_by_ids", { p_user_ids: ids });
            expect(error).toBeNull();
            return new Map(((data ?? []) as Row[]).map((row) => [row.user_id, row]));
        };

        it("gives a name for any exact id, and an address and photo only to related people", async () => {
            const seen = await byIds(alice, [carol.id, dave.id, bob.id, uncon.id, alice.id]);
            expect(seen.get(carol.id)).toMatchObject({ display_name: "Carol C", email: carol.email }); // same organization
            expect(seen.get(dave.id)).toMatchObject({ display_name: "Dave D", email: dave.email }); // grantee on her project
            expect(seen.get(uncon.id)).toMatchObject({ email: uncon.email }); // she granted that address
            expect(seen.get(alice.id)).toMatchObject({ email: alice.email });
            expect(seen.get(bob.id)).toEqual({ user_id: bob.id, display_name: "Bob B", email: null, profile_photo: null });
            expect(seen.get(carol.id)?.profile_photo).toBe("data:image/png;base64,AAAA");

            expect((await byIds(dave, [alice.id])).get(alice.id)?.email).toBe(alice.email); // owner of a project he can see
            expect((await byIds(bob, [alice.id, carol.id])).get(alice.id)?.email).toBeNull();
            expect((await byIds(bob, [carol.id])).get(carol.id)?.profile_photo).toBeNull();
        });

        it("gives an unconfirmed address nothing through a grant to it", async () => {
            const seen = await byIds(uncon, [alice.id]);
            expect(seen.get(alice.id)).toMatchObject({ email: null, profile_photo: null });
        });

        it("forgets a relation the moment it ends", async () => {
            const tempOrg = sql(`insert into public.organizations (name, kind, created_by) values ('RLS temp', 'team', '${bob.id}') returning id`);
            sql(`insert into public.org_members (org_id, user_id, role) values ('${tempOrg}', '${bob.id}', 'owner'), ('${tempOrg}', '${dave.id}', 'member')`);
            expect((await byIds(bob, [dave.id])).get(dave.id)?.email).toBe(dave.email);
            sql(`delete from public.org_members where org_id = '${tempOrg}' and user_id = '${dave.id}'`);
            expect((await byIds(bob, [dave.id])).get(dave.id)?.email).toBeNull();
            // A deleted organization relates nobody either.
            sql(`insert into public.org_members (org_id, user_id, role) values ('${tempOrg}', '${dave.id}', 'member')`);
            sql(`update public.organizations set deleted_at = now(), purge_after = now() + interval '30 days' where id = '${tempOrg}'`);
            expect((await byIds(bob, [dave.id])).get(dave.id)?.email).toBeNull();
            sql(`delete from public.organizations where id = '${tempOrg}'`);
        });

        it("finds an exact address and nothing else", async () => {
            const call = (emails: string[]) => bob.db.rpc("lookup_profiles_by_emails", { p_emails: emails });
            const found = await call([alice.email.toUpperCase(), "nobody@test.local"]);
            expect(found.error).toBeNull();
            expect(found.data).toEqual([{ user_id: alice.id, email: alice.email, display_name: "Alice A", profile_photo: null }]);
            for (const pattern of ["%", "%@test.local", "*", ""]) {
                const none = await call([pattern]);
                expect(none.error).toBeNull();
                expect(none.data).toEqual([]);
            }
            // A related caller also gets the photo.
            const related = await alice.db.rpc("lookup_profiles_by_emails", { p_emails: [carol.email] });
            expect(related.data).toEqual([{ user_id: carol.id, email: carol.email, display_name: "Carol C", profile_photo: "data:image/png;base64,AAAA" }]);
        });

        it("bounds each call", async () => {
            const ids = Array.from({ length: 201 }, () => randomUUID());
            expect((await bob.db.rpc("lookup_profiles_by_ids", { p_user_ids: ids })).error?.code).toBe("22023");
            const emails = ids.map((id) => `${id}@test.local`);
            expect((await bob.db.rpc("lookup_profiles_by_emails", { p_emails: emails })).error?.code).toBe("22023");
            expect((await bob.db.rpc("lookup_profiles_by_ids", { p_user_ids: [] })).data).toEqual([]);
        });

        it("gives the secret key everything, as before", async () => {
            const { data, error } = await stack.admin.rpc("lookup_profiles_by_ids", { p_user_ids: [bob.id] });
            expect(error).toBeNull();
            expect(data).toEqual([{ user_id: bob.id, display_name: "Bob B", email: bob.email, profile_photo: "data:image/png;base64,AAAA" }]);
        });

        it("leaves the photo out when it is not asked for, for a user and for the secret key", async () => {
            // carol is related to alice, who would otherwise get her photo.
            const byIds = await alice.db.rpc("lookup_profiles_by_ids", { p_user_ids: [carol.id], p_with_photo: false });
            expect(byIds.data).toEqual([{ user_id: carol.id, display_name: "Carol C", email: carol.email, profile_photo: null }]);
            const byEmails = await alice.db.rpc("lookup_profiles_by_emails", { p_emails: [carol.email], p_with_photo: false });
            expect(byEmails.data).toEqual([{ user_id: carol.id, email: carol.email, display_name: "Carol C", profile_photo: null }]);
            for (const [fn, args] of [
                ["lookup_profiles_by_ids", { p_user_ids: [bob.id] }],
                ["lookup_profiles_by_emails", { p_emails: [bob.email] }],
            ] as const) {
                const trusted = await stack.admin.rpc(fn, { ...args, p_with_photo: false });
                expect(trusted.error, fn).toBeNull();
                expect(trusted.data, fn).toEqual([expect.objectContaining({ user_id: bob.id, email: bob.email, profile_photo: null })]);
            }
            // The limits and the caller check are the same either way.
            expect((await alice.direct.rpc("lookup_profiles_by_ids", { p_user_ids: [bob.id], p_with_photo: false })).error?.code).toBe(PERMISSION_DENIED);
        });
    });

    // -----------------------------------------------------------------------
    // Guarded profile functions
    // -----------------------------------------------------------------------

    describe("profile functions", () => {
        it("resets credits only when due, and only the caller's", async () => {
            sql(`update public.user_profiles set message_credits_used = 7, credits_reset_date = now() + interval '1 day' where user_id = '${alice.id}'`);
            expect((await alice.db.rpc("reset_own_message_credits", { p_user_id: alice.id })).error).toBeNull();
            expect(sql(`select message_credits_used from public.user_profiles where user_id = '${alice.id}'`)).toBe("7");
            sql(`update public.user_profiles set credits_reset_date = now() - interval '1 day' where user_id = '${alice.id}'`);
            expect((await alice.db.rpc("reset_own_message_credits", { p_user_id: alice.id })).error).toBeNull();
            expect(sql(`select message_credits_used || '|' || (credits_reset_date > now()) from public.user_profiles where user_id = '${alice.id}'`)).toBe("0|true");

            sql(`update public.user_profiles set message_credits_used = 3, credits_reset_date = now() - interval '1 day' where user_id = '${bob.id}'`);
            expect((await alice.db.rpc("reset_own_message_credits", { p_user_id: bob.id })).error?.code).toBe(PERMISSION_DENIED);
            expect(sql(`select message_credits_used from public.user_profiles where user_id = '${bob.id}'`)).toBe("3");
        });

        it("merges response style and web search into the caller's row only", async () => {
            const style = await alice.db.rpc("merge_user_response_style", { p_user_id: alice.id, p_patch: { tone: "formal" } });
            expect(style.error).toBeNull();
            expect(style.data).toEqual({ tone: "formal" });
            const search = await alice.db.rpc("merge_user_web_search", { p_user_id: alice.id, p_patch: { backend: "brave" } });
            expect(search.error).toBeNull();
            expect(sql(`select web_search::text from public.user_profiles where user_id = '${alice.id}'`)).toBe('{"backend": "brave"}');

            for (const fn of ["merge_user_response_style", "merge_user_web_search"]) {
                expect((await alice.db.rpc(fn, { p_user_id: bob.id, p_patch: { tone: "x" } })).error?.code).toBe(PERMISSION_DENIED);
            }
            expect(sql(`select response_style::text || web_search::text from public.user_profiles where user_id = '${bob.id}'`)).toBe("{}{}");
        });

        it("records password capability from auth.users for the caller only", async () => {
            const own = await alice.db.rpc("sync_user_password_set", { p_user_id: alice.id });
            expect(own.error).toBeNull();
            expect(own.data).not.toBeNull();
            sql(`update public.user_profiles set password_set_at = null where user_id = '${bob.id}'`);
            expect((await alice.db.rpc("sync_user_password_set", { p_user_id: bob.id })).error?.code).toBe(PERMISSION_DENIED);
            expect(sql(`select password_set_at is null from public.user_profiles where user_id = '${bob.id}'`)).toBe("t");
        });

        it("turns login MFA on only with a verified factor and only with it used", async () => {
            // No factor: refused (false), nothing written.
            const none = await alice.db.rpc("set_own_mfa_on_login", { p_user_id: alice.id, p_enabled: true });
            expect(none.error).toBeNull();
            expect(none.data).toBe(false);
            expect(sql(`select mfa_on_login from public.user_profiles where user_id = '${alice.id}'`)).toBe("f");

            // A factor, but a session that did not use it.
            const aal1 = eve.db;
            expect((await aal1.rpc("set_own_mfa_on_login", { p_user_id: eve.id, p_enabled: true })).error?.code).toBe(PERMISSION_DENIED);
            expect((await eve.db.rpc("set_own_mfa_on_login", { p_user_id: eve.id, p_enabled: false })).error?.code).toBe(PERMISSION_DENIED);

            const used = await secondFactorToken(eve);
            if (!used) throw new Error("this stack cannot make a session that used its second factor");
            const aal2 = userDbFor(used);
            const on = await aal2.rpc("set_own_mfa_on_login", { p_user_id: eve.id, p_enabled: true });
            expect(on.error).toBeNull();
            expect(on.data).toBe(true);
            expect(sql(`select mfa_on_login from public.user_profiles where user_id = '${eve.id}'`)).toBe("t");
            // Turning it off with the factor unused is refused.
            expect((await aal1.rpc("set_own_mfa_on_login", { p_user_id: eve.id, p_enabled: false })).error?.code).toBe(PERMISSION_DENIED);
            expect(sql(`select mfa_on_login from public.user_profiles where user_id = '${eve.id}'`)).toBe("t");

            expect((await alice.db.rpc("set_own_mfa_on_login", { p_user_id: eve.id, p_enabled: false })).error?.code).toBe(PERMISSION_DENIED);
            expect(sql(`select mfa_on_login from public.user_profiles where user_id = '${eve.id}'`)).toBe("t");
        });

        it("queues the caller's own account deletion, with their own confirmed address", async () => {
            expect((await alice.db.rpc("request_account_deletion", { p_user_id: bob.id, p_user_email: bob.email })).error?.code).toBe(PERMISSION_DENIED);
            expect((await alice.db.rpc("request_account_deletion", { p_user_id: alice.id, p_user_email: bob.email })).error?.code).toBe(PERMISSION_DENIED);
            expect((await eve.db.rpc("request_account_deletion", { p_user_id: eve.id, p_user_email: eve.email })).error?.code).toBe(PERMISSION_DENIED);
            expect(sql(`select count(*) from public.user_profiles where account_deletion_requested_at is not null and user_id in ('${alice.id}', '${bob.id}', '${eve.id}')`)).toBe("0");
            expect(sql(`select count(*) from public.db_jobs where kind = 'account.delete' and payload->>'userId' in ('${alice.id}', '${bob.id}', '${eve.id}')`)).toBe("0");

            sql(`insert into public.user_profiles (user_id, email) values ('${doomed.id}', ${quote(doomed.email)}) on conflict (user_id) do nothing`);
            const queued = await doomed.db.rpc("request_account_deletion", { p_user_id: doomed.id, p_user_email: doomed.email });
            expect(queued.error).toBeNull();
            expect(sql(`select payload->>'userEmail' from public.db_jobs where id = '${queued.data}'`)).toBe(doomed.email);
            expect(sql(`select account_deletion_requested_at is not null from public.user_profiles where user_id = '${doomed.id}'`)).toBe("t");
        });

        it("closes the auth.users trigger functions to direct calls", async () => {
            expect((await alice.db.rpc("handle_new_user")).error).not.toBeNull();
            expect(sql("select has_function_privilege('authenticated', 'public.handle_new_user()', 'execute')")).toBe("f");
            expect(sql("select has_function_privilege('authenticated', 'public.handle_user_email_updated()', 'execute')")).toBe("f");
        });
    });

    // -----------------------------------------------------------------------
    // user_router_models
    // -----------------------------------------------------------------------

    describe("user_router_models", () => {
        it("is read by its owner and replaced only through the function", async () => {
            expect((await alice.db.rpc("replace_user_router_models", { target_user_id: alice.id, target_router: "openrouter", target_model_ids: ["a/one", "b/two"] })).error).toBeNull();
            sql(`insert into public.user_router_models (user_id, router, model_id) values ('${bob.id}', 'openrouter', 'bob/model')`);

            const mine = await alice.db.from("user_router_models").select("user_id, model_id").order("sort_order");
            expect(mine.data).toEqual([
                { user_id: alice.id, model_id: "a/one" },
                { user_id: alice.id, model_id: "b/two" },
            ]);
            expect((await outcome(alice.db.from("user_router_models").select("id").eq("user_id", bob.id))).rows).toBe(0);

            expect((await outcome(alice.db.from("user_router_models").insert({ user_id: alice.id, router: "openrouter", model_id: "c/three" }))).errorCode).toBe(PERMISSION_DENIED);
            expect((await outcome(alice.db.from("user_router_models").update({ model_id: "z/z" }).eq("user_id", alice.id))).errorCode).toBe(PERMISSION_DENIED);
            expect((await outcome(alice.db.from("user_router_models").delete().eq("user_id", alice.id))).errorCode).toBe(PERMISSION_DENIED);

            expect((await alice.db.rpc("replace_user_router_models", { target_user_id: bob.id, target_router: "openrouter", target_model_ids: [] })).error?.code).toBe(PERMISSION_DENIED);
            expect(sql(`select string_agg(model_id, ',' order by sort_order) from public.user_router_models where user_id = '${bob.id}'`)).toBe("bob/model");
            expect(sql(`select string_agg(model_id, ',' order by sort_order) from public.user_router_models where user_id = '${alice.id}'`)).toBe("a/one,b/two");
        });
    });

    // -----------------------------------------------------------------------
    // quick_actions
    // -----------------------------------------------------------------------

    describe("quick_actions", () => {
        let bobAction: string;

        beforeAll(() => {
            bobAction = sql(`insert into public.quick_actions (user_id, skill_id, name) values ('${bob.id}', '${bobSkill}', 'Bob action') returning id`);
        });

        it("creates an action on an assistant skill the caller can use, for the caller only", async () => {
            const created = await alice.db.from("quick_actions").insert({ user_id: alice.id, skill_id: aliceSkill, name: "Mine", surface: "app" }).select("id, user_id").single();
            expect(created.error).toBeNull();
            expect(sql(`select user_id from public.quick_actions where id = '${created.data!.id}'`)).toBe(alice.id);

            const refused: Record<string, unknown>[] = [
                { user_id: bob.id, skill_id: aliceSkill, name: "For Bob" },
                { user_id: alice.id, skill_id: bobSkill, name: "Bob's skill" },
                { user_id: alice.id, skill_id: aliceNotAssistant, name: "Not an assistant" },
                { user_id: alice.id, skill_id: aliceSkill, name: "With id", id: randomUUID() },
                { user_id: alice.id, skill_id: aliceSkill, name: "Backdated", created_at: "2000-01-01T00:00:00Z" },
            ];
            for (const row of refused) {
                expect((await outcome(alice.db.from("quick_actions").insert(row))).errorCode, JSON.stringify(row)).toBe(PERMISSION_DENIED);
            }
            expect(sql(`select count(*) from public.quick_actions where user_id = '${alice.id}'`)).toBe("1");
            expect(sql(`select count(*) from public.quick_actions where user_id = '${bob.id}'`)).toBe("1");
        });

        it("lists only the caller's actions", async () => {
            const all = await alice.db.from("quick_actions").select("user_id");
            expect(all.data?.length).toBe(1);
            expect(all.data?.every((row) => row.user_id === alice.id)).toBe(true);
            expect((await outcome(alice.db.from("quick_actions").select("id").eq("id", bobAction))).rows).toBe(0);
        });

        it("updates the caller's actions without moving them to anyone or any unusable skill", async () => {
            const mine = sql(`select id from public.quick_actions where user_id = '${alice.id}' limit 1`);
            const ok = await alice.db.from("quick_actions").update({ name: "Renamed", sort_order: 3 }).eq("id", mine).select("name");
            expect(ok.data).toEqual([{ name: "Renamed" }]);

            expect((await outcome(alice.db.from("quick_actions").update({ user_id: bob.id }).eq("id", mine))).errorCode).toBe(PERMISSION_DENIED);
            expect((await outcome(alice.db.from("quick_actions").update({ skill_id: bobSkill }).eq("id", mine))).errorCode).toBe(PERMISSION_DENIED);
            expect((await outcome(alice.db.from("quick_actions").update({ skill_id: aliceNotAssistant }).eq("id", mine))).errorCode).toBe(PERMISSION_DENIED);
            expect((await outcome(alice.db.from("quick_actions").update({ name: "hijacked" }).eq("id", bobAction).select("id"))).rows).toBe(0);
            expect(sql(`select user_id || '|' || skill_id || '|' || name from public.quick_actions where id = '${mine}'`)).toBe(`${alice.id}|${aliceSkill}|Renamed`);
            expect(sql(`select name from public.quick_actions where id = '${bobAction}'`)).toBe("Bob action");
        });

        it("deletes only the caller's actions", async () => {
            expect((await outcome(alice.db.from("quick_actions").delete().eq("id", bobAction).select("id"))).rows).toBe(0);
            expect(sql(`select count(*) from public.quick_actions where id = '${bobAction}'`)).toBe("1");
            const mine = sql(`select id from public.quick_actions where user_id = '${alice.id}' limit 1`);
            expect((await outcome(alice.db.from("quick_actions").delete().eq("id", mine).select("id"))).rows).toBe(1);
            expect(sql(`select count(*) from public.quick_actions where id = '${mine}'`)).toBe("0");
        });

        it("loses an action's skill with the share that made it usable", async () => {
            const shared = sql(`insert into public.skills (user_id, title, type) values ('${bob.id}', 'Shared', 'assistant') returning id`);
            sql(`insert into public.skill_shares (skill_id, shared_by_user_id, shared_with_email, role) values ('${shared}', '${bob.id}', ${quote(alice.email)}, 'viewer')`);
            const created = await alice.db.from("quick_actions").insert({ user_id: alice.id, skill_id: shared, name: "Shared" }).select("id").single();
            expect(created.error).toBeNull();
            sql(`delete from public.skill_shares where skill_id = '${shared}'`);
            expect((await outcome(alice.db.from("quick_actions").insert({ user_id: alice.id, skill_id: shared, name: "Again" }))).errorCode).toBe(PERMISSION_DENIED);
            sql(`delete from public.skills where id = '${shared}'`);
        });
    });

    // -----------------------------------------------------------------------
    // Usage totals
    // -----------------------------------------------------------------------

    describe("api_key_usage_daily", () => {
        beforeAll(() => {
            const row = (user: string, org: string | null, model: string) =>
                `('${user}', ${org ? `'${org}'` : "null"}, current_date, '${model}', 'openai', 'user', 'chat', 1, 10, 10, 0, 0)`;
            sql(
                `insert into public.api_key_usage_daily (user_id, org_id, day, model, provider, key_source, surface, requests, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens) values ${[
                    row(alice.id, null, "alice-personal"),
                    row(alice.id, orgId, "alice-org"),
                    row(carol.id, orgId, "carol-org"),
                    row(carol.id, null, "carol-personal"),
                    row(bob.id, null, "bob-personal"),
                    row(bob.id, otherOrgId, "bob-org"),
                    row(alice.id, otherOrgId, "alice-in-bobs-org"),
                ].join(", ")}`,
            );
        });

        const models = async (user: RlsUser) => {
            const { data, error } = await user.db.from("api_key_usage_daily").select("model");
            expect(error).toBeNull();
            return (data ?? []).map((row) => row.model).sort();
        };

        it("shows own usage, and everyone's in an organization the caller administers", async () => {
            expect(await models(alice)).toEqual(["alice-org", "alice-personal", "carol-org"]);
            expect(await models(carol)).toEqual(["carol-org", "carol-personal"]);
            expect(await models(bob)).toEqual(["alice-in-bobs-org", "bob-org", "bob-personal"]);
            expect(await models(dave)).toEqual([]);
        });

        it("drops a member's view of an organization they leave", async () => {
            sql(`delete from public.org_members where org_id = '${orgId}' and user_id = '${carol.id}'`);
            expect(await models(carol)).toEqual(["carol-personal"]);
            expect(await models(alice)).toEqual(["alice-org", "alice-personal", "carol-org"]);
            sql(`insert into public.org_members (org_id, user_id, role) values ('${orgId}', '${carol.id}', 'member')`);
        });

        it("cannot be written by a user, directly or through the recorder", async () => {
            const row = { user_id: alice.id, day: "2026-01-01", model: "forged", provider: "openai", key_source: "user", surface: "chat", requests: 1 };
            expect((await outcome(alice.db.from("api_key_usage_daily").insert(row))).errorCode).toBe(PERMISSION_DENIED);
            expect((await outcome(alice.db.from("api_key_usage_daily").update({ requests: 0 }).eq("user_id", alice.id))).errorCode).toBe(PERMISSION_DENIED);
            expect((await outcome(alice.db.from("api_key_usage_daily").delete().eq("user_id", alice.id))).errorCode).toBe(PERMISSION_DENIED);
            const recorded = await alice.db.rpc("record_api_key_usage", { p_batch_id: randomUUID(), p_rows: [row] });
            expect(recorded.error?.code).toBe(PERMISSION_DENIED);
            expect(sql(`select count(*) from public.api_key_usage_daily where model = 'forged'`)).toBe("0");
        });
    });

    // -----------------------------------------------------------------------
    // CourtListener reference index
    // -----------------------------------------------------------------------

    describe("courtlistener reference index", () => {
        it("is readable and never writable", async () => {
            sql(`insert into public.courtlistener_opinion_cluster_index (id, case_name) values (990000001, 'RLS v. Test') on conflict do nothing`);
            sql(`insert into public.courtlistener_citation_index (id, volume, reporter, page, cluster_id) values (990000001, '1', 'RLS', '1', 990000001) on conflict do nothing`);
            for (const table of ["courtlistener_citation_index", "courtlistener_opinion_cluster_index"]) {
                expect((await outcome(alice.db.from(table).select("id").eq("id", 990000001))).rows, table).toBe(1);
                expect((await outcome(alice.db.from(table).update({ id: 990000002 }).eq("id", 990000001))).errorCode, table).toBe(PERMISSION_DENIED);
                expect((await outcome(alice.db.from(table).delete().eq("id", 990000001))).errorCode, table).toBe(PERMISSION_DENIED);
            }
            expect((await outcome(alice.db.from("courtlistener_opinion_cluster_index").insert({ id: 990000003 }))).errorCode).toBe(PERMISSION_DENIED);
            expect(sql(`select count(*) from public.courtlistener_opinion_cluster_index where id in (990000001, 990000002, 990000003)`)).toBe("1");
        });
    });

    // -----------------------------------------------------------------------
    // Closed tables
    // -----------------------------------------------------------------------

    it("keeps the closed tables closed to every command", async () => {
        sql(`insert into public.user_api_keys (user_id, provider, encrypted_key, iv, auth_tag) values ('${alice.id}', 'mistral', 'c', 'i', 't') on conflict do nothing`);
        const closed: [string, Record<string, unknown>][] = [
            ["user_api_keys", { user_id: alice.id, provider: "openai", encrypted_key: "x", iv: "x", auth_tag: "x" }],
            ["user_courtlistener_connections", { user_id: alice.id }],
            ["auth_handoff_tickets", { user_id: alice.id, ticket_hash: "x", request_id: "x", origin: "x", encrypted_session: "x", session_iv: "x", session_tag: "x", expires_at: new Date().toISOString() }],
            ["api_key_usage_batches", { batch_id: randomUUID() }],
            ["schema_migrations", { filename: "x.sql" }],
        ];
        for (const [table, row] of closed) {
            expect((await outcome(alice.db.from(table).select("*"))).errorCode, `${table} select`).toBe(PERMISSION_DENIED);
            expect((await outcome(alice.db.from(table).insert(row))).errorCode, `${table} insert`).toBe(PERMISSION_DENIED);
            const [column, value] = Object.entries(row)[0];
            expect((await outcome(alice.db.from(table).update(row).eq(column, value))).errorCode, `${table} update`).toBe(PERMISSION_DENIED);
            expect((await outcome(alice.db.from(table).delete().eq(column, value))).errorCode, `${table} delete`).toBe(PERMISSION_DENIED);
        }
        expect(sql(`select count(*) from public.user_api_keys where user_id = '${alice.id}' and provider = 'mistral'`)).toBe("1");
        sql(`delete from public.user_api_keys where user_id = '${alice.id}' and provider = 'mistral'`);
    });

    // -----------------------------------------------------------------------
    // Provider keys
    // -----------------------------------------------------------------------

    describe("personal provider keys", () => {
        it("stores and returns only the caller's own ciphertext", async () => {
            const saved = await alice.db.rpc("save_user_api_key", { p_user_id: alice.id, p_provider: "openai", p_encrypted_key: "ct", p_iv: "iv", p_auth_tag: "tag", p_settings: null });
            expect(saved.error).toBeNull();
            expect(sql(`select encrypted_key || enabled from public.user_api_keys where user_id = '${alice.id}' and provider = 'openai'`)).toBe("cttrue");
            sql(`insert into public.user_api_keys (user_id, provider, encrypted_key, iv, auth_tag) values ('${bob.id}', 'openai', 'bob-ct', 'iv', 'tag')`);

            const rows = await alice.db.rpc("user_api_key_rows", { p_user_id: alice.id });
            expect(rows.error).toBeNull();
            expect((rows.data as { provider: string; encrypted_key: string }[]).map((row) => row.encrypted_key)).toEqual(["ct"]);

            expect((await alice.db.rpc("user_api_key_rows", { p_user_id: bob.id })).error?.code).toBe(PERMISSION_DENIED);
            expect((await alice.db.rpc("save_user_api_key", { p_user_id: bob.id, p_provider: "openai", p_encrypted_key: "evil", p_iv: "iv", p_auth_tag: "tag", p_settings: null })).error?.code).toBe(PERMISSION_DENIED);
            expect((await alice.db.rpc("update_user_api_key_settings", { p_user_id: bob.id, p_provider: "openai", p_settings: {} })).error?.code).toBe(PERMISSION_DENIED);
            expect((await alice.db.rpc("set_user_api_key_enabled", { p_user_id: bob.id, p_provider: "openai", p_enabled: false })).error?.code).toBe(PERMISSION_DENIED);
            expect((await alice.db.rpc("delete_user_api_key", { p_user_id: bob.id, p_provider: "openai" })).error?.code).toBe(PERMISSION_DENIED);
            expect(sql(`select encrypted_key || enabled from public.user_api_keys where user_id = '${bob.id}' and provider = 'openai'`)).toBe("bob-cttrue");
        });

        it("changes settings and the switch, and deletes, for the caller's key", async () => {
            const updated = await alice.db.rpc("update_user_api_key_settings", { p_user_id: alice.id, p_provider: "openai", p_settings: { region: "x" } });
            expect(updated.data).toBe(true);
            expect((await alice.db.rpc("update_user_api_key_settings", { p_user_id: alice.id, p_provider: "gemini", p_settings: { region: "x" } })).data).toBe(false);
            expect((await alice.db.rpc("set_user_api_key_enabled", { p_user_id: alice.id, p_provider: "openai", p_enabled: false })).data).toBe("updated");
            expect(sql(`select enabled from public.user_api_keys where user_id = '${alice.id}' and provider = 'openai'`)).toBe("f");
            // An erased key's row is removed when the provider is turned back on.
            sql(`update public.user_api_keys set encrypted_key = null, iv = null, auth_tag = null where user_id = '${alice.id}' and provider = 'openai'`);
            expect((await alice.db.rpc("set_user_api_key_enabled", { p_user_id: alice.id, p_provider: "openai", p_enabled: true })).data).toBe("removed");
            expect((await alice.db.rpc("set_user_api_key_enabled", { p_user_id: alice.id, p_provider: "openai", p_enabled: true })).data).toBe("not_found");
            await alice.db.rpc("save_user_api_key", { p_user_id: alice.id, p_provider: "openai", p_encrypted_key: "ct", p_iv: "iv", p_auth_tag: "tag", p_settings: null });
            expect((await alice.db.rpc("delete_user_api_key", { p_user_id: alice.id, p_provider: "openai" })).error).toBeNull();
            expect(sql(`select count(*) from public.user_api_keys where user_id = '${alice.id}'`)).toBe("0");
        });

        it("records use of the caller's own credential only", async () => {
            await alice.db.rpc("save_user_api_key", { p_user_id: alice.id, p_provider: "openai", p_encrypted_key: "ct", p_iv: "iv", p_auth_tag: "tag", p_settings: null });
            sql(`update public.user_api_keys set last_used_at = '2020-01-01' where provider = 'openai' and user_id in ('${alice.id}', '${bob.id}')`);
            const aliceKey = sql(`select id from public.user_api_keys where user_id = '${alice.id}' and provider = 'openai'`);
            const bobKey = sql(`select id from public.user_api_keys where user_id = '${bob.id}' and provider = 'openai'`);
            expect((await alice.db.rpc("record_own_credential_use", { p_table: "user_api_keys", p_id: aliceKey })).error).toBeNull();
            expect((await alice.db.rpc("record_own_credential_use", { p_table: "user_api_keys", p_id: bobKey })).error).toBeNull();
            expect(sql(`select last_used_at > now() - interval '1 minute' from public.user_api_keys where id = '${aliceKey}'`)).toBe("t");
            expect(sql(`select last_used_at::date from public.user_api_keys where id = '${bobKey}'`)).toBe("2020-01-01");
            expect((await alice.db.rpc("record_own_credential_use", { p_table: "org_api_keys", p_id: aliceKey })).error?.code).toBe("22023");
        });
    });

    // -----------------------------------------------------------------------
    // CourtListener connector
    // -----------------------------------------------------------------------

    describe("CourtListener connections", () => {
        it("saves and reads the caller's own connection per workspace", async () => {
            const personal = await alice.db.rpc("save_courtlistener_connection", { p_user_id: alice.id, p_org_id: null, p_enabled: null, p_set_token: true, p_encrypted_key: "ct", p_iv: "iv", p_auth_tag: "tag" });
            expect(personal.error).toBeNull();
            const read = await firstRow(alice.db.rpc("courtlistener_connection_row", { p_user_id: alice.id, p_org_id: null }));
            expect(read.data).toMatchObject({ enabled: true, encrypted_key: "ct" });

            // The switch alone leaves the token.
            await alice.db.rpc("save_courtlistener_connection", { p_user_id: alice.id, p_org_id: null, p_enabled: false, p_set_token: false, p_encrypted_key: null, p_iv: null, p_auth_tag: null });
            expect(sql(`select enabled || '|' || encrypted_key from public.user_courtlistener_connections where user_id = '${alice.id}' and org_id is null`)).toBe("false|ct");

            const inOrg = await carol.db.rpc("save_courtlistener_connection", { p_user_id: carol.id, p_org_id: orgId, p_enabled: true, p_set_token: false, p_encrypted_key: null, p_iv: null, p_auth_tag: null });
            expect(inOrg.error).toBeNull();
            expect(sql(`select count(*) from public.user_courtlistener_connections where user_id = '${carol.id}' and org_id = '${orgId}'`)).toBe("1");
        });

        it("refuses another person and an organization the caller is not in", async () => {
            expect((await bob.db.rpc("courtlistener_connection_row", { p_user_id: alice.id, p_org_id: null })).error?.code).toBe(PERMISSION_DENIED);
            expect((await bob.db.rpc("save_courtlistener_connection", { p_user_id: alice.id, p_org_id: null, p_enabled: true, p_set_token: true, p_encrypted_key: null, p_iv: null, p_auth_tag: null })).error?.code).toBe(PERMISSION_DENIED);
            expect((await bob.db.rpc("save_courtlistener_connection", { p_user_id: bob.id, p_org_id: orgId, p_enabled: true, p_set_token: false, p_encrypted_key: null, p_iv: null, p_auth_tag: null })).error?.code).toBe(PERMISSION_DENIED);
            expect((await alice.db.rpc("save_courtlistener_connection", { p_user_id: alice.id, p_org_id: null, p_enabled: null, p_set_token: true, p_encrypted_key: "ct", p_iv: null, p_auth_tag: null })).error?.code).toBe("22023");
            expect(sql(`select enabled || '|' || encrypted_key from public.user_courtlistener_connections where user_id = '${alice.id}' and org_id is null`)).toBe("false|ct");
            expect(sql(`select count(*) from public.user_courtlistener_connections where user_id = '${bob.id}'`)).toBe("0");
        });

        it("records use of the caller's own connection only", async () => {
            const aliceConnection = sql(`select id from public.user_courtlistener_connections where user_id = '${alice.id}' and org_id is null`);
            sql(`update public.user_courtlistener_connections set last_used_at = '2020-01-01' where id = '${aliceConnection}'`);
            await bob.db.rpc("record_own_credential_use", { p_table: "user_courtlistener_connections", p_id: aliceConnection });
            expect(sql(`select last_used_at::date from public.user_courtlistener_connections where id = '${aliceConnection}'`)).toBe("2020-01-01");
            await alice.db.rpc("record_own_credential_use", { p_table: "user_courtlistener_connections", p_id: aliceConnection });
            expect(sql(`select last_used_at > now() - interval '1 minute' from public.user_courtlistener_connections where id = '${aliceConnection}'`)).toBe("t");
        });
    });

    // -----------------------------------------------------------------------
    // Word handoff tickets
    // -----------------------------------------------------------------------

    describe("auth handoff tickets", () => {
        const hash = () => randomUUID().replace(/-/g, "").padEnd(64, "0");
        const issue = (caller: RlsUser, userId: string, ticketHash: string, ttl = 120) =>
            caller.db.rpc("issue_auth_handoff", {
                p_user_id: userId,
                p_ticket_hash: ticketHash,
                p_request_id: "request-1234567890",
                p_origin: "https://word.test",
                p_encrypted_session: "s",
                p_session_iv: "i",
                p_session_tag: "t",
                p_ttl_seconds: ttl,
            });

        it("stores a ticket for the caller's own session, with a bounded lifetime", async () => {
            const ticket = hash();
            expect((await issue(alice, alice.id, ticket, 100_000)).error).toBeNull();
            expect(sql(`select user_id || '|' || (expires_at <= now() + interval '301 seconds') from public.auth_handoff_tickets where ticket_hash = '${ticket}'`)).toBe(`${alice.id}|true`);
        });

        it("refuses a ticket for somebody else's session and a malformed hash", async () => {
            const ticket = hash();
            expect((await issue(alice, bob.id, ticket)).error?.code).toBe(PERMISSION_DENIED);
            expect((await issue(alice, alice.id, "not-a-hash")).error?.code).toBe("22023");
            expect(sql(`select count(*) from public.auth_handoff_tickets where ticket_hash = '${ticket}' or user_id = '${bob.id}'`)).toBe("0");
        });
    });

    // -----------------------------------------------------------------------
    // Catalog
    // -----------------------------------------------------------------------

    it("grants authenticated exactly what this domain opens, and anon nothing", () => {
        const tables = [
            "user_profiles", "auth_handoff_tickets", "user_api_keys", "user_router_models", "quick_actions",
            "api_key_usage_daily", "api_key_usage_batches", "user_courtlistener_connections",
            "courtlistener_citation_index", "courtlistener_opinion_cluster_index", "schema_migrations",
        ];
        const list = tables.map(quote).join(", ");
        const tableGrants = sql(
            `select string_agg(table_name || ':' || privilege_type, ',' order by table_name, privilege_type) from information_schema.role_table_grants where table_schema = 'public' and grantee = 'authenticated' and table_name in (${list})`,
        );
        expect(tableGrants.split(",")).toEqual([
            "api_key_usage_daily:SELECT",
            "courtlistener_citation_index:SELECT",
            "courtlistener_opinion_cluster_index:SELECT",
            "quick_actions:DELETE",
            "quick_actions:SELECT",
            "user_profiles:SELECT",
            "user_router_models:SELECT",
        ]);
        const columnGrants = sql(
            `select string_agg(table_name || '.' || column_name || ':' || privilege_type, ',' order by table_name, privilege_type, column_name) from information_schema.column_privileges where table_schema = 'public' and grantee = 'authenticated' and privilege_type in ('INSERT', 'UPDATE') and table_name in (${list})`,
        );
        expect(columnGrants.split(",")).toEqual([
            ...["document_upload", "enabled", "name", "prompt", "skill_id", "sort_order", "surface", "user_id"].map((c) => `quick_actions.${c}:INSERT`),
            ...["document_upload", "enabled", "name", "prompt", "skill_id", "sort_order", "surface", "updated_at"].map((c) => `quick_actions.${c}:UPDATE`),
            "user_profiles.user_id:INSERT",
            ...[
                "custom_instructions", "dark_mode", "display_name", "jurisdiction", "last_selected_chat_model",
                "last_selected_reasoning_level", "legal_research_us", "memory_curator_model", "onboarding_version",
                "organisation", "practice_areas", "practice_setting", "professional_title", "profile_photo",
                "project_memory_default", "quick_actions_visible", "quote_model", "response_details_visible",
                "subagent_model", "subagent_reasoning", "tabular_model", "title_model", "updated_at",
            ].map((c) => `user_profiles.${c}:UPDATE`),
        ]);
        expect(sql(`select count(*) from information_schema.role_table_grants where table_schema = 'public' and grantee = 'anon' and table_name in (${list})`)).toBe("0");
        expect(sql(`select count(*) from information_schema.column_privileges where table_schema = 'public' and grantee = 'anon' and table_name in (${list})`)).toBe("0");
        expect(sql(`select count(*) from pg_class where relnamespace = 'public'::regnamespace and relname in (${list}) and not relrowsecurity`)).toBe("0");
        const policies = sql(
            `select string_agg(tablename || ':' || cmd || ':' || array_to_string(roles, '+'), ',' order by tablename, cmd) from pg_policies where schemaname = 'public' and tablename in (${list})`,
        );
        expect(policies.split(",")).toEqual([
            "api_key_usage_daily:SELECT:authenticated",
            "courtlistener_citation_index:SELECT:authenticated",
            "courtlistener_opinion_cluster_index:SELECT:authenticated",
            "quick_actions:DELETE:authenticated",
            "quick_actions:INSERT:authenticated",
            "quick_actions:SELECT:authenticated",
            "quick_actions:UPDATE:authenticated",
            "user_profiles:INSERT:authenticated",
            "user_profiles:SELECT:authenticated",
            "user_profiles:UPDATE:authenticated",
            "user_router_models:SELECT:authenticated",
        ]);
    });

    it("leaves no function of this domain executable by anon, and no worker-only one by users", () => {
        const fns = [
            "sync_own_profile_email()", "lookup_profiles_by_ids(uuid[],boolean)", "lookup_profiles_by_emails(text[],boolean)",
            "reset_own_message_credits(uuid)", "set_own_mfa_on_login(uuid,boolean)",
            "merge_user_response_style(uuid,jsonb)", "merge_user_web_search(uuid,jsonb)",
            "sync_user_password_set(uuid)", "request_account_deletion(uuid,text)",
            "replace_user_router_models(uuid,text,text[])", "user_api_key_rows(uuid)",
            "save_user_api_key(uuid,text,text,text,text,jsonb)", "delete_user_api_key(uuid,text)",
            "update_user_api_key_settings(uuid,text,jsonb)", "set_user_api_key_enabled(uuid,text,boolean)",
            "courtlistener_connection_row(uuid,uuid)",
            "save_courtlistener_connection(uuid,uuid,boolean,boolean,text,text,text)",
            "record_own_credential_use(text,uuid)",
            "issue_auth_handoff(uuid,text,text,text,text,text,text,integer)",
        ];
        for (const fn of fns) {
            expect(sql(`select has_function_privilege('anon', 'public.${fn}', 'execute')`), fn).toBe("f");
            expect(sql(`select has_function_privilege('authenticated', 'public.${fn}', 'execute')`), fn).toBe("t");
            expect(sql(`select prosecdef and 'search_path=""' = any (proconfig) from pg_proc where oid = 'public.${fn}'::regprocedure`), fn).toBe("t");
        }
        for (const fn of ["record_api_key_usage(uuid,jsonb)", "handle_new_user()", "handle_user_email_updated()"]) {
            expect(sql(`select has_function_privilege('authenticated', 'public.${fn}', 'execute')`), fn).toBe("f");
            expect(sql(`select has_function_privilege('anon', 'public.${fn}', 'execute')`), fn).toBe("f");
        }
    });

});

// The application code paths that DB_ACCESS_MODE=user switches to, run as real
// users against the same policies and functions.
maybeDescribe("accounts: application code in DB_ACCESS_MODE=user", () => {
    let stack: RlsStack;
    let alice: RlsUser;
    let bob: RlsUser;
    let carol: RlsUser;
    let orgId: string;
    const saved: Record<string, string | undefined> = {};
    const env = {
        DB_ACCESS_MODE: "user",
        USER_API_KEYS_ENCRYPTION_SECRET: "rls-accounts-test-encryption-secret-0123456789",
        AUTH_HANDOFF_ENCRYPTION_SECRET: "rls-accounts-test-handoff-secret-0123456789abcd",
    };

    beforeAll(async () => {
        for (const [key, value] of Object.entries(env)) {
            saved[key] = process.env[key];
            process.env[key] = value;
        }
        stack = createRlsStack();
        alice = await stack.createUser("app-alice");
        bob = await stack.createUser("app-bob");
        carol = await stack.createUser("app-carol");
        sql(`update public.user_profiles set display_name = 'App Carol', profile_photo = 'data:image/png;base64,AAAA' where user_id = '${carol.id}'`);
        sql(`update public.user_profiles set display_name = 'App Bob' where user_id = '${bob.id}'`);
        orgId = sql(`insert into public.organizations (name, kind, created_by) values ('RLS app org', 'team', '${alice.id}') returning id`);
        sql(`insert into public.org_members (org_id, user_id, role) values ('${orgId}', '${alice.id}', 'owner'), ('${orgId}', '${carol.id}', 'member')`);
    });

    afterAll(async () => {
        for (const [key, value] of Object.entries(saved)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        sql(`delete from public.organizations where id = '${orgId}'`);
        await stack.cleanup();
    });

    it("looks people up through the narrow functions", async () => {
        const people = await loadProfileUsersByEmail(asDb(alice.db), { userIds: [carol.id, bob.id], emails: [bob.email] });
        expect(people.userById.get(carol.id)).toMatchObject({ email: carol.email, display_name: "App Carol", profile_photo: "data:image/png;base64,AAAA" });
        // Bob is unrelated: found by the address alice already has, without his photo.
        expect(people.userByEmail.get(bob.email)).toMatchObject({ id: bob.id, display_name: "App Bob", profile_photo: null });

        const creators = await loadCreatorProfiles(bob.db, [{ user_id: carol.id }]);
        expect(creators.get(carol.id)).toEqual({ display_name: "App Carol", email: null, profile_photo: null });

        expect(await findProfileUserByEmail(bob.db, carol.email.toUpperCase())).toEqual({ id: carol.id, email: carol.email, display_name: "App Carol" });
        expect(await findMissingUserEmails(bob.db, [carol.email, "nobody-at-all@test.local"])).toEqual(["nobody-at-all@test.local"]);
    });

    it("saves, reads, toggles and removes a personal key as its owner", async () => {
        await saveApiKeyFor(userKeyOwner(alice.id), "openai", "sk-rls-test", alice.db);
        expect(sql(`select encrypted_key <> 'sk-rls-test' from public.user_api_keys where user_id = '${alice.id}' and provider = 'openai'`)).toBe("t");
        expect((await getUserApiKeys(alice.id, alice.db, { recordUse: false })).openai).toBe("sk-rls-test");
        expect((await getUserApiKeyStatus(alice.id, alice.db)).openai).toBe(true);

        const off = await setApiKeyEnabledFor(alice.db, userKeyOwner(alice.id), "openai", false);
        expect(off.ok).toBe(true);
        expect((await getUserApiKeys(alice.id, alice.db, { recordUse: false })).openai).toBeNull();
        expect((await setApiKeyEnabledFor(alice.db, userKeyOwner(alice.id), "gemini", true)).ok).toBe(false);

        await saveApiKeyFor(userKeyOwner(alice.id), "custom", "sk-custom", alice.db, { custom: { baseUrl: "https://llm.test/v1" } });
        expect(await updateApiKeySettings(userKeyOwner(alice.id), "custom", { custom: { baseUrl: "https://llm2.test/v1" } }, alice.db)).toBe(true);
        expect(sql(`select settings->>'baseUrl' from public.user_api_keys where user_id = '${alice.id}' and provider = 'custom'`)).toBe("https://llm2.test/v1");

        // Bob's client cannot reach alice's keys through the same code.
        await expect(getUserApiKeys(alice.id, bob.db)).rejects.toMatchObject({ code: PERMISSION_DENIED });
        await expect(saveApiKeyFor(userKeyOwner(alice.id), "openai", "sk-evil", bob.db)).rejects.toMatchObject({ code: PERMISSION_DENIED });

        await saveApiKeyFor(userKeyOwner(alice.id), "openai", null, alice.db);
        expect(sql(`select count(*) from public.user_api_keys where user_id = '${alice.id}' and provider = 'openai'`)).toBe("0");
    });

    it("records a key's use through the function", async () => {
        resetRecordedStoredCredentialUse();
        const id = sql(`select id from public.user_api_keys where user_id = '${alice.id}' and provider = 'custom'`);
        sql(`update public.user_api_keys set last_used_at = '2020-01-01' where id = '${id}'`);
        recordStoredCredentialUse(alice.db, "user_api_keys", id);
        await new Promise((resolve) => setTimeout(resolve, 500));
        expect(sql(`select last_used_at > now() - interval '1 minute' from public.user_api_keys where id = '${id}'`)).toBe("t");
    });

    it("keeps the CourtListener connection per workspace", async () => {
        await saveCourtListenerConnection({ userId: carol.id, orgId }, { token: "cl-token", enabled: true }, carol.db);
        expect(await loadCourtListenerConnection({ userId: carol.id, orgId }, carol.db)).toEqual({ enabled: true, token: "cl-token" });
        expect(await loadCourtListenerConnection({ userId: carol.id, orgId: null }, carol.db)).toEqual({ enabled: true, token: null });
        await saveCourtListenerConnection({ userId: carol.id, orgId }, { enabled: false }, carol.db);
        expect(await loadCourtListenerConnection({ userId: carol.id, orgId }, carol.db)).toEqual({ enabled: false, token: "cl-token" });
        await expect(saveCourtListenerConnection({ userId: bob.id, orgId }, { enabled: true }, bob.db)).rejects.toMatchObject({ code: PERMISSION_DENIED });
    });

    it("reads and updates the caller's profile, settings and router models", async () => {
        sql(`update public.user_profiles set credits_reset_date = now() - interval '1 day', message_credits_used = 4 where user_id = '${alice.id}'`);
        const loaded = await getUserProfile(alice.db, alice.id);
        expect(loaded.ok).toBe(true);
        expect(sql(`select message_credits_used from public.user_profiles where user_id = '${alice.id}'`)).toBe("0");

        const updated = await updateUserProfile(alice.db, alice.id, { display_name: "App Alice", updated_at: new Date().toISOString() }, { openrouter: ["x/model"] });
        expect(updated.ok).toBe(true);
        expect(sql(`select display_name from public.user_profiles where user_id = '${alice.id}'`)).toBe("App Alice");
        expect(sql(`select string_agg(model_id, ',') from public.user_router_models where user_id = '${alice.id}'`)).toBe("x/model");

        expect((await saveResponseStyle(alice.db, alice.id, { length: "short" } as never)).ok).toBe(true);
        expect((await saveWebSearchSettings(alice.db, alice.id, {})).ok).toBe(true);
        expect((await recordPasswordSet(alice.db, alice.id)).ok).toBe(true);

        const mfa = await setMfaOnLogin(alice.db, createRequestAdminAuth(), alice.id, true);
        expect(mfa).toMatchObject({ ok: false, kind: "no_factor" });
        expect((await setMfaOnLogin(alice.db, createRequestAdminAuth(), alice.id, false)).ok).toBe(true);
    });

    it("issues a Word handoff ticket as the user and redeems it with the secret key", async () => {
        const ticket = await issueAuthHandoff({
            userId: alice.id,
            requestId: "rls-request-0123456789",
            origin: "https://word.test",
            session: { access_token: "access", refresh_token: "refresh" } as never,
            db: alice.db,
        });
        await expect(
            issueAuthHandoff({
                userId: bob.id,
                requestId: "rls-request-0123456789",
                origin: "https://word.test",
                session: { access_token: "a", refresh_token: "r" } as never,
                db: alice.db,
            }),
        ).rejects.toMatchObject({ code: PERMISSION_DENIED });
        const consumed = await consumeAuthHandoff({ ticket, requestId: "rls-request-0123456789", origin: "https://word.test", db: stack.admin });
        expect(consumed).toEqual({ userId: alice.id, accessToken: "access", refreshToken: "refresh" });
    });
});
