import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AUTH_SCHEMA_STUB } from "../helpers/authSchemaStub";

// Removing an organization member as the backend does it: as service_role,
// with auth.users owned by the auth service and readable by service_role
// only through functions that run as their owner, as on Supabase
// (supabase/postgres grants service_role USAGE on the auth schema and
// nothing on its tables). Opt in with MIKE_TEST_POSTGRES_CONTAINER; all
// writes go to a disposable database.
const container = process.env.MIKE_TEST_POSTGRES_CONTAINER;
const database = `mike_test_member_removal_${process.pid}_${Date.now()}`;
const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const q = (n: number) => `'${uid(n)}'`;
// Supabase's image makes `postgres` a non-superuser that cannot act as
// supabase_auth_admin; its superuser is supabase_admin. A plain Postgres
// image has only `postgres`, which is a superuser.
let superuser = "postgres";
const sql = (query: string): string => execFileSync("docker", [
    "exec", "-i", container!, "psql", "-U", superuser, "-d", database,
    "-v", "ON_ERROR_STOP=1", "-XqAt",
], { input: `${query}\n\\q\n`, encoding: "utf8", timeout: 60_000, stdio: ["pipe", "pipe", "pipe"] }).trim();
const migration = () => readFileSync(
    resolve(process.cwd(), "migrations/20261201_40_member_removal_auth_probe.sql"), "utf8");
const removeMember = () => sql(`set role service_role;
    select public.remove_org_member(${q(10)},${q(2)},${q(1)});`);
const members = () => sql(`select string_agg(user_id::text, ',' order by user_id)
    from public.org_members where org_id=${q(10)}`);

describe.skipIf(!container)("removing an organization member on Supabase's grants", () => {
    let created = false;
    beforeAll(() => {
        superuser = execFileSync("docker", ["exec", container!, "psql", "-U", "postgres", "-XqAt", "-c",
            "select coalesce((select rolname from pg_roles where rolname = 'supabase_admin' and rolsuper), 'postgres')"],
        { encoding: "utf8" }).trim();
        execFileSync("docker", ["exec", container!, "createdb", "-U", superuser, database]);
        created = true;
        sql(`do $$ begin
                if not exists (select from pg_roles where rolname='supabase_auth_admin') then
                    create role supabase_auth_admin;
                end if;
            end $$;
            create schema auth authorization supabase_auth_admin;
            grant usage on schema auth to anon, authenticated, service_role;
            set role supabase_auth_admin;
            create table auth.users(id uuid primary key,email text,raw_user_meta_data jsonb default '{}',created_at timestamptz default now());
            reset role;
            grant all on auth.users to postgres;`);
        sql(AUTH_SCHEMA_STUB);
        sql(readFileSync(resolve(process.cwd(), "schema.sql"), "utf8"));
    }, 120_000);
    afterAll(() => {
        if (created) execFileSync("docker", ["exec", container!, "dropdb", "-U", superuser, "--force", database]);
    });
    beforeEach(() => {
        sql(`truncate auth.users,public.organizations cascade;
            insert into auth.users(id,email) values (${q(1)},'owner@example.test'),(${q(2)},'member@example.test');
            insert into public.organizations(id,name,created_by,kind) values (${q(10)},'Test org',${q(1)},'team');
            insert into public.org_members(org_id,user_id,role) values (${q(10)},${q(1)},'owner'),(${q(10)},${q(2)},'member');`);
    });

    it("cannot read auth.users as service_role directly", () => {
        expect(() => sql("set role service_role; select count(*) from auth.users;")).toThrow(/permission denied/);
    });

    it("removes the member, whose departure cleanup reads auth.users as its owner", () => {
        removeMember();
        expect(members()).toBe(uid(1));
        expect(sql(`select count(*) from public.org_departure_events
            where org_id=${q(10)} and action='member.departed'`)).toBe("1");
    });

    it("still lets an account deletion take its memberships with it", () => {
        sql(`set role supabase_auth_admin; delete from auth.users where id=${q(2)};`);
        expect(members()).toBe(uid(1));
    });

    it("is what the migration makes of a database that ran the cleanup as the caller, and re-runs safely", () => {
        sql("alter function public.cleanup_removed_org_member_overrides() security invoker;");
        // remove_org_member is a definer function now, so the trigger would
        // run as its owner: delete the membership as service_role directly,
        // as the backend once did.
        expect(() => sql(`set role service_role;
            delete from public.org_members where org_id=${q(10)} and user_id=${q(2)};`))
            .toThrow(/permission denied for table users/);
        sql(migration());
        sql(migration());
        expect(sql(`select prosecdef from pg_proc
            where oid='public.cleanup_removed_org_member_overrides()'::regprocedure`)).toBe("t");
        removeMember();
        expect(members()).toBe(uid(1));
    });
});
