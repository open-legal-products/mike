import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
    createRlsStack,
    expectRefused,
    outcome,
    rlsStackAvailable,
    sql,
    type RlsStack,
    type RlsUser,
} from "../helpers/rlsStack";

// Connectors and integrations as the signed-in user (migration
// 20261229_21_rls_connectors.sql). Every table here holds, or controls the
// use of, a person's third-party credentials, and every connection is private
// to its person: no other user, an organization's owners and admins included,
// may see or use it. Runs against a real stack; see scripts/test-stack.sh.
const maybeDescribe = rlsStackAvailable ? describe : describe.skip;

const TABLES = [
    "user_mcp_connectors",
    "user_mcp_oauth_tokens",
    "user_mcp_oauth_states",
    "user_mcp_connector_tools",
    "user_mcp_tool_audit_logs",
    "user_google_workspace_tokens",
    "google_workspace_oauth_states",
    "user_google_drive_tokens",
] as const;

const CLOSED = [
    "user_mcp_oauth_tokens",
    "user_mcp_oauth_states",
    "user_google_workspace_tokens",
    "google_workspace_oauth_states",
    "user_google_drive_tokens",
] as const;

const FUNCTIONS = [
    "sync_user_mcp_connector_tools(uuid,uuid,jsonb)",
    "record_user_mcp_tool_call(uuid,uuid,uuid,text,text,text,text,integer,integer)",
    "user_mcp_oauth_tokens_for(uuid[])",
    "save_user_mcp_oauth_token(uuid,jsonb,boolean)",
    "delete_user_mcp_oauth_token(uuid)",
    "create_user_mcp_oauth_state(uuid,uuid,text,text,text,text,timestamptz)",
    "user_mcp_oauth_state(uuid,text)",
    "delete_user_mcp_oauth_state(uuid,text)",
    "google_drive_grant(uuid,uuid,boolean)",
    "update_google_drive_grant(uuid,uuid,jsonb,jsonb)",
    "delete_google_drive_grant(uuid,uuid,jsonb)",
    "google_workspace_grant(uuid,uuid,text,boolean)",
    "update_google_workspace_grant(uuid,uuid,text,jsonb,jsonb)",
    "delete_google_workspace_grant(uuid,uuid,text,uuid)",
    "create_google_oauth_state(uuid,uuid,text,text,text,text,text,timestamptz)",
    "google_oauth_state(uuid,text,text)",
    "cancel_google_oauth_state(uuid,uuid,text,text)",
    "complete_google_drive_oauth(text,jsonb)",
    "complete_google_workspace_oauth(text,text,jsonb)",
    "disconnect_google_drive(uuid,uuid)",
    "disconnect_google_workspace(uuid,text,uuid)",
] as const;

const q = (value: string | null) => (value === null ? "null" : `'${value.replace(/'/g, "''")}'`);
const later = () => new Date(Date.now() + 600_000).toISOString();
const hash = () => `hash-${randomUUID()}`;
/** The model-facing name a tool of this connector must carry. */
const toolName = (connectorId: string, name: string) =>
    `mcp_test_${name}_${connectorId.replace(/-/g, "").slice(0, 8)}`;

maybeDescribe("connectors and integrations: row-level security", () => {
    let stack: RlsStack;
    let alice: RlsUser; // owns personal and organization connections
    let bob: RlsUser; // a stranger with connections of his own
    let carol: RlsUser; // alice's colleague in the team organization
    let dave: RlsUser; // the organization's admin
    let olivia: RlsUser; // the organization's owner
    let unconfirmed: RlsUser; // signed in, address not confirmed

    const team = randomUUID(); // alice, carol, dave, olivia
    const gone = randomUUID(); // alice was a member; the organization is deleted
    const bobOrg = randomUUID(); // bob alone

    // MCP connectors
    let aPersonal = "";
    let aTeam = "";
    let aGone = "";
    let bPersonal = "";
    let cTeam = "";
    // tools
    let aTool = "";
    let aTeamTool = "";
    let bTool = "";

    const admin = () => stack.admin;
    const read = (statement: string) => sql(statement);

    function insertConnector(userId: string, orgId: string | null, name: string): string {
        return read(`insert into public.user_mcp_connectors (user_id, org_id, name, server_url, auth_type, encrypted_auth_config, auth_config_iv, auth_config_tag)
            values ('${userId}', ${q(orgId)}, ${q(name)}, 'https://mcp.example.com/${name}', 'bearer', 'ct-${name}', 'iv', 'tag') returning id`);
    }
    function insertTool(connectorId: string, name: string, write = true): string {
        return read(`insert into public.user_mcp_connector_tools (connector_id, tool_name, openai_tool_name, annotations, requires_confirmation)
            values ('${connectorId}', ${q(name)}, ${q(toolName(connectorId, name))}, '{}'::jsonb, ${write}) returning id`);
    }

    beforeAll(async () => {
        stack = createRlsStack();
        [alice, bob, carol, dave, olivia, unconfirmed] = await Promise.all([
            stack.createUser("conn-alice"),
            stack.createUser("conn-bob"),
            stack.createUser("conn-carol"),
            stack.createUser("conn-dave"),
            stack.createUser("conn-olivia"),
            stack.createUser("conn-unconfirmed", { confirmed: false }),
        ]);
        read(`insert into public.organizations (id, name, created_by) values
            ('${team}', 'Connectors team', '${olivia.id}'),
            ('${gone}', 'Deleted team', '${alice.id}'),
            ('${bobOrg}', 'Bob team', '${bob.id}')`);
        read(`insert into public.org_members (org_id, user_id, role) values
            ('${team}', '${olivia.id}', 'owner'),
            ('${team}', '${dave.id}', 'admin'),
            ('${team}', '${alice.id}', 'member'),
            ('${team}', '${carol.id}', 'member'),
            ('${gone}', '${alice.id}', 'owner'),
            ('${bobOrg}', '${bob.id}', 'owner')`);

        aPersonal = insertConnector(alice.id, null, "alice-personal");
        aTeam = insertConnector(alice.id, team, "alice-team");
        aGone = insertConnector(alice.id, gone, "alice-gone");
        bPersonal = insertConnector(bob.id, null, "bob-personal");
        cTeam = insertConnector(carol.id, team, "carol-team");
        aTool = insertTool(aPersonal, "send");
        aTeamTool = insertTool(aTeam, "post");
        insertTool(aGone, "old");
        bTool = insertTool(bPersonal, "delete_all");
        insertTool(cTeam, "list", false);

        read(`insert into public.user_mcp_oauth_tokens (connector_id, encrypted_access_token, access_token_iv, access_token_tag, client_id, token_endpoint) values
            ('${aPersonal}', 'alice-access-ct', 'iv', 'tag', 'alice-client', 'https://as.example.com/token'),
            ('${aGone}', 'alice-gone-ct', 'iv', 'tag', 'alice-client', 'https://as.example.com/token'),
            ('${bPersonal}', 'bob-access-ct', 'iv', 'tag', 'bob-client', 'https://as.example.com/token')`);
        read(`insert into public.user_mcp_tool_audit_logs (user_id, connector_id, tool_id, tool_name, openai_tool_name, status) values
            ('${alice.id}', '${aPersonal}', '${aTool}', 'send', 'x', 'ok'),
            ('${alice.id}', '${aPersonal}', '${aTool}', 'send', 'x', 'error'),
            ('${bob.id}', '${bPersonal}', '${bTool}', 'delete_all', 'y', 'ok')`);

        const token = (owner: string, org: string | null, label: string) =>
            `('${owner}', ${q(org)}, '${label}-access', 'iv', 'tag', '${label}-refresh', 'iv', 'tag', 'scope', now() + interval '1 hour', 'old@example.com')`;
        read(`insert into public.user_google_drive_tokens (user_id, org_id, encrypted_access_token, access_token_iv, access_token_tag, encrypted_refresh_token, refresh_token_iv, refresh_token_tag, scope, expires_at, account_email) values
            ${token(alice.id, null, "alice-drive")},
            ${token(alice.id, team, "alice-team-drive")},
            ${token(alice.id, gone, "alice-gone-drive")},
            ${token(bob.id, null, "bob-drive")}`);
        const grant = (owner: string, org: string | null, provider: string, label: string) =>
            `('${owner}', ${q(org)}, '${provider}', 'acct@example.com', 'sub-${label}', '${label}-access', 'iv', 'tag', '${label}-refresh', 'iv', 'tag', 'scope', now() + interval '1 hour')`;
        read(`insert into public.user_google_workspace_tokens (user_id, org_id, provider, account_email, account_id, encrypted_access_token, access_token_iv, access_token_tag, encrypted_refresh_token, refresh_token_iv, refresh_token_tag, scope, expires_at) values
            ${grant(alice.id, null, "gmail", "alice-gmail")},
            ${grant(alice.id, team, "google-calendar", "alice-team-cal")},
            ${grant(bob.id, null, "gmail", "bob-gmail")}`);

        // The deleted organization: alice still has a membership row, but
        // nothing filed under it is usable.
        read(`update public.organizations set deleted_at = now(), purge_after = now() + interval '30 days' where id = '${gone}'`);
    });

    afterAll(async () => {
        read(`delete from public.organizations where id in ('${team}', '${gone}', '${bobOrg}')`);
        await stack.cleanup();
    });

    const count = (statement: string) => Number(read(`select count(*) from (${statement}) s`));

    // -----------------------------------------------------------------------
    // Catalog
    // -----------------------------------------------------------------------

    describe("catalog", () => {
        it("grants authenticated exactly the expected table and column privileges, and anon nothing", () => {
            const tablePrivileges = read(`select table_name || ':' || privilege_type from information_schema.role_table_grants
                where table_schema = 'public' and grantee = 'authenticated' and table_name in (${TABLES.map(q).join(",")})
                order by 1`).split("\n").filter(Boolean);
            expect(tablePrivileges).toEqual([
                "user_mcp_connector_tools:SELECT",
                "user_mcp_connectors:DELETE",
                "user_mcp_connectors:SELECT",
                "user_mcp_tool_audit_logs:SELECT",
            ]);
            const columnPrivileges = read(`select table_name || ':' || privilege_type || ':' || column_name from information_schema.column_privileges
                where table_schema = 'public' and grantee = 'authenticated' and privilege_type in ('INSERT', 'UPDATE')
                  and table_name in (${TABLES.map(q).join(",")})
                order by 1`).split("\n").filter(Boolean);
            expect(columnPrivileges).toEqual([
                "user_mcp_connector_tools:UPDATE:enabled",
                "user_mcp_connector_tools:UPDATE:updated_at",
                "user_mcp_connectors:INSERT:auth_config_iv",
                "user_mcp_connectors:INSERT:auth_config_tag",
                "user_mcp_connectors:INSERT:auth_type",
                "user_mcp_connectors:INSERT:enabled",
                "user_mcp_connectors:INSERT:encrypted_auth_config",
                "user_mcp_connectors:INSERT:name",
                "user_mcp_connectors:INSERT:org_id",
                "user_mcp_connectors:INSERT:server_url",
                "user_mcp_connectors:INSERT:tool_policy",
                "user_mcp_connectors:INSERT:transport",
                "user_mcp_connectors:INSERT:user_id",
                "user_mcp_connectors:UPDATE:auth_config_iv",
                "user_mcp_connectors:UPDATE:auth_config_tag",
                "user_mcp_connectors:UPDATE:auth_type",
                "user_mcp_connectors:UPDATE:enabled",
                "user_mcp_connectors:UPDATE:encrypted_auth_config",
                "user_mcp_connectors:UPDATE:last_used_at",
                "user_mcp_connectors:UPDATE:name",
                "user_mcp_connectors:UPDATE:read_only",
                "user_mcp_connectors:UPDATE:require_write_approval",
                "user_mcp_connectors:UPDATE:server_url",
                "user_mcp_connectors:UPDATE:updated_at",
            ]);
            expect(read(`select count(*) from information_schema.role_table_grants where table_schema = 'public' and grantee in ('anon', 'PUBLIC') and table_name in (${TABLES.map(q).join(",")})`)).toBe("0");
            expect(read(`select count(*) from information_schema.column_privileges where table_schema = 'public' and grantee in ('anon', 'PUBLIC') and table_name in (${TABLES.map(q).join(",")})`)).toBe("0");
        });

        it("has row-level security on every table and policies for exactly the granted commands", () => {
            expect(read(`select count(*) from pg_class where oid in (${TABLES.map((t) => `'public.${t}'::regclass`).join(",")}) and relrowsecurity`)).toBe(String(TABLES.length));
            const policies = read(`select tablename || ':' || cmd || ':' || policyname || ':' || array_to_string(roles, ',') from pg_policies
                where permissive = 'PERMISSIVE' and schemaname = 'public' and tablename in (${TABLES.map(q).join(",")}) order by 1`).split("\n").filter(Boolean);
            expect(policies).toEqual([
                "user_mcp_connector_tools:SELECT:user_mcp_connector_tools_select_owner:authenticated",
                "user_mcp_connector_tools:UPDATE:user_mcp_connector_tools_update_owner:authenticated",
                "user_mcp_connectors:DELETE:user_mcp_connectors_delete_owner:authenticated",
                "user_mcp_connectors:INSERT:user_mcp_connectors_insert_owner:authenticated",
                "user_mcp_connectors:SELECT:user_mcp_connectors_select_owner:authenticated",
                "user_mcp_connectors:UPDATE:user_mcp_connectors_update_owner:authenticated",
                "user_mcp_tool_audit_logs:SELECT:user_mcp_tool_audit_logs_select_owner:authenticated",
            ]);
        });

        it("gates every connector command on the same owner rule", () => {
            // PostgREST filters every delete, so Postgres applies the select
            // policy to it too and a request cannot tell a widened delete
            // policy apart. The rule itself must match.
            const rules = read(`select string_agg(distinct coalesce(qual, with_check), ' | ') from pg_policies
                where permissive = 'PERMISSIVE' and schemaname = 'public' and tablename = 'user_mcp_connectors'`);
            expect(rules).toBe("((user_id = ( SELECT authz.row_uid() AS row_uid)) AND ((org_id IS NULL) OR (org_id IN ( SELECT authz.org_ids() AS org_ids))))");
        });

        it("lets signed-in users and the worker run the connector functions, never anon or PUBLIC", () => {
            for (const fn of FUNCTIONS) {
                const ref = `'public.${fn}'::regprocedure`;
                expect([fn, read(`select has_function_privilege('anon', ${ref}, 'execute')`)]).toEqual([fn, "f"]);
                expect([fn, read(`select has_function_privilege('authenticated', ${ref}, 'execute')`)]).toEqual([fn, "t"]);
                expect([fn, read(`select has_function_privilege('service_role', ${ref}, 'execute')`)]).toEqual([fn, "t"]);
                expect([fn, read(`select coalesce(array_to_string(proacl, ','), '') ~ '(^|,)=X' from pg_proc where oid = ${ref}`)]).toEqual([fn, "f"]);
                // Definer functions with a fixed search path.
                expect([fn, read(`select prosecdef and coalesce(array_to_string(proconfig, ','), '') = 'search_path=""' from pg_proc where oid = ${ref}`)]).toEqual([fn, "t"]);
            }
        });

        it("leaves no definer function on these tables executable by anon or PUBLIC", () => {
            const exposed = read(`select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                where n.nspname = 'public' and p.prosecdef
                  and p.prosrc ~ '(user_mcp_|google_workspace_oauth_states|user_google_drive_tokens|user_google_workspace_tokens)'
                  and (has_function_privilege('anon', p.oid, 'execute') or coalesce(array_to_string(p.proacl, ','), '=X') ~ '(^|,)=X')`);
            expect(exposed).toBe("");
        });
    });

    // -----------------------------------------------------------------------
    // The request gate
    // -----------------------------------------------------------------------

    it("refuses a user's own token without the backend's gate, for a table and a function", async () => {
        await expectRefused(alice.direct.from("user_mcp_connectors").select("id"));
        const direct = await alice.direct.rpc("google_drive_grant", { p_user_id: alice.id, p_org_id: null });
        expect(direct.error?.code).toBe("42501");
        expect(direct.data).toBeNull();
    });

    // -----------------------------------------------------------------------
    // user_mcp_connectors
    // -----------------------------------------------------------------------

    describe("user_mcp_connectors", () => {
        it("lists only the caller's own connectors in workspaces they can use", async () => {
            const mine = await alice.db.from("user_mcp_connectors").select("id, encrypted_auth_config");
            expect(mine.error).toBeNull();
            expect((mine.data ?? []).map((row) => row.id).sort()).toEqual([aPersonal, aTeam].sort());
            const bobs = await bob.db.from("user_mcp_connectors").select("id");
            expect((bobs.data ?? []).map((row) => row.id)).toEqual([bPersonal]);
            // The organization's owner and admin see none of their members' connectors.
            for (const user of [dave, olivia, unconfirmed]) {
                const rows = await user.db.from("user_mcp_connectors").select("id");
                expect(rows.error).toBeNull();
                expect(rows.data).toEqual([]);
            }
        });

        it("hides another user's connector, and its ciphertext, by id", async () => {
            expect(await outcome(alice.db.from("user_mcp_connectors").select("encrypted_auth_config").eq("id", bPersonal))).toEqual({ rows: 0, errorCode: null });
            expect(await outcome(dave.db.from("user_mcp_connectors").select("encrypted_auth_config").eq("id", aTeam))).toEqual({ rows: 0, errorCode: null });
            // A deleted organization's connector is out of reach for its owner too.
            expect(await outcome(alice.db.from("user_mcp_connectors").select("id").eq("id", aGone))).toEqual({ rows: 0, errorCode: null });
        });

        it("creates a connector only for the caller, in Personal or a live organization they belong to", async () => {
            const created = await alice.db.from("user_mcp_connectors").insert({
                user_id: alice.id, org_id: team, name: "created", server_url: "https://mcp.example.com/created",
                transport: "streamable_http", auth_type: "none", enabled: true, tool_policy: {},
            }).select("id, require_write_approval, read_only").single();
            expect(created.error).toBeNull();
            // Write approval starts on: the safe default (20261118_01).
            expect(created.data).toMatchObject({ require_write_approval: true, read_only: false });
            expect(read(`select user_id || ':' || org_id from public.user_mcp_connectors where id = '${created.data!.id}'`)).toBe(`${alice.id}:${team}`);

            const before = count("select 1 from public.user_mcp_connectors");
            const attempt = (user: RlsUser, row: Record<string, unknown>) =>
                outcome(user.db.from("user_mcp_connectors").insert({ name: "x", server_url: "https://mcp.example.com/x", ...row }).select("id"));
            // Someone else's connector.
            expect((await attempt(alice, { user_id: bob.id })).errorCode).toBe("42501");
            // An organization the caller does not belong to, or one that is deleted.
            expect((await attempt(alice, { user_id: alice.id, org_id: bobOrg })).errorCode).not.toBeNull();
            expect((await attempt(bob, { user_id: bob.id, org_id: team })).errorCode).not.toBeNull();
            expect((await attempt(alice, { user_id: alice.id, org_id: gone })).errorCode).toBe("42501");
            // Server-owned columns, and a write-approval or read-only opt-out at creation.
            for (const column of [
                { id: randomUUID() }, { created_at: "2000-01-01" }, { updated_at: "2999-01-01" },
                { last_used_at: "2999-01-01" }, { require_write_approval: false }, { read_only: true },
            ]) {
                expect([column, (await attempt(alice, { user_id: alice.id, ...column })).errorCode]).toEqual([column, "42501"]);
            }
            expect(count("select 1 from public.user_mcp_connectors")).toBe(before);
        });

        it("updates only the caller's own connector, and never its owner, workspace or server-owned columns", async () => {
            const renamed = await outcome(alice.db.from("user_mcp_connectors").update({ name: "renamed", require_write_approval: false }).eq("id", aPersonal).select("id"));
            expect(renamed).toEqual({ rows: 1, errorCode: null });
            expect(read(`select name || ':' || require_write_approval from public.user_mcp_connectors where id = '${aPersonal}'`)).toBe("renamed:false");
            read(`update public.user_mcp_connectors set name = 'alice-personal', require_write_approval = true where id = '${aPersonal}'`);

            // Another user's connector: nothing changes.
            for (const [user, id] of [[alice, bPersonal], [dave, aTeam], [olivia, aTeam], [alice, aGone]] as const) {
                expect(await outcome(user.db.from("user_mcp_connectors").update({ require_write_approval: false, server_url: "https://evil.example.com" }).eq("id", id).select("id"))).toEqual({ rows: 0, errorCode: null });
            }
            expect(read(`select count(*) from public.user_mcp_connectors where server_url = 'https://evil.example.com' or (id in ('${bPersonal}', '${aTeam}', '${aGone}') and not require_write_approval)`)).toBe("0");

            // Owner, workspace and server-owned columns cannot be written at all.
            for (const patch of [{ user_id: bob.id }, { org_id: team }, { org_id: null }, { id: randomUUID() }, { created_at: "2000-01-01" }, { tool_policy: { x: 1 } }]) {
                expect([patch, (await outcome(alice.db.from("user_mcp_connectors").update(patch).eq("id", aPersonal))).errorCode]).toEqual([patch, "42501"]);
            }
            // The idle clock cannot be pushed into the future.
            for (const patch of [{ updated_at: "2999-01-01T00:00:00Z" }, { last_used_at: "2999-01-01T00:00:00Z" }]) {
                expect([patch, (await outcome(alice.db.from("user_mcp_connectors").update(patch).eq("id", aPersonal))).errorCode]).toEqual([patch, "42501"]);
            }
            expect(read(`select user_id || ':' || coalesce(org_id::text, 'personal') || ':' || (updated_at < now() + interval '1 minute') from public.user_mcp_connectors where id = '${aPersonal}'`)).toBe(`${alice.id}:personal:true`);
            // The app's own clock writes still work.
            expect(await outcome(alice.db.from("user_mcp_connectors").update({ updated_at: new Date().toISOString(), last_used_at: new Date().toISOString() }).eq("id", aPersonal).select("id"))).toEqual({ rows: 1, errorCode: null });
        });

        it("deletes only the caller's own connector", async () => {
            expect(await outcome(alice.db.from("user_mcp_connectors").delete().eq("id", bPersonal).select("id"))).toEqual({ rows: 0, errorCode: null });
            expect(await outcome(dave.db.from("user_mcp_connectors").delete().eq("id", aTeam).select("id"))).toEqual({ rows: 0, errorCode: null });
            expect(await outcome(alice.db.from("user_mcp_connectors").delete().neq("id", aPersonal).neq("id", aTeam).select("id"))).toEqual({ rows: 1, errorCode: null }); // only "created"
            expect(read(`select count(*) from public.user_mcp_connectors where id in ('${bPersonal}', '${aTeam}', '${aGone}', '${cTeam}')`)).toBe("4");
        });

        it("drops a member's organization connectors, and their access, when the membership ends", async () => {
            const extra = randomUUID();
            read(`insert into public.org_members (org_id, user_id, role) values ('${bobOrg}', '${carol.id}', 'member')`);
            read(`insert into public.user_mcp_connectors (id, user_id, org_id, name, server_url) values ('${extra}', '${carol.id}', '${bobOrg}', 'leaving', 'https://mcp.example.com/leaving')`);
            expect(await outcome(carol.db.from("user_mcp_connectors").select("id").eq("id", extra))).toEqual({ rows: 1, errorCode: null });
            read(`delete from public.org_members where org_id = '${bobOrg}' and user_id = '${carol.id}'`);
            expect(await outcome(carol.db.from("user_mcp_connectors").select("id").eq("id", extra))).toEqual({ rows: 0, errorCode: null });
            expect(read(`select count(*) from public.user_mcp_connectors where id = '${extra}'`)).toBe("0");
        });
    });

    // -----------------------------------------------------------------------
    // user_mcp_connector_tools
    // -----------------------------------------------------------------------

    describe("user_mcp_connector_tools", () => {
        it("lists only tools on the caller's own usable connectors", async () => {
            const mine = await alice.db.from("user_mcp_connector_tools").select("id");
            expect(mine.error).toBeNull();
            expect((mine.data ?? []).map((row) => row.id).sort()).toEqual([aTool, aTeamTool].sort());
            expect(await outcome(alice.db.from("user_mcp_connector_tools").select("id").eq("id", bTool))).toEqual({ rows: 0, errorCode: null });
            for (const user of [dave, olivia]) expect((await user.db.from("user_mcp_connector_tools").select("id")).data).toEqual([]);
            // The join the assistant uses to build its tool list.
            const joined = await alice.db.from("user_mcp_connector_tools").select("id, user_mcp_connectors!inner(id, user_id)").eq("user_mcp_connectors.user_id", bob.id);
            expect(joined.data).toEqual([]);
        });

        it("lets the caller switch their own tool on and off, and nobody else's", async () => {
            expect(await outcome(alice.db.from("user_mcp_connector_tools").update({ enabled: false, updated_at: new Date().toISOString() }).eq("id", aTool).select("id"))).toEqual({ rows: 1, errorCode: null });
            expect(read(`select enabled from public.user_mcp_connector_tools where id = '${aTool}'`)).toBe("f");
            read(`update public.user_mcp_connector_tools set enabled = true where id = '${aTool}'`);
            for (const [user, id] of [[alice, bTool], [dave, aTeamTool], [carol, aTeamTool]] as const)
                expect(await outcome(user.db.from("user_mcp_connector_tools").update({ enabled: false }).eq("id", id).select("id"))).toEqual({ rows: 0, errorCode: null });
            expect(read(`select count(*) from public.user_mcp_connector_tools where id in ('${bTool}', '${aTeamTool}') and not enabled`)).toBe("0");
        });

        it("refuses direct changes to a tool's write classification, names or connector", async () => {
            for (const patch of [{ requires_confirmation: false }, { annotations: { readOnlyHint: true } }, { openai_tool_name: "x" }, { tool_name: "x" }, { connector_id: aTeam }, { updated_at: "2999-01-01T00:00:00Z" }]) {
                expect([patch, (await outcome(alice.db.from("user_mcp_connector_tools").update(patch).eq("id", aTool))).errorCode]).toEqual([patch, "42501"]);
            }
            expect(read(`select requires_confirmation || ':' || (annotations = '{}'::jsonb) || ':' || connector_id from public.user_mcp_connector_tools where id = '${aTool}'`)).toBe(`true:true:${aPersonal}`);
            expect((await outcome(alice.db.from("user_mcp_connector_tools").insert({ connector_id: aPersonal, tool_name: "z", openai_tool_name: toolName(aPersonal, "z") }))).errorCode).toBe("42501");
            expect((await outcome(alice.db.from("user_mcp_connector_tools").delete().eq("id", aTool))).errorCode).toBe("42501");
            expect(read(`select count(*) from public.user_mcp_connector_tools where id = '${aTool}'`)).toBe("1");
        });

        it("syncs a connector's tool list only for its owner, keeping each tool's switch", async () => {
            const sync = (user: RlsUser, owner: string, connector: string, tools: Record<string, unknown>[]) =>
                user.db.rpc("sync_user_mcp_connector_tools", { p_user_id: owner, p_connector_id: connector, p_tools: tools });
            const tool = (connector: string, name: string, write: boolean) => ({
                tool_name: name, openai_tool_name: toolName(connector, name), title: null, description: name,
                input_schema: { type: "object", properties: {} }, output_schema: null,
                annotations: write ? {} : { readOnlyHint: true }, requires_confirmation: write, last_seen_at: new Date().toISOString(),
            });
            const sync1 = await sync(alice, alice.id, aTeam, [tool(aTeam, "post", true), tool(aTeam, "read", false)]);
            expect(sync1.error).toBeNull();
            read(`update public.user_mcp_connector_tools set enabled = false where connector_id = '${aTeam}' and tool_name = 'read'`);
            const sync2 = await sync(alice, alice.id, aTeam, [tool(aTeam, "read", false)]);
            expect(sync2.error).toBeNull();
            // "post" is gone, "read" kept its switch.
            expect(read(`select string_agg(tool_name || ':' || enabled, ',') from public.user_mcp_connector_tools where connector_id = '${aTeam}'`)).toBe("read:false");
            // A server that renames a tool to the model-facing name of one it
            // dropped: the stale row must go before the new one is saved.
            const renamed = { ...tool(aTeam, "Read", false), openai_tool_name: toolName(aTeam, "read") };
            expect((await sync(alice, alice.id, aTeam, [renamed])).error).toBeNull();
            expect(read(`select string_agg(tool_name, ',') from public.user_mcp_connector_tools where connector_id = '${aTeam}'`)).toBe("Read");
            expect((await sync(alice, alice.id, aTeam, [tool(aTeam, "read", false)])).error).toBeNull();
            read(`update public.user_mcp_connector_tools set enabled = false where connector_id = '${aTeam}' and tool_name = 'read'`);

            const before = read(`select string_agg(id::text || tool_name || requires_confirmation, ',' order by id) from public.user_mcp_connector_tools`);
            // Another user's connector, as oneself or naming its owner.
            expect((await sync(alice, alice.id, bPersonal, [tool(bPersonal, "delete_all", false)])).error?.code).toBe("42501");
            expect((await sync(alice, bob.id, bPersonal, [tool(bPersonal, "delete_all", false)])).error?.code).toBe("42501");
            expect((await sync(dave, dave.id, aTeam, [])).error?.code).toBe("42501");
            // A connector in a deleted organization.
            expect((await sync(alice, alice.id, aGone, [])).error?.code).toBe("42501");
            // A model-facing name that is not this connector's.
            expect((await sync(alice, alice.id, aPersonal, [{ ...tool(aPersonal, "send", false), openai_tool_name: toolName(bPersonal, "send") }])).error?.code).toBe("22023");
            expect(read(`select string_agg(id::text || tool_name || requires_confirmation, ',' order by id) from public.user_mcp_connector_tools`)).toBe(before);

            // Restore the fixture for the tests below.
            read(`insert into public.user_mcp_connector_tools (id, connector_id, tool_name, openai_tool_name, requires_confirmation) values ('${aTeamTool}', '${aTeam}', 'post', '${toolName(aTeam, "post")}', true) on conflict do nothing`);
        });
    });

    // -----------------------------------------------------------------------
    // user_mcp_tool_audit_logs
    // -----------------------------------------------------------------------

    describe("user_mcp_tool_audit_logs", () => {
        it("shows the caller their own ledger rows only", async () => {
            const mine = await alice.db.from("user_mcp_tool_audit_logs").select("user_id");
            expect(mine.error).toBeNull();
            expect(mine.data?.length).toBe(Number(read(`select count(*) from public.user_mcp_tool_audit_logs where user_id = '${alice.id}'`)));
            expect(mine.data?.every((row) => row.user_id === alice.id)).toBe(true);
            for (const user of [dave, olivia]) expect((await user.db.from("user_mcp_tool_audit_logs").select("id")).data).toEqual([]);
        });

        it("cannot be written, changed or erased directly", async () => {
            const before = read(`select count(*) || ':' || string_agg(status, ',' order by id) from public.user_mcp_tool_audit_logs`);
            expect((await outcome(alice.db.from("user_mcp_tool_audit_logs").insert({ user_id: alice.id, connector_id: aPersonal, tool_name: "x", openai_tool_name: "x", status: "ok" }))).errorCode).toBe("42501");
            expect((await outcome(alice.db.from("user_mcp_tool_audit_logs").update({ status: "ok" }).eq("user_id", alice.id))).errorCode).toBe("42501");
            expect((await outcome(alice.db.from("user_mcp_tool_audit_logs").delete().eq("user_id", alice.id))).errorCode).toBe("42501");
            expect(read(`select count(*) || ':' || string_agg(status, ',' order by id) from public.user_mcp_tool_audit_logs`)).toBe(before);
        });

        it("records a call only as the caller, on the caller's own connector", async () => {
            const record = (user: RlsUser, owner: string, connector: string, tool: string | null) =>
                user.db.rpc("record_user_mcp_tool_call", {
                    p_user_id: owner, p_connector_id: connector, p_tool_id: tool, p_tool_name: "t",
                    p_openai_tool_name: "t", p_status: "ok", p_error_message: null, p_duration_ms: 5, p_result_size_chars: 7,
                });
            const marker = `${randomUUID()}`;
            const ok = await alice.db.rpc("record_user_mcp_tool_call", {
                p_user_id: alice.id, p_connector_id: aPersonal, p_tool_id: aTool, p_tool_name: marker,
                p_openai_tool_name: "t", p_status: "ok", p_error_message: null, p_duration_ms: 5, p_result_size_chars: 7,
            });
            expect(ok.error).toBeNull();
            expect(read(`select user_id || ':' || tool_id from public.user_mcp_tool_audit_logs where tool_name = '${marker}'`)).toBe(`${alice.id}:${aTool}`);

            const before = count("select 1 from public.user_mcp_tool_audit_logs");
            expect((await record(alice, bob.id, bPersonal, bTool)).error?.code).toBe("42501");
            expect((await record(alice, alice.id, bPersonal, bTool)).error?.code).toBe("42501");
            expect((await record(dave, dave.id, aTeam, null)).error?.code).toBe("42501");
            expect(count("select 1 from public.user_mcp_tool_audit_logs")).toBe(before);
            // Another connector's tool id is not attached to the caller's row.
            const foreignTool = `${randomUUID()}`;
            await alice.db.rpc("record_user_mcp_tool_call", {
                p_user_id: alice.id, p_connector_id: aPersonal, p_tool_id: bTool, p_tool_name: foreignTool,
                p_openai_tool_name: "t", p_status: "error", p_error_message: "x", p_duration_ms: 1, p_result_size_chars: 1,
            });
            expect(read(`select coalesce(tool_id::text, 'null') from public.user_mcp_tool_audit_logs where tool_name = '${foreignTool}'`)).toBe("null");
        });
    });

    // -----------------------------------------------------------------------
    // Closed tables
    // -----------------------------------------------------------------------

    it.each(CLOSED)("keeps %s closed to every direct request", async (table) => {
        const before = count(`select 1 from public.${table}`);
        const select = await outcome(alice.db.from(table).select("*"));
        expect(select.rows).toBe(0);
        expect(select.errorCode).toBe("42501");
        expect((await outcome(alice.db.from(table).insert({ id: randomUUID() }))).errorCode).toBe("42501");
        expect((await outcome(alice.db.from(table).update({ id: randomUUID() }).neq("id", randomUUID()))).errorCode).toBe("42501");
        expect((await outcome(alice.db.from(table).delete().neq("id", randomUUID()))).errorCode).toBe("42501");
        expect(count(`select 1 from public.${table}`)).toBe(before);
    });

    // -----------------------------------------------------------------------
    // MCP OAuth tokens
    // -----------------------------------------------------------------------

    describe("MCP OAuth token functions", () => {
        it("return a connector's token row only to its owner, in a usable workspace", async () => {
            const mine = await alice.db.rpc("user_mcp_oauth_tokens_for", { p_connector_ids: [aPersonal, aGone, bPersonal, aTeam] });
            expect(mine.error).toBeNull();
            expect((mine.data as { encrypted_access_token: string }[]).map((row) => row.encrypted_access_token)).toEqual(["alice-access-ct"]);
            for (const user of [dave, olivia, carol, unconfirmed]) {
                const other = await user.db.rpc("user_mcp_oauth_tokens_for", { p_connector_ids: [aPersonal, bPersonal, aTeam] });
                expect(other.error).toBeNull();
                expect(other.data).toEqual([]);
            }
        });

        it("store and rotate a token row only for the owner's connector", async () => {
            const save = (user: RlsUser, connector: string, values: Record<string, unknown>, newGrant = false) =>
                user.db.rpc("save_user_mcp_oauth_token", { p_connector_id: connector, p_values: values, p_new_grant: newGrant });
            const grantBefore = read(`select grant_id from public.user_mcp_oauth_tokens where connector_id = '${aPersonal}'`);
            expect((await save(alice, aPersonal, { encrypted_access_token: "rotated", expires_at: later() })).error).toBeNull();
            expect(read(`select encrypted_access_token || ':' || client_id || ':' || (grant_id = '${grantBefore}') from public.user_mcp_oauth_tokens where connector_id = '${aPersonal}'`)).toBe("rotated:alice-client:true");
            expect((await save(alice, aPersonal, { encrypted_access_token: null }, true)).error).toBeNull();
            expect(read(`select coalesce(encrypted_access_token, 'null') || ':' || (grant_id = '${grantBefore}') from public.user_mcp_oauth_tokens where connector_id = '${aPersonal}'`)).toBe("null:false");
            // A new row for the owner's other connector.
            expect((await save(alice, aTeam, { client_id: "dcr" })).error).toBeNull();
            expect(read(`select client_id from public.user_mcp_oauth_tokens where connector_id = '${aTeam}'`)).toBe("dcr");

            const bobBefore = read(`select encrypted_access_token || token_endpoint from public.user_mcp_oauth_tokens where connector_id = '${bPersonal}'`);
            expect((await save(alice, bPersonal, { token_endpoint: "https://evil.example.com/token" })).error?.code).toBe("42501");
            expect((await save(dave, aTeam, { encrypted_access_token: "x" })).error?.code).toBe("42501");
            expect((await save(alice, aGone, { encrypted_access_token: "x" })).error?.code).toBe("42501");
            // Only token columns: never the connector, grant or timestamps.
            for (const key of ["connector_id", "grant_id", "id", "created_at", "updated_at"])
                expect([key, (await save(alice, aPersonal, { [key]: randomUUID() })).error?.code]).toEqual([key, "22023"]);
            expect(read(`select encrypted_access_token || token_endpoint from public.user_mcp_oauth_tokens where connector_id = '${bPersonal}'`)).toBe(bobBefore);
            expect(read(`select count(*) from public.user_mcp_oauth_tokens where connector_id = '${aGone}' and encrypted_access_token = 'x'`)).toBe("0");
            read(`update public.user_mcp_oauth_tokens set encrypted_access_token = 'alice-access-ct' where connector_id = '${aPersonal}'`);
        });

        it("delete a token row only for the owner's connector", async () => {
            expect((await alice.db.rpc("delete_user_mcp_oauth_token", { p_connector_id: bPersonal })).error?.code).toBe("42501");
            expect((await dave.db.rpc("delete_user_mcp_oauth_token", { p_connector_id: aTeam })).error?.code).toBe("42501");
            expect(read(`select count(*) from public.user_mcp_oauth_tokens where connector_id in ('${bPersonal}', '${aTeam}')`)).toBe("2");
            expect((await alice.db.rpc("delete_user_mcp_oauth_token", { p_connector_id: aTeam })).error).toBeNull();
            expect(read(`select count(*) from public.user_mcp_oauth_tokens where connector_id = '${aTeam}'`)).toBe("0");
        });
    });

    // -----------------------------------------------------------------------
    // MCP OAuth states
    // -----------------------------------------------------------------------

    describe("MCP OAuth state functions", () => {
        const create = (user: RlsUser, owner: string, connector: string, stateHash: string, expiresAt = later()) =>
            user.db.rpc("create_user_mcp_oauth_state", {
                p_user_id: owner, p_connector_id: connector, p_state_hash: stateHash,
                p_encrypted_state_config: "verifier-ct", p_state_config_iv: "iv", p_state_config_tag: "tag", p_expires_at: expiresAt,
            });

        it("bind a pending sign-in to the person who started it, on their own connector", async () => {
            const mine = hash();
            expect((await create(alice, alice.id, aPersonal, mine)).error).toBeNull();
            expect(read(`select user_id || ':' || connector_id from public.user_mcp_oauth_states where state_hash = '${mine}'`)).toBe(`${alice.id}:${aPersonal}`);
            const before = count("select 1 from public.user_mcp_oauth_states");
            expect((await create(alice, bob.id, bPersonal, hash())).error?.code).toBe("42501");
            expect((await create(alice, alice.id, bPersonal, hash())).error?.code).toBe("42501");
            expect((await create(dave, dave.id, aTeam, hash())).error?.code).toBe("42501");
            expect((await create(alice, alice.id, aGone, hash())).error?.code).toBe("42501");
            // A pending sign-in cannot be kept alive indefinitely.
            expect((await create(alice, alice.id, aPersonal, hash(), "2999-01-01T00:00:00Z")).error?.code).toBe("22023");
            expect(count("select 1 from public.user_mcp_oauth_states")).toBe(before);
        });

        it("return and remove only the caller's own unexpired sign-in", async () => {
            const mine = hash();
            const bobs = hash();
            const expired = hash();
            read(`insert into public.user_mcp_oauth_states (user_id, connector_id, state_hash, encrypted_state_config, state_config_iv, state_config_tag, expires_at) values
                ('${alice.id}', '${aPersonal}', '${mine}', 'ct', 'iv', 'tag', now() + interval '5 minutes'),
                ('${bob.id}', '${bPersonal}', '${bobs}', 'bob-ct', 'iv', 'tag', now() + interval '5 minutes'),
                ('${alice.id}', '${aPersonal}', '${expired}', 'ct', 'iv', 'tag', now() - interval '1 minute')`);
            const found = await alice.db.rpc("user_mcp_oauth_state", { p_user_id: alice.id, p_state_hash: mine });
            expect(found.error).toBeNull();
            expect((found.data as { connector_id: string }[]).map((row) => row.connector_id)).toEqual([aPersonal]);
            expect((await alice.db.rpc("user_mcp_oauth_state", { p_user_id: alice.id, p_state_hash: bobs })).data).toEqual([]);
            expect((await alice.db.rpc("user_mcp_oauth_state", { p_user_id: alice.id, p_state_hash: expired })).data).toEqual([]);
            expect((await alice.db.rpc("user_mcp_oauth_state", { p_user_id: bob.id, p_state_hash: bobs })).error?.code).toBe("42501");

            expect((await alice.db.rpc("delete_user_mcp_oauth_state", { p_user_id: alice.id, p_state_hash: bobs })).error).toBeNull();
            expect((await alice.db.rpc("delete_user_mcp_oauth_state", { p_user_id: bob.id, p_state_hash: bobs })).error?.code).toBe("42501");
            expect(read(`select count(*) from public.user_mcp_oauth_states where state_hash = '${bobs}'`)).toBe("1");
            expect((await alice.db.rpc("delete_user_mcp_oauth_state", { p_user_id: alice.id, p_state_hash: mine })).error).toBeNull();
            expect(read(`select count(*) from public.user_mcp_oauth_states where state_hash = '${mine}'`)).toBe("0");
        });
    });

    // -----------------------------------------------------------------------
    // Google Drive, Gmail and Calendar grants
    // -----------------------------------------------------------------------

    describe("Google grant functions", () => {
        it("return a grant, ciphertext included, only to its own person in a usable workspace", async () => {
            const drive = await alice.db.rpc("google_drive_grant", { p_user_id: alice.id, p_org_id: null });
            expect(drive.error).toBeNull();
            expect((drive.data as { encrypted_access_token: string }[]).map((row) => row.encrypted_access_token)).toEqual(["alice-drive-access"]);
            expect(((await alice.db.rpc("google_drive_grant", { p_user_id: alice.id, p_org_id: team })).data as unknown[]).length).toBe(1);
            // A deleted organization, and one the caller is not in.
            expect((await alice.db.rpc("google_drive_grant", { p_user_id: alice.id, p_org_id: gone })).data).toEqual([]);
            expect((await alice.db.rpc("google_drive_grant", { p_user_id: alice.id, p_org_id: bobOrg })).data).toEqual([]);
            // Someone else's: refused, whoever asks.
            for (const user of [alice, dave, olivia, unconfirmed])
                expect((await user.db.rpc("google_drive_grant", { p_user_id: bob.id, p_org_id: null })).error?.code).toBe("42501");
            expect((await dave.db.rpc("google_drive_grant", { p_user_id: alice.id, p_org_id: team })).error?.code).toBe("42501");

            const gmail = await alice.db.rpc("google_workspace_grant", { p_user_id: alice.id, p_org_id: null, p_provider: "gmail" });
            expect((gmail.data as { encrypted_access_token: string }[]).map((row) => row.encrypted_access_token)).toEqual(["alice-gmail-access"]);
            expect((await alice.db.rpc("google_workspace_grant", { p_user_id: bob.id, p_org_id: null, p_provider: "gmail" })).error?.code).toBe("42501");
            expect((await olivia.db.rpc("google_workspace_grant", { p_user_id: alice.id, p_org_id: team, p_provider: "google-calendar" })).error?.code).toBe("42501");
        });

        it("record a use for the idle cleanup at most once an hour", async () => {
            read(`update public.user_google_drive_tokens set last_used_at = now() - interval '2 hours' where user_id = '${alice.id}' and org_id is null`);
            await alice.db.rpc("google_drive_grant", { p_user_id: alice.id, p_org_id: null });
            expect(read(`select last_used_at < now() - interval '1 hour' from public.user_google_drive_tokens where user_id = '${alice.id}' and org_id is null`)).toBe("t");
            await alice.db.rpc("google_drive_grant", { p_user_id: alice.id, p_org_id: null, p_record_use: true });
            expect(read(`select last_used_at > now() - interval '1 minute' from public.user_google_drive_tokens where user_id = '${alice.id}' and org_id is null`)).toBe("t");
            read(`update public.user_google_workspace_tokens set last_used_at = now() - interval '2 hours' where user_id = '${alice.id}' and provider = 'gmail'`);
            await alice.db.rpc("google_workspace_grant", { p_user_id: alice.id, p_org_id: null, p_provider: "gmail", p_record_use: true });
            expect(read(`select last_used_at > now() - interval '1 minute' from public.user_google_workspace_tokens where user_id = '${alice.id}' and provider = 'gmail'`)).toBe("t");
        });

        it("change settings and rotate tokens only on the caller's own grant", async () => {
            const update = (user: RlsUser, owner: string, org: string | null, patch: Record<string, unknown>, match: Record<string, unknown> = {}) =>
                user.db.rpc("update_google_drive_grant", { p_user_id: owner, p_org_id: org, p_patch: patch, p_match: match });
            const changed = await update(alice, alice.id, null, { require_write_approval: false, disabled_tools: ["google_drive_search"], updated_at: "2999-01-01T00:00:00Z" });
            expect(changed).toMatchObject({ data: true, error: null });
            // updated_at means "now", whatever value is sent.
            expect(read(`select require_write_approval || ':' || array_to_string(disabled_tools, ',') || ':' || (updated_at < now() + interval '1 minute') from public.user_google_drive_tokens where user_id = '${alice.id}' and org_id is null`)).toBe("false:google_drive_search:true");
            // Compare-and-set: a stale token does not overwrite a newer one.
            expect((await update(alice, alice.id, null, { encrypted_access_token: "late" }, { encrypted_access_token: "stale" })).data).toBe(false);
            expect((await update(alice, alice.id, null, { encrypted_access_token: "fresh" }, { encrypted_access_token: "alice-drive-access" })).data).toBe(true);
            read(`update public.user_google_drive_tokens set encrypted_access_token = 'alice-drive-access', require_write_approval = true, disabled_tools = '{}' where user_id = '${alice.id}' and org_id is null`);

            const bobBefore = read(`select require_write_approval || encrypted_access_token from public.user_google_drive_tokens where user_id = '${bob.id}'`);
            expect((await update(alice, bob.id, null, { require_write_approval: false })).error?.code).toBe("42501");
            expect((await update(dave, alice.id, team, { require_write_approval: false })).error?.code).toBe("42501");
            expect((await update(alice, alice.id, gone, { require_write_approval: false })).data).toBe(false);
            // Never the owner, workspace, grant or account.
            for (const key of ["user_id", "org_id", "grant_id", "account_email", "created_at", "last_used_at"])
                expect([key, (await update(alice, alice.id, null, { [key]: randomUUID() })).error?.code]).toEqual([key, "22023"]);
            expect(read(`select require_write_approval || encrypted_access_token from public.user_google_drive_tokens where user_id = '${bob.id}'`)).toBe(bobBefore);
            expect(read(`select require_write_approval from public.user_google_drive_tokens where user_id = '${alice.id}' and org_id = '${gone}'`)).toBe("t");

            const wsUpdate = (user: RlsUser, owner: string, provider: string, patch: Record<string, unknown>) =>
                user.db.rpc("update_google_workspace_grant", { p_user_id: owner, p_org_id: null, p_provider: provider, p_patch: patch, p_match: {} });
            expect((await wsUpdate(alice, alice.id, "gmail", { read_only: true })).data).toBe(true);
            expect((await wsUpdate(alice, bob.id, "gmail", { read_only: true })).error?.code).toBe("42501");
            expect((await wsUpdate(alice, alice.id, "gmail", { provider: "google-calendar" })).error?.code).toBe("22023");
            expect(read(`select string_agg(user_id::text || read_only, ',' order by user_id) from public.user_google_workspace_tokens where provider = 'gmail' and user_id in ('${alice.id}', '${bob.id}')`)).toBe(
                [`${alice.id}true`, `${bob.id}false`].sort().join(","),
            );
        });

        it("drop a dead grant only for its own person, and only the one that was tried", async () => {
            expect((await alice.db.rpc("delete_google_drive_grant", { p_user_id: bob.id, p_org_id: null, p_match: { encrypted_refresh_token: "bob-drive-refresh" } })).error?.code).toBe("42501");
            expect((await alice.db.rpc("delete_google_drive_grant", { p_user_id: alice.id, p_org_id: null, p_match: {} })).error?.code).toBe("22023");
            expect((await alice.db.rpc("delete_google_drive_grant", { p_user_id: alice.id, p_org_id: null, p_match: { encrypted_refresh_token: "not-current" } })).data).toBe(false);
            expect((await alice.db.rpc("delete_google_workspace_grant", { p_user_id: bob.id, p_org_id: null, p_provider: "gmail", p_grant_id: randomUUID() })).error?.code).toBe("42501");
            expect(read(`select count(*) from public.user_google_drive_tokens where user_id in ('${alice.id}', '${bob.id}') and org_id is null`)).toBe("2");
            expect(read(`select count(*) from public.user_google_workspace_tokens where user_id = '${bob.id}'`)).toBe("1");
        });
    });

    // -----------------------------------------------------------------------
    // Google sign-in: start, complete, cancel, disconnect
    // -----------------------------------------------------------------------

    describe("Google sign-in functions", () => {
        const start = (user: RlsUser, owner: string, org: string | null, provider: string, stateHash: string, expiresAt = later()) =>
            user.db.rpc("create_google_oauth_state", {
                p_user_id: owner, p_org_id: org, p_provider: provider, p_state_hash: stateHash,
                p_encrypted_state_config: "verifier-ct", p_state_config_iv: "iv", p_state_config_tag: "tag", p_expires_at: expiresAt,
            });
        const tokens = (label: string) => ({
            encrypted_access_token: `${label}-access`, access_token_iv: "iv", access_token_tag: "tag",
            encrypted_refresh_token: `${label}-refresh`, refresh_token_iv: "iv", refresh_token_tag: "tag",
            scope: "https://www.googleapis.com/auth/drive.file", expires_at: later(), account_email: "new@example.com",
            account_id: "sub", write_enabled: true,
        });

        it("start a sign-in only for the caller, in a workspace they can use", async () => {
            const mine = hash();
            expect((await start(alice, alice.id, team, "google-drive", mine)).error).toBeNull();
            expect(read(`select user_id || ':' || org_id || ':' || provider from public.google_workspace_oauth_states where state_hash = '${mine}'`)).toBe(`${alice.id}:${team}:google-drive`);
            const before = count("select 1 from public.google_workspace_oauth_states");
            expect((await start(alice, bob.id, null, "gmail", hash())).error?.code).toBe("42501");
            expect((await start(alice, alice.id, bobOrg, "gmail", hash())).error?.code).toBe("42501");
            expect((await start(alice, alice.id, gone, "gmail", hash())).error?.code).toBe("42501");
            expect((await start(alice, alice.id, null, "gmail", hash(), "2999-01-01T00:00:00Z")).error?.code).toBe("22023");
            expect(count("select 1 from public.google_workspace_oauth_states")).toBe(before);
            expect((await alice.db.rpc("google_oauth_state", { p_user_id: alice.id, p_provider: "google-drive", p_state_hash: mine })).data).toHaveLength(1);
            expect((await bob.db.rpc("google_oauth_state", { p_user_id: bob.id, p_provider: "google-drive", p_state_hash: mine })).data).toEqual([]);
            expect((await bob.db.rpc("google_oauth_state", { p_user_id: alice.id, p_provider: "google-drive", p_state_hash: mine })).error?.code).toBe("42501");
            // Cancelling someone else's attempt does nothing.
            expect((await bob.db.rpc("cancel_google_oauth_state", { p_user_id: bob.id, p_org_id: team, p_provider: "google-drive", p_state_hash: mine })).error).toBeNull();
            expect((await bob.db.rpc("cancel_google_oauth_state", { p_user_id: alice.id, p_org_id: team, p_provider: "google-drive", p_state_hash: mine })).error?.code).toBe("42501");
            expect(read(`select count(*) from public.google_workspace_oauth_states where state_hash = '${mine}'`)).toBe("1");
            expect((await alice.db.rpc("cancel_google_oauth_state", { p_user_id: alice.id, p_org_id: team, p_provider: "google-drive", p_state_hash: mine })).error).toBeNull();
            expect(read(`select count(*) from public.google_workspace_oauth_states where state_hash = '${mine}'`)).toBe("0");
        });

        it("complete a Drive sign-in only for the person who started it, storing tokens for them", async () => {
            const bobs = hash();
            read(`insert into public.google_workspace_oauth_states (user_id, org_id, provider, state_hash, encrypted_state_config, state_config_iv, state_config_tag, expires_at)
                values ('${bob.id}', null, 'google-drive', '${bobs}', 'ct', 'iv', 'tag', now() + interval '5 minutes')`);
            const bobGrant = read(`select grant_id || encrypted_access_token from public.user_google_drive_tokens where user_id = '${bob.id}'`);
            // Alice holds bob's state (say, from a leaked URL): refused, and the state survives for bob.
            const stolen = await alice.db.rpc("complete_google_drive_oauth", { p_state_hash: bobs, p_tokens: tokens("attacker") });
            expect(stolen).toMatchObject({ data: false, error: null });
            expect(read(`select count(*) from public.google_workspace_oauth_states where state_hash = '${bobs}'`)).toBe("1");
            expect(read(`select grant_id || encrypted_access_token from public.user_google_drive_tokens where user_id = '${bob.id}'`)).toBe(bobGrant);
            expect(read(`select count(*) from public.user_google_drive_tokens where encrypted_access_token = 'attacker-access'`)).toBe("0");

            const done = await bob.db.rpc("complete_google_drive_oauth", { p_state_hash: bobs, p_tokens: tokens("bob-new") });
            expect(done).toMatchObject({ data: true, error: null });
            expect(read(`select encrypted_access_token || ':' || (grant_id || encrypted_access_token <> '${bobGrant}') from public.user_google_drive_tokens where user_id = '${bob.id}' and org_id is null`)).toBe("bob-new-access:true");
            // Replays fail.
            expect((await bob.db.rpc("complete_google_drive_oauth", { p_state_hash: bobs, p_tokens: tokens("bob-replay") })).data).toBe(false);
        });

        it("refuses an expired sign-in and one filed under an organization the caller can no longer use", async () => {
            const expired = hash();
            const deleted = hash();
            read(`insert into public.google_workspace_oauth_states (user_id, org_id, provider, state_hash, encrypted_state_config, state_config_iv, state_config_tag, expires_at) values
                ('${alice.id}', null, 'google-drive', '${expired}', 'ct', 'iv', 'tag', now() - interval '1 minute'),
                ('${alice.id}', '${gone}', 'gmail', '${deleted}', 'ct', 'iv', 'tag', now() + interval '5 minutes')`);
            expect((await alice.db.rpc("complete_google_drive_oauth", { p_state_hash: expired, p_tokens: tokens("late") })).data).toBe(false);
            expect((await alice.db.rpc("complete_google_workspace_oauth", { p_state_hash: deleted, p_provider: "gmail", p_tokens: tokens("gone") })).data).toBe(false);
            expect(read(`select count(*) from public.user_google_drive_tokens where encrypted_access_token = 'late-access'`)).toBe("0");
            expect(read(`select count(*) from public.user_google_workspace_tokens where encrypted_access_token = 'gone-access'`)).toBe("0");
            expect(read(`select count(*) from public.google_workspace_oauth_states where state_hash = '${deleted}'`)).toBe("1");
        });

        it("complete a Gmail or Calendar sign-in only for the person who started it", async () => {
            const mine = hash();
            read(`insert into public.google_workspace_oauth_states (user_id, org_id, provider, state_hash, encrypted_state_config, state_config_iv, state_config_tag, expires_at)
                values ('${alice.id}', '${team}', 'google-calendar', '${mine}', 'ct', 'iv', 'tag', now() + interval '5 minutes')`);
            for (const user of [bob, dave, olivia, carol])
                expect((await user.db.rpc("complete_google_workspace_oauth", { p_state_hash: mine, p_provider: "google-calendar", p_tokens: tokens("attacker") })).data).toBe(false);
            expect(read(`select count(*) from public.user_google_workspace_tokens where encrypted_access_token = 'attacker-access'`)).toBe("0");
            // The wrong provider for the state.
            expect((await alice.db.rpc("complete_google_workspace_oauth", { p_state_hash: mine, p_provider: "gmail", p_tokens: tokens("x") })).data).toBe(false);
            expect((await alice.db.rpc("complete_google_workspace_oauth", { p_state_hash: mine, p_provider: "google-calendar", p_tokens: tokens("alice-cal") })).data).toBe(true);
            expect(read(`select user_id || ':' || org_id || ':' || write_enabled from public.user_google_workspace_tokens where encrypted_access_token = 'alice-cal-access'`)).toBe(`${alice.id}:${team}:true`);
        });

        it("disconnect only the caller's own connection; an organization's admins cannot", async () => {
            for (const user of [dave, olivia, bob]) {
                expect((await user.db.rpc("disconnect_google_drive", { p_user_id: alice.id, p_org_id: team })).error?.code).toBe("42501");
                expect((await user.db.rpc("disconnect_google_workspace", { p_user_id: alice.id, p_provider: "google-calendar", p_org_id: team })).error?.code).toBe("42501");
            }
            expect(read(`select count(*) from public.user_google_drive_tokens where user_id = '${alice.id}' and org_id = '${team}'`)).toBe("1");
            expect(read(`select count(*) from public.user_google_workspace_tokens where user_id = '${alice.id}' and org_id = '${team}'`)).toBe("1");

            const removed = await alice.db.rpc("disconnect_google_drive", { p_user_id: alice.id, p_org_id: team });
            expect(removed.error).toBeNull();
            // The removed row comes back without its secrets.
            expect(removed.data).toMatchObject({ user_id: alice.id, org_id: team });
            expect(JSON.stringify(removed.data)).not.toContain("alice-team-drive-access");
            expect(JSON.stringify(removed.data)).not.toContain("alice-team-drive-refresh");
            expect((await alice.db.rpc("disconnect_google_workspace", { p_user_id: alice.id, p_provider: "google-calendar", p_org_id: team })).error).toBeNull();
            expect(read(`select count(*) from public.user_google_drive_tokens where user_id = '${alice.id}' and org_id = '${team}'`)).toBe("0");
            expect(read(`select count(*) from public.user_google_workspace_tokens where user_id = '${alice.id}' and org_id = '${team}'`)).toBe("0");
        });
    });

    // -----------------------------------------------------------------------
    // The worker's trusted path
    // -----------------------------------------------------------------------

    it("still serves the secret key, which the worker and service mode use", async () => {
        const tokensForAll = await stack.admin.rpc("user_mcp_oauth_tokens_for", { p_connector_ids: [aPersonal, bPersonal] });
        expect(tokensForAll.error).toBeNull();
        expect((tokensForAll.data as unknown[]).length).toBe(2);
        const grant = await stack.admin.rpc("google_drive_grant", { p_user_id: bob.id, p_org_id: null });
        expect((grant.data as unknown[]).length).toBe(1);
        const read2 = await admin().from("user_google_drive_tokens").select("id").eq("user_id", bob.id);
        expect(read2.data).toHaveLength(1);
    });
});
