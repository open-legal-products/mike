import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// The migration that adds last_used_at to every stored-credential table,
// against real PostgreSQL in a disposable database it creates and drops.
// Opt in with MIKE_TEST_POSTGRES_CONTAINER, naming a running postgres
// container that has Supabase's anon, authenticated and service_role roles.
const container = process.env.MIKE_TEST_POSTGRES_CONTAINER;
const database = `mike_credential_use_${process.pid}_${Date.now()}`;
const MIGRATION = "20261215_07_stored_credential_last_used.sql";
const USER = "00000000-0000-4000-8000-000000000001";
const ORG = "00000000-0000-4000-8000-0000000000b1";
const TABLES = [
    "user_api_keys",
    "org_api_keys",
    "user_courtlistener_connections",
    "user_mcp_connectors",
    "user_google_drive_tokens",
    "user_google_workspace_tokens",
];

const sql = (input: string) =>
    execFileSync(
        "docker",
        ["exec", "-i", container!, "psql", "-U", "postgres", "-d", database, "-v", "ON_ERROR_STOP=1", "-XqAt"],
        { input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] },
    ).trim();
const migrate = () => sql(readFileSync(resolve("migrations", MIGRATION), "utf8"));
const storage = (table: string) => sql(`select pg_relation_filenode('public.${table}')`);

describe.skipIf(!container)("recording when each stored credential was last used", () => {
    let created = false;
    beforeAll(() => {
        execFileSync("docker", ["exec", container!, "createdb", "-U", "postgres", database]);
        created = true;
        sql(
            "create schema auth; create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,raw_user_meta_data jsonb default '{}',created_at timestamptz default now());",
        );
        sql(readFileSync(resolve("schema.sql"), "utf8"));
    }, 180_000);
    afterAll(() => {
        if (created) execFileSync("docker", ["exec", container!, "dropdb", "-U", "postgres", "--force", database]);
    });

    it("gives a fresh install the column on every table", () => {
        for (const table of TABLES)
            expect([table, sql(`select data_type || ' ' || column_default from information_schema.columns where table_schema = 'public' and table_name = '${table}' and column_name = 'last_used_at'`)])
                .toEqual([table, "timestamp with time zone now()"]);
    });

    it("upgrades without rewriting a table, and counts existing credentials from the upgrade", () => {
        // A deployment from before the migration: the same tables, without
        // the column, already holding credentials.
        for (const table of TABLES) sql(`alter table public.${table} drop column last_used_at`);
        sql(`insert into auth.users(id,email,email_confirmed_at) values ('${USER}','owner@example.test',now());
          insert into public.organizations(id,name,created_by) values ('${ORG}','A firm','${USER}');
          insert into public.user_api_keys(user_id,provider,encrypted_key,iv,auth_tag) values ('${USER}','tavily','c','i','t');
          insert into public.org_api_keys(org_id,provider,encrypted_key,iv,auth_tag) values ('${ORG}','brave','c','i','t');
          insert into public.user_courtlistener_connections(user_id,encrypted_key,iv,auth_tag) values ('${USER}','c','i','t');
          insert into public.user_mcp_connectors(user_id,name,server_url,auth_type) values ('${USER}','Remote','https://mcp.example.test','bearer');
          insert into public.user_google_drive_tokens(user_id,encrypted_access_token) values ('${USER}','c');
          insert into public.user_google_workspace_tokens(user_id,provider,account_email,account_id,encrypted_access_token,access_token_iv,access_token_tag,encrypted_refresh_token,refresh_token_iv,refresh_token_tag,scope,expires_at)
            values ('${USER}','gmail','owner@example.test','1','c','i','t','c','i','t','s',now());`);
        const before = Object.fromEntries(TABLES.map((table) => [table, storage(table)]));
        const startedAt = sql("select now()");

        migrate();

        for (const table of TABLES) {
            expect([table, storage(table)]).toEqual([table, before[table]]);
            expect([table, sql(`select count(*) from public.${table} where last_used_at is null or last_used_at < '${startedAt}'`)])
                .toEqual([table, "0"]);
        }
    });

    it("starts a new credential's clock when it is stored", () => {
        sql(`delete from public.user_api_keys; insert into public.user_api_keys(user_id,provider,encrypted_key,iv,auth_tag) values ('${USER}','brave','c','i','t');`);
        expect(sql("select (now() - last_used_at) < interval '1 minute' from public.user_api_keys")).toBe("t");
    });

    it("changes nothing when it runs again", () => {
        const kept = sql("select string_agg(last_used_at::text, ',' order by provider) from public.user_api_keys");
        migrate();
        expect(sql("select string_agg(last_used_at::text, ',' order by provider) from public.user_api_keys")).toBe(kept);
    });
});
