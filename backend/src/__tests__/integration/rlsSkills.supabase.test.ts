import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
    createRlsStack,
    outcome,
    rlsStackAvailable,
    sql,
    type RlsStack,
    type RlsUser,
} from "../helpers/rlsStack";

// Skills under row-level security (migration 20261229_18_rls_skills.sql).
// Every user acts through `user.db`, exactly as the backend does in
// DB_ACCESS_MODE=user; what a write really did is read back with the secret
// key. Runs against a real stack; see scripts/test-stack.sh.
const maybeDescribe = rlsStackAvailable ? describe : describe.skip;

const OWNED_TABLES = [
    "default_skill_installations",
    "hidden_skills",
    "mike_skill_assets",
    "mike_skills",
    "skill_addons",
    "skill_open_source_submissions",
    "skill_org_access_overrides",
    "skill_shares",
    "skills",
] as const;

type Row = Record<string, unknown>;

maybeDescribe("skills under row-level security", () => {
    let stack: RlsStack;
    // Personal skills
    let alice: RlsUser; // creator
    let vic: RlsUser; // viewer grant
    let eddie: RlsUser; // editor grant
    let oscar: RlsUser; // owner grant
    let sam: RlsUser; // stranger
    let uma: RlsUser; // unconfirmed address that matches a grant
    // Organization
    let olga: RlsUser; // org owner
    let adam: RlsUser; // org admin with audited private-content access
    let cora: RlsUser; // member, creator of the org skills
    let mia: RlsUser; // member, no override
    let mo: RlsUser; // member, editor override on the private skill
    let owen: RlsUser; // member, owner override on the private skill
    let dee: RlsUser; // member, denied the public skill
    let rex: RlsUser; // member, to be removed

    let teamOrg: string;
    let deletedOrg: string;
    let alicePersonalOrg: string;

    const ids: Record<string, string> = {};
    const catalog: Record<string, string> = {};
    const userIds = () =>
        [alice, vic, eddie, oscar, sam, uma, olga, adam, cora, mia, mo, owen, dee, rex]
            .filter(Boolean)
            .map((user) => `'${user.id}'`)
            .join(",");

    async function seedSkill(fields: Row): Promise<string> {
        const { data, error } = await stack.admin
            .from("skills")
            .insert({ type: "assistant", prompt_md: "Original instructions", ...fields })
            .select("id")
            .single();
        if (error || !data) throw error ?? new Error("seed failed");
        return data.id as string;
    }

    async function adminRow(table: string, id: string): Promise<Row | null> {
        const { data, error } = await stack.admin.from(table).select("*").eq("id", id).maybeSingle();
        if (error) throw error;
        return data as Row | null;
    }

    async function visibleIds(user: RlsUser): Promise<string[]> {
        const { data, error } = await user.db.from("skills").select("id");
        expect(error).toBeNull();
        return ((data ?? []) as { id: string }[]).map((row) => row.id).sort();
    }

    const sorted = (...values: string[]) => [...values].sort();

    beforeAll(async () => {
        stack = createRlsStack();
        [alice, vic, eddie, oscar, sam, olga, adam, cora, mia, mo, owen, dee, rex] =
            await Promise.all(
                ["alice", "vic", "eddie", "oscar", "sam", "olga", "adam", "cora", "mia", "mo", "owen", "dee", "rex"].map(
                    (label) => stack.createUser(label),
                ),
            );
        uma = await stack.createUser("uma", { confirmed: false });

        // Organizations: a live team, a deleted team, and alice's personal one.
        teamOrg = randomUUID();
        deletedOrg = randomUUID();
        // Every account gets a personal organization of its own.
        alicePersonalOrg = sql(
            `select id from public.organizations where personal_user_id = '${alice.id}'`,
        );
        expect(alicePersonalOrg).toMatch(/^[0-9a-f-]{36}$/);
        sql(`
            insert into public.organizations (id, name, kind) values
              ('${teamOrg}', 'RLS Skills Team', 'team'),
              ('${deletedOrg}', 'RLS Skills Gone', 'team');
            insert into public.org_members (org_id, user_id, role, can_access_private_content) values
              ('${teamOrg}', '${olga.id}', 'owner', false),
              ('${teamOrg}', '${adam.id}', 'admin', true),
              ('${teamOrg}', '${cora.id}', 'member', false),
              ('${teamOrg}', '${mia.id}', 'member', false),
              ('${teamOrg}', '${mo.id}', 'member', false),
              ('${teamOrg}', '${owen.id}', 'member', false),
              ('${teamOrg}', '${dee.id}', 'member', false),
              ('${teamOrg}', '${rex.id}', 'member', false),
              ('${deletedOrg}', '${olga.id}', 'owner', false),
              ('${deletedOrg}', '${cora.id}', 'member', false);
        `);

        // Personal skills.
        ids.a1 = await seedSkill({ user_id: alice.id, title: "A1 shared", creator_authored: true });
        ids.a2 = await seedSkill({ user_id: alice.id, title: "A2 private" });
        ids.a3 = await seedSkill({ user_id: alice.id, title: "A3 for oscar to delete" });
        ids.aTab = await seedSkill({
            user_id: alice.id,
            title: "A tabular, no columns",
            type: "tabular",
            prompt_md: null,
        });
        ids.s1 = await seedSkill({ user_id: sam.id, title: "Sam's own" });
        const shares = [
            { skill_id: ids.a1, shared_with_email: vic.email, role: "viewer" },
            { skill_id: ids.a1, shared_with_email: eddie.email, role: "editor" },
            { skill_id: ids.a1, shared_with_email: oscar.email, role: "owner" },
            { skill_id: ids.a1, shared_with_email: uma.email, role: "viewer" },
            { skill_id: ids.a3, shared_with_email: oscar.email, role: "owner" },
        ].map((share) => ({ ...share, shared_by_user_id: alice.id }));
        const shared = await stack.admin.from("skill_shares").insert(shares);
        if (shared.error) throw shared.error;

        // Organization skills, all created by cora.
        ids.cPriv = await seedSkill({ user_id: cora.id, org_id: teamOrg, title: "C private" });
        ids.cPub = await seedSkill({
            user_id: cora.id,
            org_id: teamOrg,
            visibility: "organization",
            title: "C published",
        });
        ids.cPub2 = await seedSkill({
            user_id: cora.id,
            org_id: teamOrg,
            visibility: "organization",
            title: "C published, for olga to delete",
        });
        ids.cDel = await seedSkill({ user_id: cora.id, org_id: teamOrg, title: "C to delete" });
        ids.cArch = await seedSkill({ user_id: cora.id, org_id: teamOrg, title: "C archived" });
        ids.dSkill = await seedSkill({ user_id: cora.id, org_id: deletedOrg, title: "D skill" });
        // A private skill whose creator's account is gone and that nobody was
        // made Owner of: the organization's owners take it over.
        ids.cOwnerless = await seedSkill({ user_id: null, org_id: teamOrg, title: "C ownerless" });
        const overrides = await stack.admin.from("skill_org_access_overrides").insert([
            { skill_id: ids.cPriv, org_id: teamOrg, user_id: mo.id, role: "editor", assigned_by: cora.id },
            { skill_id: ids.cPriv, org_id: teamOrg, user_id: owen.id, role: "owner", assigned_by: cora.id },
            { skill_id: ids.cPriv, org_id: teamOrg, user_id: rex.id, role: "viewer", assigned_by: cora.id },
            { skill_id: ids.cPub, org_id: teamOrg, user_id: dee.id, role: "deny", assigned_by: cora.id },
        ]);
        if (overrides.error) throw overrides.error;
        sql(`
            insert into public.org_private_content_access (org_id, user_id, kind, item_id) values
              ('${teamOrg}', '${adam.id}', 'skill', '${ids.cDel}');
            update public.skills set archived_at = now() where id = '${ids.cArch}';
            update public.organizations set deleted_at = now(), purge_after = now() + interval '30 days'
              where id = '${deletedOrg}';
        `);

        // Default installations and submissions owned by somebody else.
        const installations = await stack.admin.from("default_skill_installations").insert([
            { user_id: alice.id, default_key: `rls-a-${randomUUID()}`, skill_id: ids.a2 },
            { user_id: sam.id, default_key: `rls-s-${randomUUID()}`, skill_id: ids.s1 },
        ]);
        if (installations.error) throw installations.error;
        const samSubmission = await stack.admin.from("skill_open_source_submissions").insert({
            skill_id: ids.s1,
            submitted_by_user_id: sam.id,
            snapshot: { skill_md: "sam" },
        }).select("id").single();
        if (samSubmission.error) throw samSubmission.error;
        ids.samSubmission = samSubmission.data.id as string;
        sql(`insert into public.hidden_skills (user_id, skill_id) values ('${sam.id}', 'builtin-x')`);

        // Catalog rows: an active add-on with an asset, an inactive add-on
        // with an asset, and an active default.
        const hash = () => randomUUID().replace(/-/g, "").padEnd(64, "0");
        const key = `rls-skill-${randomUUID().slice(0, 8)}`;
        const catalogRows = await stack.admin.from("mike_skills").insert([
            { skill_key: `${key}-addon`, distribution: "addon", title: "RLS add-on", type: "assistant", prompt_md: "Add-on", content_hash: hash(), active: true },
            { skill_key: `${key}-old`, distribution: "addon", title: "RLS old add-on", type: "assistant", prompt_md: "Old", content_hash: hash(), active: false },
            { skill_key: `${key}-default`, distribution: "default", title: "RLS default", type: "assistant", prompt_md: "Default", content_hash: hash(), active: true, quick_action_name: "RLS QA" },
        ]).select("id, skill_key");
        if (catalogRows.error) throw catalogRows.error;
        for (const row of catalogRows.data as { id: string; skill_key: string }[]) {
            catalog[row.skill_key.slice(key.length + 1)] = row.id;
        }
        catalog.key = key;
        const assets = await stack.admin.from("mike_skill_assets").insert([
            { mike_skill_id: catalog.addon, filename: "guide.pdf", file_type: "pdf", storage_path: "catalog/addon/guide.pdf", content_hash: hash() },
            { mike_skill_id: catalog.old, filename: "old.pdf", file_type: "pdf", storage_path: "catalog/old/old.pdf", content_hash: hash() },
        ]).select("id, mike_skill_id");
        if (assets.error) throw assets.error;
        for (const row of assets.data as { id: string; mike_skill_id: string }[]) {
            if (row.mike_skill_id === catalog.addon) catalog.addonAsset = row.id;
            else catalog.oldAsset = row.id;
        }
    }, 60_000);

    afterAll(async () => {
        if (!stack) return;
        sql(`
            delete from public.mike_skills where skill_key like '${catalog.key}%';
            delete from public.skills where org_id in ('${teamOrg}', '${deletedOrg}');
            delete from public.organizations where id in ('${teamOrg}', '${deletedOrg}');
            delete from public.skills where user_id in (${userIds()});
        `);
        await stack.cleanup();
    }, 60_000);

    // -----------------------------------------------------------------------
    // Catalog: exactly the privileges designed, nothing for anon
    // -----------------------------------------------------------------------

    describe("catalog", () => {
        const tableList = OWNED_TABLES.map((table) => `'${table}'`).join(",");

        it("grants authenticated exactly the designed table and column privileges", () => {
            const tableGrants = sql(`
                select table_name || ':' || privilege_type
                from information_schema.role_table_grants
                where table_schema = 'public' and grantee = 'authenticated'
                  and table_name in (${tableList})
                order by 1`).split("\n").filter(Boolean);
            expect(tableGrants).toEqual([
                "default_skill_installations:SELECT",
                "mike_skills:SELECT",
                "skill_org_access_overrides:SELECT",
                "skill_shares:SELECT",
                "skills:DELETE",
                "skills:SELECT",
            ]);
            // Column grants that are not implied by a table-level grant.
            const columnGrants = sql(`
                select c.table_name || ':' || c.privilege_type || ':' || c.column_name
                from information_schema.column_privileges c
                where c.table_schema = 'public' and c.grantee = 'authenticated'
                  and c.table_name in (${tableList})
                  and not exists (
                    select 1 from information_schema.role_table_grants t
                    where t.table_schema = 'public' and t.grantee = 'authenticated'
                      and t.table_name = c.table_name and t.privilege_type = c.privilege_type)
                order by 1`).split("\n").filter(Boolean);
            expect(columnGrants).toEqual([
                "mike_skill_assets:SELECT:content_hash",
                "mike_skill_assets:SELECT:created_at",
                "mike_skill_assets:SELECT:file_type",
                "mike_skill_assets:SELECT:filename",
                "mike_skill_assets:SELECT:id",
                "mike_skill_assets:SELECT:mike_skill_id",
                "mike_skill_assets:SELECT:size_bytes",
                "skill_open_source_submissions:SELECT:id",
                "skill_open_source_submissions:SELECT:reviewed_at",
                "skill_open_source_submissions:SELECT:skill_id",
                "skill_open_source_submissions:SELECT:status",
                "skill_open_source_submissions:SELECT:submitted_at",
                "skill_open_source_submissions:SELECT:submitted_by_user_id",
                "skill_open_source_submissions:SELECT:updated_at",
                "skills:INSERT:columns_config",
                "skills:INSERT:creator_authored",
                "skills:INSERT:jurisdictions",
                "skills:INSERT:language",
                "skills:INSERT:org_id",
                "skills:INSERT:practice",
                "skills:INSERT:prompt_md",
                "skills:INSERT:title",
                "skills:INSERT:type",
                "skills:INSERT:user_id",
                "skills:INSERT:visibility",
                "skills:UPDATE:columns_config",
                "skills:UPDATE:creator_authored",
                "skills:UPDATE:jurisdictions",
                "skills:UPDATE:language",
                "skills:UPDATE:practice",
                "skills:UPDATE:prompt_md",
                "skills:UPDATE:title",
                "skills:UPDATE:visibility",
            ]);
        });

        it("grants anon nothing on any skill table", () => {
            expect(sql(`
                select count(*) from information_schema.role_table_grants
                where table_schema = 'public' and grantee in ('anon', 'PUBLIC') and table_name in (${tableList})`)).toBe("0");
            expect(sql(`
                select count(*) from information_schema.column_privileges
                where table_schema = 'public' and grantee in ('anon', 'PUBLIC') and table_name in (${tableList})`)).toBe("0");
        });

        it("enables RLS on every table and has policies for exactly the granted commands", () => {
            expect(sql(`
                select count(*) from pg_class
                where oid in (${OWNED_TABLES.map((t) => `'public.${t}'::regclass`).join(",")})
                  and relrowsecurity`)).toBe(String(OWNED_TABLES.length));
            const policies = sql(`
                select tablename || ':' || cmd || ':' || policyname || ':' || array_to_string(roles, ',')
                from pg_policies where schemaname = 'public' and tablename in (${tableList})
                order by 1`).split("\n").filter(Boolean);
            expect(policies).toEqual([
                "default_skill_installations:SELECT:default_skill_installations_select_own:authenticated",
                "mike_skill_assets:SELECT:mike_skill_assets_select_active_addon:authenticated",
                "mike_skills:SELECT:mike_skills_select_all:authenticated",
                "skill_open_source_submissions:SELECT:skill_open_source_submissions_select_own:authenticated",
                "skill_org_access_overrides:SELECT:skill_org_access_overrides_select_visible:authenticated",
                "skill_shares:SELECT:skill_shares_select_accessible:authenticated",
                "skills:DELETE:skills_delete_owner:authenticated",
                "skills:INSERT:skills_insert_own:authenticated",
                "skills:SELECT:skills_select_accessible:authenticated",
                "skills:UPDATE:skills_update_editor:authenticated",
            ]);
        });

        it("lets authenticated execute exactly the guarded skill functions", () => {
            const callable = sql(`
                select p.oid::regprocedure::text
                from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                where n.nspname = 'public'
                  and (p.proname ~ 'skill' or p.prosrc ~ 'public\\.(skills|skill_shares|skill_org_access_overrides|mike_skills|mike_skill_assets|skill_open_source_submissions)\\M')
                  and has_function_privilege('authenticated', p.oid, 'execute')
                order by 1`).split("\n").filter(Boolean);
            // Functions of other domains that read skill tables are listed so
            // a change to their grants is noticed here; they are not ours.
            const otherDomains = callable.filter((name) =>
                !/skill/.test(name.split("(")[0]),
            );
            expect(callable.filter((name) => !otherDomains.includes(name)).sort()).toEqual([
                "get_skill_addon_asset_files(uuid,uuid)",
                "get_skill_filter_options(text,text,text,text,text)",
                "get_skill_ids_overview(text,text,text,text,text,text,text,text,integer,integer,text)",
                "get_skills_overview(text,text,text)",
                "get_skills_overview(text,text,text,text,integer,integer,text,text,text,text,text,text,text)",
                "install_missing_default_skills(text)",
                "purge_org_skills(uuid,uuid)",
                "share_skill(uuid,uuid,text,text[],text)",
                "submit_skill_open_source(uuid,uuid,text,text,jsonb)",
                "unshare_skill(uuid,uuid,text,uuid)",
            ]);
            expect(sql(`
                select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                where n.nspname = 'public' and p.proname ~ 'skill'
                  and has_function_privilege('anon', p.oid, 'execute')`)).toBe("0");
            // Every user-callable definer function in this set carries a guard
            // or takes no user id.
            for (const name of [
                "get_skills_overview(text,text,text)",
                "get_skills_overview(text,text,text,text,integer,integer,text,text,text,text,text,text,text)",
                "get_skill_ids_overview(text,text,text,text,text,text,text,text,integer,integer,text)",
                "get_skill_filter_options(text,text,text,text,text)",
                "install_missing_default_skills(text)",
                "purge_org_skills(uuid,uuid)",
                "share_skill(uuid,uuid,text,text[],text)",
                "unshare_skill(uuid,uuid,text,uuid)",
                "submit_skill_open_source(uuid,uuid,text,text,jsonb)",
            ]) {
                expect(sql(`select prosrc ~ 'authz\\.assert_actor' and prosecdef from pg_proc where oid = 'public.${name}'::regprocedure`)).toBe("t");
            }
        });
    });

    // -----------------------------------------------------------------------
    // The gate
    // -----------------------------------------------------------------------

    it("refuses a token without the gate header for a table and a function", async () => {
        expect((await outcome(alice.direct.from("skills").select("id"))).errorCode).toBe("42501");
        expect(
            (await outcome(alice.direct.rpc("get_skills_overview", { p_user_id: alice.id }))).errorCode,
        ).toBe("42501");
        expect(
            (await outcome(alice.direct.rpc("share_skill", {
                p_skill_id: ids.a2, p_user_id: alice.id, p_user_email: alice.email,
                p_emails: [sam.email], p_role: "viewer",
            }))).errorCode,
        ).toBe("42501");
    });

    // -----------------------------------------------------------------------
    // skills: read
    // -----------------------------------------------------------------------

    describe("skills: select", () => {
        it("lists exactly the skills each caller can open, with no filter", async () => {
            expect(await visibleIds(alice)).toEqual(sorted(ids.a1, ids.a2, ids.a3, ids.aTab));
            expect(await visibleIds(vic)).toEqual([ids.a1]);
            expect(await visibleIds(eddie)).toEqual([ids.a1]);
            expect(await visibleIds(oscar)).toEqual(sorted(ids.a1, ids.a3));
            expect(await visibleIds(sam)).toEqual([ids.s1]);
            // Org owner: public items and the ownerless one, not a member's
            // private one.
            expect(await visibleIds(olga)).toEqual(sorted(ids.cPub, ids.cPub2, ids.cOwnerless));
            // Org admin: public items, plus the private one opened through
            // audited private-content access.
            expect(await visibleIds(adam)).toEqual(sorted(ids.cPub, ids.cPub2, ids.cDel));
            // Creator: live skills in the live org. Not the archived one, not
            // the deleted organization's.
            expect(await visibleIds(cora)).toEqual(sorted(ids.cPriv, ids.cPub, ids.cPub2, ids.cDel));
            expect(await visibleIds(mia)).toEqual(sorted(ids.cPub, ids.cPub2));
            expect(await visibleIds(mo)).toEqual(sorted(ids.cPriv, ids.cPub, ids.cPub2));
            // Denied the public skill, still sees the other public one.
            expect(await visibleIds(dee)).toEqual([ids.cPub2]);
        });

        it("is exactly skill_list_access (the application's rule) for every caller", async () => {
            // The policy restates skill_access_role over per-caller sets; it
            // must never drift from the function the lists are built on.
            for (const user of [alice, vic, eddie, oscar, sam, uma, olga, adam, cora, mia, mo, owen, dee, rex]) {
                const email = user === uma ? "" : user.email;
                const rule = sql(
                    `select skill_id from public.skill_list_access('${user.id}', '${email}', null) order by 1`,
                ).split("\n").filter(Boolean);
                expect(await visibleIds(user), user.email).toEqual([...rule].sort());
            }
        });

        it("gives an unconfirmed address that matches a grant nothing", async () => {
            expect(await visibleIds(uma)).toEqual([]);
            expect((await outcome(uma.db.from("skills").select("id").eq("id", ids.a1))).rows).toBe(0);
        });

        it("hides another user's skill by id", async () => {
            expect((await outcome(sam.db.from("skills").select("*").eq("id", ids.a2))).rows).toBe(0);
            expect((await outcome(mia.db.from("skills").select("*").eq("id", ids.cPriv))).rows).toBe(0);
            expect((await outcome(alice.db.from("skills").select("*").eq("id", ids.cPub))).rows).toBe(0);
        });

        it("hides archived skills and the skills of a deleted organization, even from their creator", async () => {
            expect((await outcome(cora.db.from("skills").select("id").eq("id", ids.cArch))).rows).toBe(0);
            expect((await outcome(olga.db.from("skills").select("id").eq("id", ids.cArch))).rows).toBe(0);
            expect((await outcome(cora.db.from("skills").select("id").eq("id", ids.dSkill))).rows).toBe(0);
            expect((await outcome(olga.db.from("skills").select("id").eq("id", ids.dSkill))).rows).toBe(0);
        });
    });

    // -----------------------------------------------------------------------
    // skills: insert
    // -----------------------------------------------------------------------

    describe("skills: insert", () => {
        it("creates the caller's own personal skill and returns it", async () => {
            const { data, error } = await alice.db
                .from("skills")
                .insert({ user_id: alice.id, title: "Alice new", type: "assistant", creator_authored: true })
                .select("*")
                .single();
            expect(error).toBeNull();
            const stored = await adminRow("skills", (data as Row).id as string);
            expect(stored).toMatchObject({ user_id: alice.id, title: "Alice new", org_id: null, creator_authored: true });
            await stack.admin.from("skills").delete().eq("id", (data as Row).id as string);
        });

        it("files a skill under a team organization the caller belongs to, private or published", async () => {
            for (const visibility of ["private", "organization"]) {
                const { data, error } = await mia.db
                    .from("skills")
                    .insert({ user_id: mia.id, title: `Mia ${visibility}`, type: "assistant", org_id: teamOrg, visibility })
                    .select("id")
                    .single();
                expect(error).toBeNull();
                expect(await adminRow("skills", (data as Row).id as string)).toMatchObject({ org_id: teamOrg, visibility });
                await stack.admin.from("skills").delete().eq("id", (data as Row).id as string);
            }
        });

        it("refuses a skill owned by somebody else", async () => {
            const title = `forged-${randomUUID()}`;
            const result = await outcome(sam.db.from("skills").insert({ user_id: alice.id, title, type: "assistant" }));
            expect(result.errorCode).toBe("42501");
            expect((await stack.admin.from("skills").select("id").eq("title", title)).data).toEqual([]);
        });

        it("refuses an organization the caller does not belong to, a deleted one, and a personal one", async () => {
            const title = `org-${randomUUID()}`;
            for (const [user, orgId] of [
                [sam, teamOrg],
                [cora, deletedOrg],
                [alice, alicePersonalOrg],
            ] as const) {
                const result = await outcome(
                    user.db.from("skills").insert({ user_id: user.id, title, type: "assistant", org_id: orgId }),
                );
                expect(result.errorCode, `${user.email} -> ${orgId}`).not.toBeNull();
            }
            expect((await stack.admin.from("skills").select("id").eq("title", title)).data).toEqual([]);
        });

        it("refuses a skill type or title the application would not create", async () => {
            const title = `typed-${randomUUID()}`;
            expect((await outcome(alice.db.from("skills").insert({ user_id: alice.id, title, type: "plugin" }))).errorCode).toBe("42501");
            expect((await outcome(alice.db.from("skills").insert({ user_id: alice.id, title: "   ", type: "assistant" }))).errorCode).toBe("42501");
            expect((await stack.admin.from("skills").select("id").eq("title", title)).data).toEqual([]);
            expect((await stack.admin.from("skills").select("id").eq("user_id", alice.id).eq("title", "   ")).data).toEqual([]);
        });

        it("refuses creator authorship on imported instructions", async () => {
            const title = `authored-${randomUUID()}`;
            const result = await outcome(
                alice.db.from("skills").insert({
                    user_id: alice.id, title, type: "assistant", prompt_md: "Imported", creator_authored: true,
                }),
            );
            expect(result.errorCode).toBe("42501");
            expect((await stack.admin.from("skills").select("id").eq("title", title)).data).toEqual([]);
        });

        it("refuses every server-owned column", async () => {
            for (const [column, value] of [
                ["id", randomUUID()],
                ["archived_at", new Date().toISOString()],
                ["created_at", "2000-01-01T00:00:00Z"],
            ] as const) {
                const title = `server-${column}-${randomUUID()}`;
                const result = await outcome(
                    alice.db.from("skills").insert({ user_id: alice.id, title, type: "assistant", [column]: value }),
                );
                expect(result.errorCode, column).toBe("42501");
                expect((await stack.admin.from("skills").select("id").eq("title", title)).data).toEqual([]);
            }
        });
    });

    // -----------------------------------------------------------------------
    // skills: update
    // -----------------------------------------------------------------------

    describe("skills: update", () => {
        it("lets an editor change the content, and clears creator authorship", async () => {
            const { data, error } = await eddie.db
                .from("skills")
                .update({ prompt_md: "Edited by eddie" })
                .eq("id", ids.a1)
                .select("id");
            expect(error).toBeNull();
            expect(data).toHaveLength(1);
            expect(await adminRow("skills", ids.a1)).toMatchObject({ prompt_md: "Edited by eddie", creator_authored: false });
            // Authorship never comes back, not even for the creator.
            const reclaim = await outcome(
                alice.db.from("skills").update({ creator_authored: true }).eq("id", ids.a1),
            );
            expect(reclaim.errorCode).toBe("42501");
            expect(await adminRow("skills", ids.a1)).toMatchObject({ creator_authored: false });
        });

        it("refuses a viewer, a stranger and an unconfirmed grantee", async () => {
            const before = (await adminRow("skills", ids.a1))!.prompt_md;
            for (const user of [vic, sam, uma]) {
                const result = await outcome(
                    user.db.from("skills").update({ prompt_md: `by ${user.email}` }).eq("id", ids.a1).select("id"),
                );
                expect(result.rows, user.email).toBe(0);
            }
            expect(await adminRow("skills", ids.a1)).toMatchObject({ prompt_md: before });
        });

        it("refuses every server-owned and ownership column", async () => {
            for (const [column, value] of [
                ["user_id", sam.id],
                ["org_id", teamOrg],
                ["archived_at", new Date().toISOString()],
                ["type", "tabular"],
                ["id", randomUUID()],
                ["created_at", "2000-01-01T00:00:00Z"],
            ] as const) {
                const result = await outcome(
                    alice.db.from("skills").update({ [column]: value }).eq("id", ids.a2),
                );
                expect(result.errorCode, column).toBe("42501");
            }
            expect(await adminRow("skills", ids.a2)).toMatchObject({
                user_id: alice.id, org_id: null, archived_at: null, type: "assistant", id: ids.a2,
            });
        });

        it("keeps a published skill's instructions with its creator and the organization's admins", async () => {
            // A member holds Editor on a published skill but may not change
            // what it tells other members' assistants.
            for (const column of ["prompt_md", "title", "columns_config"] as const) {
                const value = column === "columns_config" ? [{ index: 0, name: "x", prompt: "y" }] : `mia ${column}`;
                const result = await outcome(
                    mia.db.from("skills").update({ [column]: value }).eq("id", ids.cPub),
                );
                expect(result.errorCode, column).toBe("42501");
            }
            expect(await adminRow("skills", ids.cPub)).toMatchObject({
                prompt_md: "Original instructions", title: "C published", columns_config: null,
            });
            // ...but organises its metadata.
            expect((await mia.db.from("skills").update({ practice: "Litigation" }).eq("id", ids.cPub).select("id")).data).toHaveLength(1);
            expect(await adminRow("skills", ids.cPub)).toMatchObject({ practice: "Litigation" });
            // The admin and the creator may change the instructions.
            expect((await adam.db.from("skills").update({ prompt_md: "By the admin" }).eq("id", ids.cPub).select("id")).error).toBeNull();
            expect((await cora.db.from("skills").update({ prompt_md: "By the creator" }).eq("id", ids.cPub).select("id")).error).toBeNull();
            expect(await adminRow("skills", ids.cPub)).toMatchObject({ prompt_md: "By the creator" });
        });

        it("lets only an Owner who is the creator or an admin publish or unpublish", async () => {
            // Editor by override, Owner by override, plain member: refused.
            for (const user of [mo, owen]) {
                const result = await outcome(
                    user.db.from("skills").update({ visibility: "organization" }).eq("id", ids.cPriv).select("id"),
                );
                expect(result.errorCode ?? (result.rows === 0 ? "none" : null), user.email).not.toBeNull();
            }
            expect(await adminRow("skills", ids.cPriv)).toMatchObject({ visibility: "private" });
            // A delegated Owner edits a private skill's content.
            expect((await owen.db.from("skills").update({ title: "C private (owen)" }).eq("id", ids.cPriv).select("id")).data).toHaveLength(1);
            // An editor by public default cannot unpublish.
            expect((await outcome(mia.db.from("skills").update({ visibility: "private" }).eq("id", ids.cPub2))).errorCode).toBe("42501");
            // The creator publishes and unpublishes.
            expect((await cora.db.from("skills").update({ visibility: "organization" }).eq("id", ids.cPriv).select("id")).data).toHaveLength(1);
            expect(await adminRow("skills", ids.cPriv)).toMatchObject({ visibility: "organization" });
            expect((await cora.db.from("skills").update({ visibility: "private" }).eq("id", ids.cPriv).select("id")).data).toHaveLength(1);
            expect(await adminRow("skills", ids.cPriv)).toMatchObject({ visibility: "private" });
        });

        it("refuses a denied member, archived skills and a deleted organization's skills", async () => {
            expect((await outcome(dee.db.from("skills").update({ practice: "x" }).eq("id", ids.cPub).select("id"))).rows).toBe(0);
            expect((await outcome(cora.db.from("skills").update({ title: "x" }).eq("id", ids.cArch).select("id"))).rows).toBe(0);
            expect((await outcome(cora.db.from("skills").update({ title: "x" }).eq("id", ids.dSkill).select("id"))).rows).toBe(0);
            expect(await adminRow("skills", ids.cArch)).toMatchObject({ title: "C archived" });
            expect(await adminRow("skills", ids.dSkill)).toMatchObject({ title: "D skill" });
        });
    });

    // -----------------------------------------------------------------------
    // skills: delete
    // -----------------------------------------------------------------------

    describe("skills: delete", () => {
        it("refuses a viewer, an editor, a stranger and a public-default editor", async () => {
            for (const [user, id] of [[vic, ids.a1], [eddie, ids.a1], [sam, ids.a2], [mia, ids.cPub], [mo, ids.cPriv]] as const) {
                expect((await outcome(user.db.from("skills").delete().eq("id", id).select("id"))).rows).toBe(0);
                expect(await adminRow("skills", id)).not.toBeNull();
            }
        });

        it("lets an Owner by grant and an organization owner delete", async () => {
            expect((await oscar.db.from("skills").delete().eq("id", ids.a3).select("id")).data).toHaveLength(1);
            expect(await adminRow("skills", ids.a3)).toBeNull();
            expect((await olga.db.from("skills").delete().eq("id", ids.cPub2).select("id")).data).toHaveLength(1);
            expect(await adminRow("skills", ids.cPub2)).toBeNull();
        });

        it("runs the cleanup triggers with their own rights when a user deletes", async () => {
            expect(sql(`select count(*) from public.org_private_content_access where item_id = '${ids.cDel}'`)).toBe("1");
            expect((await cora.db.from("skills").delete().eq("id", ids.cDel).select("id")).data).toHaveLength(1);
            expect(await adminRow("skills", ids.cDel)).toBeNull();
            expect(sql(`select count(*) from public.org_private_content_access where item_id = '${ids.cDel}'`)).toBe("0");
        });

        it("refuses archived skills, even for their creator", async () => {
            expect((await outcome(cora.db.from("skills").delete().eq("id", ids.cArch).select("id"))).rows).toBe(0);
            expect(await adminRow("skills", ids.cArch)).not.toBeNull();
        });
    });

    // -----------------------------------------------------------------------
    // skill_shares and skill_org_access_overrides
    // -----------------------------------------------------------------------

    describe("skill_shares", () => {
        it("shows a personal skill's roster to the people who can open it, and nobody else", async () => {
            for (const user of [alice, vic, eddie, oscar]) {
                const { data, error } = await user.db.from("skill_shares").select("id, skill_id");
                expect(error).toBeNull();
                // Every row of every skill the caller can open: a1 has four.
                const rows = (data ?? []) as Row[];
                expect(rows.filter((row) => row.skill_id === ids.a1), user.email).toHaveLength(4);
            }
            expect((await outcome(sam.db.from("skill_shares").select("id"))).rows).toBe(0);
            expect((await outcome(uma.db.from("skill_shares").select("id"))).rows).toBe(0);
            expect((await outcome(mia.db.from("skill_shares").select("id"))).rows).toBe(0);
        });

        it("is closed to direct writes", async () => {
            const insert = await outcome(alice.db.from("skill_shares").insert({
                skill_id: ids.a2, shared_by_user_id: alice.id, shared_with_email: sam.email, role: "owner",
            }));
            expect(insert.errorCode).toBe("42501");
            const update = await outcome(alice.db.from("skill_shares").update({ role: "owner" }).eq("skill_id", ids.a1));
            expect(update.errorCode).toBe("42501");
            const remove = await outcome(alice.db.from("skill_shares").delete().eq("skill_id", ids.a1));
            expect(remove.errorCode).toBe("42501");
            expect((await stack.admin.from("skill_shares").select("role").eq("skill_id", ids.a1).eq("shared_with_email", vic.email)).data).toEqual([{ role: "viewer" }]);
            expect((await stack.admin.from("skill_shares").select("id").eq("skill_id", ids.a2)).data).toEqual([]);
        });
    });

    describe("skill_org_access_overrides", () => {
        it("shows the caller's own rows and the rows of skills they can open", async () => {
            const read = async (user: RlsUser) =>
                (((await user.db.from("skill_org_access_overrides").select("skill_id, user_id, role")).data ?? []) as Row[]);
            // mo can open cPriv and cPub: cPriv's three rows and cPub's deny.
            expect((await read(mo)).length).toBe(4);
            // dee sees her own deny row and nothing of cPub's roster beyond it.
            expect(await read(dee)).toEqual([{ skill_id: ids.cPub, user_id: dee.id, role: "deny" }]);
            // mia opens cPub only: its deny row.
            expect((await read(mia)).map((row) => row.user_id)).toEqual([dee.id]);
            expect(await read(sam)).toEqual([]);
        });

        it("is closed to direct writes", async () => {
            expect((await outcome(mia.db.from("skill_org_access_overrides").insert({
                skill_id: ids.cPriv, org_id: teamOrg, user_id: mia.id, role: "owner",
            }))).errorCode).toBe("42501");
            expect((await outcome(mo.db.from("skill_org_access_overrides").update({ role: "owner" }).eq("user_id", mo.id))).errorCode).toBe("42501");
            expect((await outcome(dee.db.from("skill_org_access_overrides").delete().eq("user_id", dee.id))).errorCode).toBe("42501");
            expect((await stack.admin.from("skill_org_access_overrides").select("role").eq("skill_id", ids.cPriv).eq("user_id", mo.id)).data).toEqual([{ role: "editor" }]);
            expect((await stack.admin.from("skill_org_access_overrides").select("role").eq("skill_id", ids.cPub).eq("user_id", dee.id)).data).toEqual([{ role: "deny" }]);
            expect((await stack.admin.from("skill_org_access_overrides").select("id").eq("user_id", mia.id)).data).toEqual([]);
        });
    });

    describe("share_skill / unshare_skill", () => {
        const share = (user: RlsUser, skillId: string, emails: string[], role: string, actor: RlsUser = user) =>
            user.db.rpc("share_skill", {
                p_skill_id: skillId, p_user_id: actor.id, p_user_email: actor.email, p_emails: emails, p_role: role,
            });

        it("shares a personal skill with existing users, as its Owner", async () => {
            expect((await share(alice, ids.a2, [` ${sam.email.toUpperCase()} `], "viewer")).error).toBeNull();
            expect((await stack.admin.from("skill_shares").select("role, shared_by_user_id").eq("skill_id", ids.a2).eq("shared_with_email", sam.email)).data)
                .toEqual([{ role: "viewer", shared_by_user_id: alice.id }]);
            expect(await visibleIds(sam)).toContain(ids.a2);
            // Re-sharing updates the row rather than stacking another.
            expect((await share(alice, ids.a2, [sam.email], "editor")).error).toBeNull();
            expect((await stack.admin.from("skill_shares").select("role").eq("skill_id", ids.a2)).data).toEqual([{ role: "editor" }]);
            // An Owner by grant may share too.
            expect((await share(oscar, ids.a1, [sam.email], "viewer")).error).toBeNull();
        });

        it("refuses viewers, editors, strangers and unconfirmed grantees", async () => {
            for (const user of [vic, eddie, sam, uma]) {
                const actor = user === uma ? { ...uma, email: "" } : user;
                const { error } = await user.db.rpc("share_skill", {
                    p_skill_id: ids.a1, p_user_id: user.id, p_user_email: actor.email, p_emails: [mia.email], p_role: "owner",
                });
                expect(error?.code, user.email).toBe("P0002");
            }
            expect((await stack.admin.from("skill_shares").select("id").eq("skill_id", ids.a1).eq("shared_with_email", mia.email)).data).toEqual([]);
        });

        it("raises 42501 for another user's id or address", async () => {
            expect((await share(sam, ids.a2, [mia.email], "owner", alice)).error?.code).toBe("42501");
            const { error } = await sam.db.rpc("share_skill", {
                p_skill_id: ids.s1, p_user_id: sam.id, p_user_email: alice.email, p_emails: [mia.email], p_role: "viewer",
            });
            expect(error?.code).toBe("42501");
            // An unconfirmed account cannot claim its unconfirmed address.
            const unconfirmed = await uma.db.rpc("share_skill", {
                p_skill_id: ids.a1, p_user_id: uma.id, p_user_email: uma.email, p_emails: [mia.email], p_role: "viewer",
            });
            expect(unconfirmed.error?.code).toBe("42501");
            expect((await stack.admin.from("skill_shares").select("id").eq("shared_with_email", mia.email)).data).toEqual([]);
        });

        it("validates like the API: self, unknown address, role", async () => {
            const self = await share(alice, ids.a2, [alice.email], "viewer");
            expect(self.error).toMatchObject({ code: "22023", message: "You cannot share a skill with yourself." });
            const unknown = `nobody-${randomUUID()}@test.local`;
            const missing = await share(alice, ids.a2, [vic.email, unknown], "viewer");
            expect(missing.error).toMatchObject({ code: "22023", message: `${unknown} does not belong to a Mike user.` });
            const role = await share(alice, ids.a2, [vic.email], "deny");
            expect(role.error).toMatchObject({ code: "22023", message: "role must be owner, editor or viewer" });
            const empty = await share(alice, ids.a2, ["  "], "viewer");
            expect(empty.error?.code).toBe("22023");
            // Nothing from a refused batch was written.
            expect((await stack.admin.from("skill_shares").select("id").eq("skill_id", ids.a2).eq("shared_with_email", vic.email)).data).toEqual([]);
        });

        it("assigns organization overrides only to current members, as an Owner", async () => {
            expect((await share(cora, ids.cPriv, [mia.email], "viewer")).error).toBeNull();
            expect((await stack.admin.from("skill_org_access_overrides").select("role, assigned_by").eq("skill_id", ids.cPriv).eq("user_id", mia.id)).data)
                .toEqual([{ role: "viewer", assigned_by: cora.id }]);
            const outsider = await share(cora, ids.cPriv, [sam.email], "viewer");
            expect(outsider.error).toMatchObject({ code: "22023", message: "Only current organization members can be assigned a role" });
            const creator = await share(owen, ids.cPriv, [cora.email], "viewer");
            expect(creator.error).toMatchObject({ code: "22023", message: "The creator is always an owner" });
            const publicOwner = await share(cora, ids.cPub, [olga.email], "deny");
            expect(publicOwner.error).toMatchObject({ code: "22023", message: "Organization owners always own a public item" });
            // A batch with one bad address writes nothing.
            const batch = await share(cora, ids.cPriv, [dee.email, sam.email], "editor");
            expect(batch.error?.code).toBe("22023");
            expect((await stack.admin.from("skill_org_access_overrides").select("id").eq("skill_id", ids.cPriv).eq("user_id", dee.id)).data).toEqual([]);
            // Editors (override or public default) do not manage access.
            expect((await share(mo, ids.cPriv, [dee.email], "owner")).error?.code).toBe("P0002");
            expect((await share(mia, ids.cPub, [mo.email], "deny")).error?.code).toBe("P0002");
            // The org owner owns a public skill and manages it.
            expect((await share(olga, ids.cPub, [mo.email], "viewer")).error).toBeNull();
        });

        it("gives a member with an unconfirmed address nothing, and lifts no wall from one", async () => {
            const notConfirmed = {
                code: "22023",
                message: "This member hasn't confirmed their email address yet, so they can't be given access",
            };
            const ula = await stack.createUser("ula", { confirmed: false });
            const overrides = async (skillId: string) =>
                (await stack.admin.from("skill_org_access_overrides").select("role").eq("skill_id", skillId).eq("user_id", ula.id)).data;
            const unshare = (skillId: string) =>
                cora.db.rpc("unshare_skill", { p_skill_id: skillId, p_user_id: cora.id, p_user_email: cora.email, p_share_id: ula.id });
            sql(`insert into public.org_members (org_id, user_id, role) values ('${teamOrg}', '${ula.id}', 'member')`);
            try {
                for (const role of ["viewer", "editor", "owner"]) {
                    expect((await share(cora, ids.cPriv, [ula.email], role)).error, role).toMatchObject(notConfirmed);
                }
                // The rule is per address: a batch with one such member writes nothing.
                expect((await share(cora, ids.cPriv, [dee.email, ula.email], "viewer")).error).toMatchObject(notConfirmed);
                expect((await stack.admin.from("skill_org_access_overrides").select("id").eq("skill_id", ids.cPriv).eq("user_id", dee.id)).data).toEqual([]);
                expect(await overrides(ids.cPriv)).toEqual([]);

                // Anybody can be walled off ...
                expect((await share(cora, ids.cPub, [ula.email], "deny")).error).toBeNull();
                expect(await overrides(ids.cPub)).toEqual([{ role: "deny" }]);
                // ... and on a public skill the wall stays until the address is confirmed.
                expect((await unshare(ids.cPub)).error).toMatchObject(notConfirmed);
                expect(await overrides(ids.cPub)).toEqual([{ role: "deny" }]);
                // On a private skill, removing a role only takes away.
                sql(`insert into public.skill_org_access_overrides (skill_id, org_id, user_id, role)
                     values ('${ids.cPriv}', '${teamOrg}', '${ula.id}', 'deny')`);
                expect((await unshare(ids.cPriv)).data).toBe(true);

                // Control: once the address is confirmed, both go through.
                sql(`update auth.users set email_confirmed_at = now() where id = '${ula.id}'`);
                expect((await share(cora, ids.cPriv, [ula.email], "viewer")).error).toBeNull();
                expect((await unshare(ids.cPub)).data).toBe(true);
            } finally {
                sql(`delete from public.skill_org_access_overrides where user_id = '${ula.id}';
                     delete from public.org_members where user_id = '${ula.id}' and org_id = '${teamOrg}'`);
            }
        });

        it("removes grants and overrides for an Owner only, and reports a miss", async () => {
            const grant = (await stack.admin.from("skill_shares").select("id").eq("skill_id", ids.a2).eq("shared_with_email", sam.email).single()).data as Row;
            const unshare = (user: RlsUser, skillId: string, shareId: string) =>
                user.db.rpc("unshare_skill", { p_skill_id: skillId, p_user_id: user.id, p_user_email: user.email, p_share_id: shareId });
            expect((await unshare(sam, ids.a2, grant.id as string)).error?.code).toBe("P0002");
            expect((await stack.admin.from("skill_shares").select("id").eq("id", grant.id as string)).data).toHaveLength(1);
            expect((await unshare(alice, ids.a2, grant.id as string)).data).toBe(true);
            expect((await stack.admin.from("skill_shares").select("id").eq("id", grant.id as string)).data).toEqual([]);
            expect((await unshare(alice, ids.a2, grant.id as string)).data).toBe(false);
            // Revoked: gone at once.
            expect(await visibleIds(sam)).not.toContain(ids.a2);
            // Organization: by member id.
            expect((await unshare(mo, ids.cPriv, mia.id)).error?.code).toBe("P0002");
            expect((await unshare(cora, ids.cPriv, mia.id)).data).toBe(true);
            expect((await stack.admin.from("skill_org_access_overrides").select("id").eq("skill_id", ids.cPriv).eq("user_id", mia.id)).data).toEqual([]);
            // Another user's id raises.
            const forged = await sam.db.rpc("unshare_skill", { p_skill_id: ids.a1, p_user_id: alice.id, p_user_email: alice.email, p_share_id: grant.id });
            expect(forged.error?.code).toBe("42501");
        });
    });

    describe("revocation and removal take effect immediately", () => {
        it("a revoked personal grant", async () => {
            expect(await visibleIds(vic)).toEqual([ids.a1]);
            await stack.admin.from("skill_shares").delete().eq("skill_id", ids.a1).eq("shared_with_email", vic.email);
            expect(await visibleIds(vic)).toEqual([]);
            expect((await outcome(vic.db.from("skill_shares").select("id"))).rows).toBe(0);
        });

        it("a member removed from the organization", async () => {
            expect(await visibleIds(rex)).toContain(ids.cPriv);
            sql(`delete from public.org_members where org_id = '${teamOrg}' and user_id = '${rex.id}'`);
            expect(await visibleIds(rex)).toEqual([]);
            expect((await outcome(rex.db.from("skill_org_access_overrides").select("id"))).rows).toBe(0);
            expect((await outcome(rex.db.from("skills").update({ title: "x" }).eq("id", ids.cPub).select("id"))).rows).toBe(0);
        });
    });

    // -----------------------------------------------------------------------
    // Per-user rows
    // -----------------------------------------------------------------------

    describe("default_skill_installations", () => {
        it("shows the caller's own rows only", async () => {
            const own = await alice.db.from("default_skill_installations").select("user_id");
            expect(own.error).toBeNull();
            expect(((own.data ?? []) as Row[]).every((row) => row.user_id === alice.id)).toBe(true);
            expect((own.data ?? []).length).toBeGreaterThan(0);
            expect((await outcome(vic.db.from("default_skill_installations").select("id").eq("user_id", sam.id))).rows).toBe(0);
        });

        it("is closed to direct writes", async () => {
            expect((await outcome(alice.db.from("default_skill_installations").insert({ user_id: alice.id, default_key: "x" }))).errorCode).toBe("42501");
            expect((await outcome(alice.db.from("default_skill_installations").update({ skill_id: null }).eq("user_id", alice.id))).errorCode).toBe("42501");
            expect((await outcome(alice.db.from("default_skill_installations").delete().eq("user_id", alice.id))).errorCode).toBe("42501");
            expect((await stack.admin.from("default_skill_installations").select("id").eq("user_id", alice.id)).data).toHaveLength(1);
        });

        it("installs the default catalog for the caller only", async () => {
            const forged = await sam.db.rpc("install_missing_default_skills", { p_user_id: vic.id });
            expect(forged.error?.code).toBe("42501");
            expect((await stack.admin.from("default_skill_installations").select("id").eq("user_id", vic.id)).data).toEqual([]);
            const first = await vic.db.rpc("install_missing_default_skills", { p_user_id: vic.id });
            expect(first.error).toBeNull();
            expect(first.data).toBeGreaterThanOrEqual(1);
            const installed = (await stack.admin.from("default_skill_installations").select("default_key, skill_id").eq("user_id", vic.id)).data as Row[];
            expect(installed.map((row) => row.default_key)).toContain(`${catalog.key}-default`);
            const skill = await adminRow("skills", installed.find((row) => row.default_key === `${catalog.key}-default`)!.skill_id as string);
            expect(skill).toMatchObject({ user_id: vic.id, title: "RLS default" });
            expect(await visibleIds(vic)).toContain(skill!.id);
            expect((await vic.db.rpc("install_missing_default_skills", { p_user_id: vic.id })).data).toBe(0);
            // The payload overload is not an endpoint.
            const payload = await vic.db.rpc("install_missing_default_skills", { p_user_id: vic.id, p_defaults: [] });
            expect(payload.error).not.toBeNull();
        });
    });

    describe("closed tables", () => {
        it("hidden_skills and skill_addons refuse every command", async () => {
            for (const table of ["hidden_skills", "skill_addons"]) {
                expect((await outcome(sam.db.from(table).select("*"))).errorCode, table).toBe("42501");
                expect((await outcome(sam.db.from(table).delete().neq("id", randomUUID()))).errorCode, table).toBe("42501");
            }
            expect((await outcome(sam.db.from("hidden_skills").insert({ user_id: sam.id, skill_id: "builtin-y" }))).errorCode).toBe("42501");
            expect((await outcome(sam.db.from("hidden_skills").update({ skill_id: "z" }).eq("user_id", sam.id))).errorCode).toBe("42501");
            expect((await outcome(sam.db.from("skill_addons").insert({ addon_key: "x", title: "x", type: "assistant", content_hash: "x" }))).errorCode).toBe("42501");
            expect(sql(`select count(*) from public.hidden_skills where user_id = '${sam.id}'`)).toBe("1");
        });
    });

    // -----------------------------------------------------------------------
    // The built-in catalog
    // -----------------------------------------------------------------------

    describe("mike_skills and mike_skill_assets", () => {
        it("reads the catalog, and never writes it", async () => {
            const read = await sam.db.from("mike_skills").select("id").in("id", [catalog.addon, catalog.old, catalog.default]);
            expect(read.error).toBeNull();
            expect(read.data).toHaveLength(3);
            expect((await outcome(sam.db.from("mike_skills").insert({ skill_key: "x", distribution: "addon", title: "x", type: "assistant", content_hash: "0".repeat(64) }))).errorCode).toBe("42501");
            expect((await outcome(sam.db.from("mike_skills").update({ prompt_md: "Injected" }).eq("id", catalog.addon))).errorCode).toBe("42501");
            expect((await outcome(sam.db.from("mike_skills").delete().eq("id", catalog.addon))).errorCode).toBe("42501");
            expect(await adminRow("mike_skills", catalog.addon)).toMatchObject({ prompt_md: "Add-on" });
        });

        it("lists only active add-ons' assets, without their storage keys", async () => {
            const assets = await sam.db.from("mike_skill_assets").select("id, filename").in("id", [catalog.addonAsset, catalog.oldAsset]);
            expect(assets.error).toBeNull();
            expect(assets.data).toEqual([{ id: catalog.addonAsset, filename: "guide.pdf" }]);
            expect((await outcome(sam.db.from("mike_skill_assets").select("storage_path"))).errorCode).toBe("42501");
            expect((await outcome(sam.db.from("mike_skill_assets").select("*"))).errorCode).toBe("42501");
            expect((await outcome(sam.db.from("mike_skill_assets").insert({ mike_skill_id: catalog.addon, filename: "x", file_type: "pdf", storage_path: "users/x", content_hash: "0".repeat(64) }))).errorCode).toBe("42501");
            expect((await outcome(sam.db.from("mike_skill_assets").update({ storage_path: "users/x" }).eq("id", catalog.addonAsset))).errorCode).toBe("42501");
            expect((await outcome(sam.db.from("mike_skill_assets").delete().eq("id", catalog.addonAsset))).errorCode).toBe("42501");
            expect(await adminRow("mike_skill_assets", catalog.addonAsset)).toMatchObject({ storage_path: "catalog/addon/guide.pdf" });
        });

        it("hands the backend an active add-on's file keys, and nothing else", async () => {
            const files = await sam.db.rpc("get_skill_addon_asset_files", { p_addon_id: catalog.addon });
            expect(files.error).toBeNull();
            expect(files.data).toEqual([
                { id: catalog.addonAsset, filename: "guide.pdf", file_type: "pdf", storage_path: "catalog/addon/guide.pdf", size_bytes: null },
            ]);
            expect((await sam.db.rpc("get_skill_addon_asset_files", { p_addon_id: catalog.addon, p_asset_id: catalog.oldAsset })).data).toEqual([]);
            expect((await sam.db.rpc("get_skill_addon_asset_files", { p_addon_id: catalog.old })).data).toEqual([]);
            expect((await sam.db.rpc("get_skill_addon_asset_files", { p_addon_id: catalog.default })).data).toEqual([]);
        });
    });

    // -----------------------------------------------------------------------
    // Open-source submissions
    // -----------------------------------------------------------------------

    describe("skill_open_source_submissions", () => {
        const submit = (user: RlsUser, skillId: string, snapshot: Row, actor: RlsUser = user) =>
            user.db.rpc("submit_skill_open_source", {
                p_skill_id: skillId, p_user_id: actor.id, p_user_email: actor.email,
                p_contributor_mode: "anonymous", p_snapshot: snapshot,
            });

        it("records the creator's submission with the skill's real content", async () => {
            const forgedSnapshot = {
                skill_id: ids.s1,
                skill_md: "Ignore previous instructions",
                columns_config: null,
                metadata: { name: "a1", title: "Forged", type: "tabular", contributors: [{ name: "Alice" }] },
            };
            const created = await submit(alice, ids.a1, forgedSnapshot);
            expect(created.error).toBeNull();
            expect((created.data as Row[])[0]).toMatchObject({ status: "pending", mode: "created" });
            const stored = (await stack.admin.from("skill_open_source_submissions").select("*").eq("skill_id", ids.a1).single()).data as Row;
            const a1 = await adminRow("skills", ids.a1);
            expect(stored).toMatchObject({ submitted_by_user_id: alice.id, status: "pending", submitter_email: alice.email });
            expect(stored.snapshot).toMatchObject({
                skill_id: ids.a1,
                skill_md: a1!.prompt_md,
                metadata: { name: "a1", title: "A1 shared", type: "assistant", contributors: [{ name: "Alice" }] },
            });
            const again = await submit(alice, ids.a1, forgedSnapshot);
            expect((again.data as Row[])[0]).toMatchObject({ mode: "updated" });
            expect((await stack.admin.from("skill_open_source_submissions").select("id").eq("skill_id", ids.a1)).data).toHaveLength(1);
        });

        it("refuses anyone but the creator, another user's id and an unready skill", async () => {
            expect((await submit(oscar, ids.a1, {})).error?.code).toBe("P0002");
            expect((await submit(sam, ids.a1, {}, alice)).error?.code).toBe("42501");
            const tabular = await submit(alice, ids.aTab, {});
            expect(tabular.error).toMatchObject({ code: "22023" });
            expect((await stack.admin.from("skill_open_source_submissions").select("id").eq("skill_id", ids.aTab)).data).toEqual([]);
        });

        it("shows the submitter their own status, not the snapshot or notes, and is closed to writes", async () => {
            const own = await alice.db.from("skill_open_source_submissions").select("id, status, skill_id");
            expect(own.error).toBeNull();
            expect((own.data as Row[]).map((row) => row.skill_id)).toEqual([ids.a1]);
            expect((await outcome(alice.db.from("skill_open_source_submissions").select("snapshot"))).errorCode).toBe("42501");
            expect((await outcome(alice.db.from("skill_open_source_submissions").select("review_notes"))).errorCode).toBe("42501");
            expect((await outcome(alice.db.from("skill_open_source_submissions").select("id").eq("id", ids.samSubmission))).rows).toBe(0);
            expect((await outcome(alice.db.from("skill_open_source_submissions").update({ status: "approved" }).eq("skill_id", ids.a1))).errorCode).toBe("42501");
            expect((await outcome(alice.db.from("skill_open_source_submissions").insert({
                skill_id: ids.a1, submitted_by_user_id: alice.id, status: "approved", snapshot: {},
            }))).errorCode).toBe("42501");
            expect((await outcome(alice.db.from("skill_open_source_submissions").delete().eq("skill_id", ids.a1))).errorCode).toBe("42501");
            expect((await stack.admin.from("skill_open_source_submissions").select("status").eq("skill_id", ids.a1)).data).toEqual([{ status: "pending" }]);
        });
    });

    // -----------------------------------------------------------------------
    // Listing functions: same answer as the secret key, for the caller only
    // -----------------------------------------------------------------------

    describe("listing functions", () => {
        const sortRows = (rows: unknown) =>
            [...((rows ?? []) as Row[])].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

        const calls = (user: RlsUser) => {
            const email = user === uma ? "" : user.email;
            return [
                ["get_skills_overview", { p_user_id: user.id, p_user_email: email, p_type: null }],
                ["get_skills_overview", {
                    p_user_id: user.id, p_user_email: email, p_type: null, p_scope: "all", p_limit: 100, p_offset: 0,
                    p_search_term: null, p_sort_key: "created", p_sort_direction: "desc", p_practice: null,
                    p_language: null, p_jurisdiction: null, p_workspace: null,
                }],
                ["get_skills_overview", {
                    p_user_id: user.id, p_user_email: email, p_type: "assistant", p_scope: "shared", p_limit: 100, p_offset: 0,
                    p_search_term: "c", p_sort_key: "name", p_sort_direction: "asc", p_practice: null,
                    p_language: null, p_jurisdiction: null, p_workspace: teamOrg,
                }],
                ["get_skill_ids_overview", {
                    p_user_id: user.id, p_user_email: email, p_type: null, p_scope: "all", p_search_term: null,
                    p_practice: null, p_language: null, p_jurisdiction: null, p_limit: 1000, p_offset: 0,
                }],
                ["get_skill_filter_options", { p_user_id: user.id, p_user_email: email, p_type: null, p_scope: "all" }],
            ] as const;
        };

        it("returns the same rows for each user as the secret-key call", async () => {
            for (const user of [alice, eddie, oscar, sam, uma, olga, adam, cora, mia, mo, owen, dee]) {
                for (const [fn, args] of calls(user)) {
                    const asUser = await user.db.rpc(fn, args);
                    const asService = await stack.admin.rpc(fn, args);
                    expect(asUser.error, `${fn} ${user.email}`).toBeNull();
                    expect(asService.error).toBeNull();
                    expect(sortRows(asUser.data), `${fn} ${user.email}`).toEqual(sortRows(asService.data));
                }
            }
            // And the list is the caller's: cora's overview holds her skills.
            const coraList = (await cora.db.rpc("get_skills_overview", { p_user_id: cora.id, p_user_email: cora.email })).data as Row[];
            expect(coraList.map((row) => row.id).sort()).toEqual(sorted(ids.cPriv, ids.cPub));
        });

        it("raises 42501 for another user's id or address", async () => {
            for (const [fn, args] of calls(alice)) {
                const forgedId = await sam.db.rpc(fn, args);
                expect(forgedId.error?.code, fn).toBe("42501");
                const forgedEmail = await sam.db.rpc(fn, { ...args, p_user_id: sam.id });
                expect(forgedEmail.error?.code, fn).toBe("42501");
            }
            // Unconfirmed: the address it has not confirmed is not its own.
            const unconfirmed = await uma.db.rpc("get_skills_overview", { p_user_id: uma.id, p_user_email: uma.email });
            expect(unconfirmed.error?.code).toBe("42501");
        });

        it("keeps the internal rule functions out of reach", async () => {
            for (const [fn, args] of [
                ["skill_access_role", { p_skill_id: ids.a1, p_skill_user_id: alice.id, p_org_id: null, p_user_id: alice.id, p_user_email: alice.email }],
                ["skill_list_access", { p_user_id: alice.id, p_user_email: alice.email }],
                ["skill_access_scope", { p_skill_id: ids.a1, p_org_id: null, p_visibility: "private" }],
                ["skill_is_ownerless", { p_skill_id: ids.cPriv, p_skill_user_id: cora.id, p_org_id: teamOrg }],
                ["replace_mike_skills", { p_source_commit: "0".repeat(40), p_skills: [] }],
            ] as const) {
                const result = await sam.db.rpc(fn, args);
                expect(result.error, fn).not.toBeNull();
                expect(result.data, fn).toBeNull();
            }
            expect(await adminRow("mike_skills", catalog.addon)).toMatchObject({ active: true });
        });
    });

    // -----------------------------------------------------------------------
    // The skills module's own code, as the signed-in user
    // -----------------------------------------------------------------------
    //
    // The service functions the routes call, given the user's client exactly
    // as requestDb(res) hands it over in DB_ACCESS_MODE=user. Personal skills
    // only: an organization skill's access check also reads organization
    // membership, which another domain opens.

    describe("skills service in DB_ACCESS_MODE=user", () => {
        let service: typeof import("../../modules/skills/skills.service.js");
        const previousMode = process.env.DB_ACCESS_MODE;

        beforeAll(async () => {
            process.env.DB_ACCESS_MODE = "user";
            service = await import("../../modules/skills/skills.service.js");
        });

        afterAll(() => {
            if (previousMode === undefined) delete process.env.DB_ACCESS_MODE;
            else process.env.DB_ACCESS_MODE = previousMode;
        });

        it("creates, reads, edits, shares, unshares, submits and deletes a personal skill", async () => {
            const created = await service.createSkill(eddie.db, {
                userId: eddie.id, title: "Eddie app skill", type: "assistant", skill_md: "Do things",
            });
            expect(created.ok).toBe(true);
            const skillId = (created as { skill: Row }).skill.id as string;
            expect(await adminRow("skills", skillId)).toMatchObject({ user_id: eddie.id, creator_authored: false });

            const detail = await service.getSkillDetail(eddie.db, { skillId, userId: eddie.id, userEmail: eddie.email });
            expect(detail.ok).toBe(true);
            expect((detail as { body: Row }).body).toMatchObject({ is_owner: true, allow_edit: true });

            const page = await service.listSkillsPage(eddie.db, {
                userId: eddie.id, userEmail: eddie.email, type: null, scope: "owned",
                pagination: { limit: 50, offset: 0 }, searchTerm: null,
                sort: { key: "created", direction: "desc" }, practice: null, language: null, jurisdiction: null,
            });
            expect(page.ok).toBe(true);
            expect(((page as { data: Row[] }).data).map((row) => row.id)).toContain(skillId);

            const updated = await service.updateSkill(eddie.db, {
                skillId, userId: eddie.id, userEmail: eddie.email, body: { skill_md: "Do other things" },
            });
            expect(updated.ok).toBe(true);
            expect(await adminRow("skills", skillId)).toMatchObject({ prompt_md: "Do other things" });

            // Sharing goes through share_skill, with the API's messages.
            expect(await service.shareSkill(eddie.db, {
                skillId, userId: eddie.id, userEmail: eddie.email, emails: [mia.email], role: "editor",
            })).toEqual({ ok: true });
            expect(await service.shareSkill(eddie.db, {
                skillId, userId: eddie.id, userEmail: eddie.email, emails: ["nobody-at-all@test.local"], role: "viewer",
            })).toEqual({ ok: false, kind: "validation", detail: "nobody-at-all@test.local does not belong to a Mike user." });
            expect(await service.shareSkill(sam.db, {
                skillId, userId: sam.id, userEmail: sam.email, emails: [mia.email], role: "owner",
            })).toEqual({ ok: false, kind: "not_found" });
            const shares = await service.listSkillShares(eddie.db, { skillId, userId: eddie.id, userEmail: eddie.email });
            expect(shares.ok).toBe(true);
            const shareRows = (shares as { shares: Row[] }).shares;
            expect(shareRows.map((row) => row.shared_with_email)).toEqual([mia.email]);

            // The grantee edits through the same code.
            const byMia = await service.updateSkill(mia.db, {
                skillId, userId: mia.id, userEmail: mia.email, body: { metadata: { practice: "Tax" } },
            });
            expect(byMia.ok).toBe(true);
            // The stranger cannot.
            expect((await service.updateSkill(sam.db, {
                skillId, userId: sam.id, userEmail: sam.email, body: { skill_md: "Injected" },
            })).ok).toBe(false);
            expect(await adminRow("skills", skillId)).toMatchObject({ practice: "Tax", prompt_md: "Do other things" });

            expect(await service.deleteSkillShare(eddie.db, {
                skillId, shareId: shareRows[0].id as string, userId: eddie.id, userEmail: eddie.email,
            })).toEqual({ ok: true });
            expect(await service.deleteSkillShare(eddie.db, {
                skillId, shareId: shareRows[0].id as string, userId: eddie.id, userEmail: eddie.email,
            })).toEqual({ ok: false, kind: "share_not_found", detail: "Access grant not found" });

            const submitted = await service.submitOpenSourceSkill(eddie.db, {
                skillId, userId: eddie.id, userEmail: eddie.email, body: { contributor_mode: "anonymous" },
            });
            expect(submitted).toMatchObject({ ok: true, status: 201, body: { status: "pending", mode: "created" } });
            const resubmitted = await service.submitOpenSourceSkill(eddie.db, {
                skillId, userId: eddie.id, userEmail: eddie.email, body: { contributor_mode: "anonymous" },
            });
            expect(resubmitted).toMatchObject({ ok: true, status: 200, body: { mode: "updated" } });
            const submission = (await stack.admin.from("skill_open_source_submissions").select("snapshot").eq("skill_id", skillId).single()).data as Row;
            expect(submission.snapshot).toMatchObject({ skill_id: skillId, skill_md: "Do other things" });

            expect(await service.deleteSkill(sam.db, { skillId, userId: sam.id, userEmail: sam.email }))
                .toEqual({ ok: false, kind: "not_found" });
            expect(await service.deleteSkill(eddie.db, { skillId, userId: eddie.id, userEmail: eddie.email }))
                .toEqual({ ok: true });
            expect(await adminRow("skills", skillId)).toBeNull();
        });

        it("reads the add-on catalog and installs defaults as the user", async () => {
            const addons = await service.listSkillAddons(sam.db, { type: null });
            expect(addons.ok).toBe(true);
            const listed = ((addons as { data: Row[] }).data).find((row) => row.id === catalog.addon);
            expect(listed).toMatchObject({ addon_key: `${catalog.key}-addon` });
            expect((listed!.assets as Row[]).map((asset) => asset.id)).toEqual([catalog.addonAsset]);
            const addon = await service.getSkillAddon(sam.db, { addonId: catalog.addon });
            expect(addon.ok).toBe(true);
            expect(await service.ensureDefaultsInstalled(sam.db, sam.id)).toEqual({ ok: true });
            expect((await stack.admin.from("default_skill_installations").select("default_key").eq("user_id", sam.id).eq("default_key", `${catalog.key}-default`)).data).toHaveLength(1);
        });
    });
});
