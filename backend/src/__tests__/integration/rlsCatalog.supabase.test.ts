import { describe, expect, it } from "vitest";
import { rlsStackAvailable, sql } from "../helpers/rlsStack";

// Structural rules every table, policy and function must meet, read from the
// database's own catalogs. They hold for objects added later without anyone
// remembering to extend a list: a new table with no row-level security, a
// new function anyone can call, or a definer function with a loose search
// path fails here. Runs against a real stack; see scripts/test-stack.sh.
const maybeDescribe = rlsStackAvailable ? describe : describe.skip;

function rows<T>(query: string): T[] {
    const out = sql(
        `select coalesce(json_agg(t), '[]'::json)::text from (${query}) t`,
    );
    return JSON.parse(out) as T[];
}

const names = (list: Array<{ name: string }>) => list.map((r) => r.name).sort();

// Tables the signed-in user has no privilege on at all. Everything they need
// from these goes through a narrow function. A table leaves this list only
// with policies and a reason; a table missing from both this list and the
// policy catalog fails "every table is either closed or has a policy".
const SERVICE_SCHEMAS = "('public', 'authz')";

maybeDescribe("database catalog: row-level security structure", () => {
    it("has row-level security enabled on every table", () => {
        const open = rows<{ name: string }>(`
            select n.nspname || '.' || c.relname as name
            from pg_class c join pg_namespace n on n.oid = c.relnamespace
            where n.nspname in ${SERVICE_SCHEMAS}
              and c.relkind in ('r', 'p') and not c.relrowsecurity`);
        expect(names(open)).toEqual([]);
    });

    it("gives the anonymous role nothing: no table, sequence or function but the gate", () => {
        const tables = rows<{ name: string }>(`
            select distinct table_schema || '.' || table_name || ' ' || privilege_type as name
            from information_schema.role_table_grants
            where grantee in ('anon', 'PUBLIC') and table_schema in ${SERVICE_SCHEMAS}`);
        expect(names(tables)).toEqual([]);

        const functions = rows<{ name: string }>(`
            select p.oid::regprocedure::text as name
            from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname in ${SERVICE_SCHEMAS}
              and p.prorettype <> 'trigger'::regtype
              -- Functions an extension installed (pg_trgm) are not ours.
              and not exists (select 1 from pg_depend d
                              where d.objid = p.oid and d.deptype = 'e')
              and (has_function_privilege('anon', p.oid, 'execute')
                   or exists (
                     select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                     where a.grantee = 0 and a.privilege_type = 'EXECUTE'))`);
        // The gate itself, which PostgREST calls as the role a request runs
        // as, and which lets the anonymous role on to be refused by the above.
        expect(names(functions)).toEqual(["authz.check_request()"]);

        // A sequence hands its next number to whoever holds USAGE on it, and
        // a platform's default privileges can hand a new one to these roles
        // without a migration saying so.
        const sequences = rows<{ name: string }>(`
            select n.nspname || '.' || c.relname || ' ' || r.rolname as name
            from pg_class c join pg_namespace n on n.oid = c.relnamespace,
                 (values ('anon'), ('authenticated'), ('public')) as r(rolname)
            where n.nspname in ${SERVICE_SCHEMAS} and c.relkind = 'S'
              and (has_sequence_privilege(r.rolname, c.oid, 'usage')
                   or has_sequence_privilege(r.rolname, c.oid, 'select')
                   or has_sequence_privilege(r.rolname, c.oid, 'update'))`);
        expect(names(sequences)).toEqual([]);
    });

    it("leaves no function of the authz schema to PUBLIC, of any kind", () => {
        const open = rows<{ name: string }>(`
            select p.oid::regprocedure::text as name
            from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'authz'
              and exists (
                select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                where a.grantee = 0 and a.privilege_type = 'EXECUTE')`);
        expect(names(open)).toEqual([]);
    });

    it("never grants a signed-in user truncate, references or trigger", () => {
        const grants = rows<{ name: string }>(`
            select table_schema || '.' || table_name || ' ' || privilege_type as name
            from information_schema.role_table_grants
            where grantee = 'authenticated' and table_schema in ${SERVICE_SCHEMAS}
              and privilege_type in ('TRUNCATE', 'REFERENCES', 'TRIGGER')`);
        expect(names(grants)).toEqual([]);
    });

    it("writes every policy for the signed-in role only", () => {
        const loose = rows<{ name: string }>(`
            select schemaname || '.' || tablename || ' / ' || policyname as name
            from pg_policies
            where schemaname in ${SERVICE_SCHEMAS}
              and roles::text[] <> array['authenticated']`);
        expect(names(loose)).toEqual([]);
    });

    // A policy's functions that take the row refuse by raising, and only for a
    // row the statement's own conditions found: an error would say the row
    // exists. The restrictive policy is evaluated first and answers false.
    it("shows rows of any table with a policy only to a transaction that has an identity", () => {
        const ungated = rows<{ name: string }>(`
            select c.oid::regclass::text as name
            from pg_class c join pg_namespace n on n.oid = c.relnamespace
            where n.nspname in ${SERVICE_SCHEMAS} and c.relkind in ('r', 'p')
              and exists (select 1 from pg_policy p where p.polrelid = c.oid and p.polpermissive)
              and not exists (
                select 1 from pg_policies g
                where g.schemaname = n.nspname and g.tablename = c.relname
                  and g.policyname = 'request_has_identity' and g.permissive = 'RESTRICTIVE' and g.cmd = 'ALL'
                  and g.roles::text[] = array['authenticated']
                  and g.qual = g.with_check
                  and g.qual = '( SELECT authz.has_identity(' ||
                    case when c.relname in ('user_profiles', 'user_router_models')
                         then quote_literal('/' || c.relname) else 'NULL' end ||
                    '::text) AS has_identity)')`);
        expect(names(ungated)).toEqual([]);
        // Nothing else is restrictive, so nothing else is in front of it.
        expect(rows<{ n: number }>(`
            select count(*)::int as n from pg_policies
            where schemaname in ${SERVICE_SCHEMAS} and permissive = 'RESTRICTIVE' and policyname <> 'request_has_identity'`)[0].n).toBe(0);
    });

    // request_has_identity stands in front of what a policy asks of a row. It
    // does not stand in front of what Postgres works out before any row:
    // `(select f())` and `ARRAY(select f())` with nothing of the row in them
    // become the key of an index scan or of a join where the planner likes,
    // and a refusal raised there depends on the plan, which depends on the
    // table's statistics. So what a policy asks without the row must be unable
    // to refuse. Everything else it calls either takes a column of the row, or
    // is the list a column is looked up in, which is made when a row asks.
    it("asks nothing that can refuse for want of an identity before a row is reached", () => {
        // Null, '' or nothing where authz.uid() raises: rlsUserLogin calls each
        // as a login with no session and as a limited one.
        const quiet = new Set(["authz.row_uid", "authz.row_email", "authz.has_identity", "authz.org_ids", "authz.deleted_owned_org_ids"]);
        const policies = rows<{ name: string; text: string; functions: string[] }>(`
            select c.oid::regclass::text || ' / ' || p.polname as name,
                   coalesce(pg_get_expr(p.polqual, p.polrelid), '') || ' ' || coalesce(pg_get_expr(p.polwithcheck, p.polrelid), '') as text,
                   coalesce((select array_agg(distinct f.pronamespace::regnamespace::text || '.' || f.proname)
                             from pg_depend d join pg_proc f on f.oid = d.refobjid
                             where d.classid = 'pg_policy'::regclass and d.objid = p.oid
                               and d.refclassid = 'pg_proc'::regclass), '{}') as functions
            from pg_policy p join pg_class c on c.oid = p.polrelid join pg_namespace n on n.oid = c.relnamespace
            where n.nspname in ${SERVICE_SCHEMAS}`);
        expect(policies.length).toBeGreaterThan(150);
        const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const offending: string[] = [];
        let asked = 0;
        for (const { name, text, functions } of policies) {
            for (const fn of functions) {
                // Printed with its schema: the catalog is read with only public on the path.
                expect(fn.startsWith("authz."), `${name}: ${fn}`).toBe(true);
                if (quiet.has(fn)) continue;
                const calls = [...text.matchAll(new RegExp(`${escaped(fn)}\\(`, "g"))];
                expect(calls.length, `${name}: ${fn}`).toBeGreaterThan(0);
                for (const call of calls) {
                    asked += 1;
                    let [depth, end] = [1, call.index + call[0].length];
                    for (; depth > 0 && end < text.length; end += 1) depth += text[end] === "(" ? 1 : text[end] === ")" ? -1 : 0;
                    const args = text.slice(call.index + call[0].length, end - 1);
                    const list = `IN ( SELECT ${fn}() AS ${fn.split(".")[1]})`;
                    const asList = args === "" && text.slice(call.index - "IN ( SELECT ".length, call.index - "IN ( SELECT ".length + list.length) === list;
                    // What is left of the arguments without constants, casts and the names of functions.
                    const column = /[a-z_]/.test(
                        args.replace(/'(?:[^']|'')*'/g, "").replace(/::[a-z ]+(\[\])?/g, "").replace(/[a-z_.]+\(/g, "(").replace(/\b(NULL|true|false)\b/g, ""),
                    );
                    if (!asList && !column) offending.push(`${name}: ${fn}(${args})`);
                }
            }
        }
        expect(offending).toEqual([]);
        expect(asked).toBeGreaterThan(100);
    });

    // A row trigger and a policy's WITH CHECK both run before
    // request_has_identity is asked about a new row, and what they raise
    // depends on what the row names. The statement is refused before either.
    it("refuses to add a row without an identity before anything has looked at the row", () => {
        const unguarded = rows<{ name: string }>(`
            select c.oid::regclass::text as name
            from pg_class c join pg_namespace n on n.oid = c.relnamespace
            where n.nspname in ${SERVICE_SCHEMAS} and c.relkind in ('r', 'p')
              and (has_table_privilege('authenticated', c.oid, 'insert')
                   or has_any_column_privilege('authenticated', c.oid, 'insert'))
              and not exists (
                select 1 from pg_trigger t
                where t.tgrelid = c.oid and t.tgname = 'request_has_identity' and t.tgenabled = 'O'
                  and t.tgfoid = 'authz.refuse_insert_without_identity()'::regprocedure
                  -- Before, for the statement, on insert.
                  and t.tgtype = 2 + 4)`);
        expect(names(unguarded)).toEqual([]);
    });

    it("backs every privilege a signed-in user holds with a policy for that command", () => {
        // A grant without a policy is a table that looks open and returns
        // nothing; a policy without a grant is dead. Either is a mistake.
        const unbacked = rows<{ name: string }>(`
            with granted as (
              select table_schema, table_name, privilege_type
              from information_schema.role_table_grants
              where grantee = 'authenticated' and table_schema in ${SERVICE_SCHEMAS}
              union
              select table_schema, table_name, privilege_type
              from information_schema.column_privileges
              where grantee = 'authenticated' and table_schema in ${SERVICE_SCHEMAS}
            )
            select g.table_schema || '.' || g.table_name || ' ' || g.privilege_type as name
            from granted g
            join pg_class c on c.relname = g.table_name
            join pg_namespace n on n.oid = c.relnamespace and n.nspname = g.table_schema
            where c.relkind in ('r', 'p')
              and not exists (
                select 1 from pg_policies p
                where p.schemaname = g.table_schema and p.tablename = g.table_name
                  and p.permissive = 'PERMISSIVE'
                  and p.cmd in ('ALL', g.privilege_type))`);
        expect(names(unbacked)).toEqual([]);

        const dead = rows<{ name: string }>(`
            select p.schemaname || '.' || p.tablename || ' / ' || p.policyname || ' (' || p.cmd || ')' as name
            from pg_policies p
            where p.schemaname in ${SERVICE_SCHEMAS} and p.cmd <> 'ALL'
              and not has_table_privilege('authenticated', format('%I.%I', p.schemaname, p.tablename), p.cmd)
              and not has_any_column_privilege('authenticated', format('%I.%I', p.schemaname, p.tablename), p.cmd)`);
        expect(names(dead)).toEqual([]);
    });

    it("exposes views to a signed-in user only when they run with the caller's rights", () => {
        const views = rows<{ name: string }>(`
            select n.nspname || '.' || c.relname as name
            from pg_class c join pg_namespace n on n.oid = c.relnamespace
            where n.nspname in ${SERVICE_SCHEMAS} and c.relkind in ('v', 'm')
              and has_table_privilege('authenticated', c.oid, 'select')
              and not coalesce(c.reloptions @> array['security_invoker=true'], false)
              and not coalesce(c.reloptions @> array['security_invoker=on'], false)`);
        expect(names(views)).toEqual([]);
    });
});

maybeDescribe("database catalog: function hygiene", () => {
    it("pins the search path of every function that runs with its owner's rights", () => {
        const loose = rows<{ name: string }>(`
            select p.oid::regprocedure::text as name
            from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname in ${SERVICE_SCHEMAS} and p.prosecdef
              and not exists (
                select 1 from unnest(coalesce(p.proconfig, '{}')) setting
                where setting like 'search_path=%')`);
        expect(names(loose)).toEqual([]);
    });

    // A session's temporary schema is searched before every schema a path
    // lists, unless the path says where it comes. So a path either lists
    // nothing, and every name in the function says its schema, or it puts
    // pg_temp last. One that lists a schema and stops there would find a
    // caller's temporary table before the real one.
    it("gives no owner-rights function a search path a temporary object could get in front of", () => {
        const open = rows<{ name: string }>(`
            select p.oid::regprocedure::text || ' ' || setting as name
            from pg_proc p join pg_namespace n on n.oid = p.pronamespace,
                 unnest(coalesce(p.proconfig, '{}')) setting
            where n.nspname in ${SERVICE_SCHEMAS} and p.prosecdef
              and setting like 'search_path=%'
              and setting <> 'search_path=""'
              and setting !~ '(^search_path=|, *)"?pg_temp"?$'`);
        expect(names(open)).toEqual([]);
        // And nobody a request runs as can make one to begin with, where the
        // database is reached directly.
        if (sql("select count(*) from pg_roles where rolname = 'mike_user'") === "1") {
            expect(sql("select has_database_privilege('mike_user', current_database(), 'TEMP') or has_database_privilege('authenticated', current_database(), 'TEMP')")).toBe("f");
        }
    });

    it("lets a signed-in user call an owner-rights function only if it identifies the caller", () => {
        // An owner-rights function skips row-level security, so one a user
        // can call must decide for itself who is asking. The check is on the
        // source: it has to call a helper in the authz schema, all of which
        // answer about the caller only, or read auth.uid() itself. Functions that are safe for anyone signed in and
        // take no identity are listed, each with its reason.
        const ANY_SIGNED_IN: Record<string, string> = {
            "authz_ping()": "returns true; proves the gate let the request through",
            "get_skill_addon_asset_files(uuid,uuid)":
                "files of an active built-in add-on, which every signed-in user may install",
            "delete_org_api_key(uuid,text)":
                "delegates to org_api_key_assert_manager, which requires the caller to administer the organization",
            "set_org_api_key_enabled(uuid,text,boolean)":
                "delegates to org_api_key_assert_manager",
            "update_org_api_key_settings(uuid,text,jsonb)":
                "delegates to org_api_key_assert_manager",
            "personal_org_ids_among(uuid[])":
                "says which of the given organization ids are personal workspaces; personal-workspace rules apply to everyone",
            "list_tabular_review_grants(uuid,text,uuid)":
                "delegates to tabular_review_actor_role, which binds the actor to the caller",
            "tabular_review_has_grants(uuid,text,uuid)":
                "delegates to tabular_review_actor_role, which binds the actor to the caller",
        };
        const unguarded = rows<{ name: string }>(`
            select p.oid::regprocedure::text as name
            from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.prosecdef
              and p.prorettype <> 'trigger'::regtype
              and has_function_privilege('authenticated', p.oid, 'execute')
              and p.prosrc !~* '(authz\\.[a-z_]+|auth\\.uid)\\s*\\('`);
        const unexplained = names(unguarded).filter(
            (name) => !Object.hasOwn(ANY_SIGNED_IN, name),
        );
        expect(unexplained).toEqual([]);
    });

    it("keeps the request gate's own tables and registration closed", () => {
        const reachable = rows<{ name: string }>(`
            select p.oid::regprocedure::text as name
            from pg_proc p
            where p.oid in ('authz.register_gate_key(text,text)'::regprocedure,
                            'authz.revoke_gate_keys(text)'::regprocedure)
              and (has_function_privilege('authenticated', p.oid, 'execute')
                   or has_function_privilege('anon', p.oid, 'execute')
                   or has_function_privilege('service_role', p.oid, 'execute'))`);
        expect(names(reachable)).toEqual([]);
        expect(
            sql(`select has_table_privilege('authenticated', 'authz.gate_keys', 'select')
                     or has_table_privilege('service_role', 'authz.gate_keys', 'select')`),
        ).toBe("f");
    });

    it("runs the gate before every data API request", () => {
        expect(
            sql(`select coalesce((
                   select setting from pg_db_role_setting s
                   join pg_roles r on r.oid = s.setrole,
                   unnest(s.setconfig) setting
                   where r.rolname = 'authenticator'
                     and setting like 'pgrst.db_pre_request=%' limit 1), '')`),
        ).toBe("pgrst.db_pre_request=authz.check_request");
    });
});

maybeDescribe("database catalog: what a signed-in user can reach", () => {
    it("reports closed tables and callable functions (for review, never empty by accident)", () => {
        const closed = rows<{ name: string }>(`
            select c.relname as name
            from pg_class c join pg_namespace n on n.oid = c.relnamespace
            where n.nspname = 'public' and c.relkind in ('r', 'p')
              and not has_table_privilege('authenticated', c.oid, 'select, insert, update, delete')
              and not has_any_column_privilege('authenticated', c.oid, 'select, insert, update')`);
        const all = Number(
            sql(`select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
                 where n.nspname = 'public' and c.relkind in ('r', 'p')`),
        );
        // The job queue and the gate must always be closed, whatever else changes.
        expect(names(closed)).toContain("db_jobs");
        expect(closed.length).toBeLessThan(all);
    });
});
