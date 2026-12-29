import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { stackAccounts, stackDb } from "../helpers/stack";

// Trigger functions that run as the owner of the database (schema.sql,
// 20261222_02_owner_rights_triggers.sql). Whoever can put one on a table of
// their own, or their code on a table one of them writes, acts as the owner.
// Gated like the other suites: it runs only against a real (local) stack.
const ready = process.env.SUPABASE_TEST_URL && process.env.SUPABASE_TEST_SERVICE_ROLE_KEY && process.env.SUPABASE_TEST_DB_URL;
const MIGRATION = path.join(__dirname, "../../../migrations/20261222_02_owner_rights_triggers.sql");
const ON_ACCOUNTS = ["handle_new_user", "handle_user_email_updated", "initialize_new_user_memory"];
/** Every login of the backend, and what they are members of. Those the database has. */
const RUNTIME = ["anon", "authenticated", "service_role", "mike_app", "mike_auth", "mike_accounts"];

(ready ? describe : describe.skip)("what runs as the owner of the database", () => {
  let owner: Client;
  let roles: string[] = [];
  let supabase = false;
  beforeAll(async () => {
    owner = new Client({ connectionString: process.env.SUPABASE_TEST_DB_URL });
    await owner.connect();
    roles = (await owner.query("select rolname from pg_roles where rolname = any($1)", [RUNTIME])).rows.map((row) => row.rolname);
    supabase = (await owner.query("select from pg_roles where rolname = 'supabase_admin'")).rowCount === 1;
  });
  afterAll(() => owner?.end());

  /** Undo whatever `work` does, and answer the code of the error it ends with. */
  const attempt = async (work: () => Promise<unknown>): Promise<string> => {
    await owner.query("begin");
    try {
      await work();
      return "allowed";
    } catch (error) {
      return (error as { code: string }).code;
    } finally {
      await owner.query("rollback");
      await owner.query("reset role");
    }
  };
  const executable = async () =>
    (await owner.query(
      `select p.proname, r.rolname from pg_proc p, pg_roles r
       where p.pronamespace = 'public'::regnamespace and p.prosecdef and p.prorettype = 'trigger'::regtype
         and r.rolname = any($1) and has_function_privilege(r.oid, p.oid, 'execute') order by 1, 2`, [roles])).rows;
  /** What a login could do with one of them: a table of its own, with rows it made up. */
  const fire = async (name: string, role: string) => {
    await owner.query(`set local role ${role}`);
    await owner.query("create temp table made_up (id uuid, email text, email_confirmed_at timestamptz, raw_user_meta_data jsonb) on commit drop");
    await owner.query(`create trigger fire after insert or update on made_up for each row execute function public.${name}()`);
    await owner.query("insert into made_up values ($1, 'old@example.test', now(), '{}')", [randomUUID()]);
    await owner.query("update made_up set email = 'new@example.test'");
  };

  it("is nobody's to attach to a table of their own", async () => {
    expect(await executable()).toEqual([]);
    for (const role of roles) {
      for (const name of ON_ACCOUNTS) expect(await attempt(() => fire(name, role)), `${name} as ${role}`).toBe("42501");
    }
  });

  it("does nothing off auth.users, even for the owner", async () => {
    for (const name of ON_ACCOUNTS) {
      const [{ current_user: me }] = (await owner.query("select current_user")).rows;
      expect(await attempt(() => fire(name, `"${me}"`)), name).toBe("42501");
    }
  });

  it("still runs where the schema put it, for whoever makes the account", async () => {
    const email = `trigger-${randomUUID()}@example.test`;
    const { data, error } = await stackAccounts().createUser({ email, password: "StackTest1!", email_confirm: true });
    expect(error).toBeNull();
    const id = data.user!.id;
    const [made] = (await owner.query(
      `select (select email from public.user_profiles where user_id = $1) as email,
         exists (select from public.memory_files where user_id = $1 and scope = 'user') as memory`, [id])).rows;
    expect(made).toEqual({ email, memory: true });
    expect((await stackAccounts().deleteUser(id)).error).toBeNull();
  });

  it("cannot be given code to run by the backend's own login", async () => {
    // Supabase grants all of it on each new table, to a role nobody logs in
    // as: PostgREST, the way in, has no request that creates a trigger.
    if (supabase) return;
    const held = async () =>
      (await owner.query(
        `select c.relname, r.rolname from pg_class c, pg_roles r
         where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') and r.rolname = any($1)
           and has_table_privilege(r.oid, c.oid, 'trigger, truncate, references') order by 1, 2`, [roles])).rows;
    expect(await held()).toEqual([]);
    const attach = (table: string) => attempt(async () => {
      await owner.query("create function public.zz_as_owner() returns trigger language plpgsql as $$ begin return new; end $$");
      await owner.query("grant execute on function public.zz_as_owner() to service_role");
      await owner.query("set local role service_role");
      await owner.query(`create trigger zz before insert on public.${table} for each row execute function public.zz_as_owner()`);
    });
    for (const table of ["org_departure_events", "org_departure_archives", "chat_subagent_runs"]) expect(await attach(table), table).toBe("42501");
    // The data it is there for, it still has.
    const db = stackDb();
    for (const table of ["org_departure_events", "org_departure_archives", "chat_subagent_runs"]) {
      expect((await db.from(table).select("*").limit(1)).error, table).toBeNull();
    }
  });

  it("is taken back from an install that had given it away", async () => {
    const migration = readFileSync(MIGRATION, "utf8");
    await owner.query("begin");
    try {
      await owner.query(`
        grant execute on function public.handle_new_user(), public.handle_user_email_updated(), public.document_text_changed() to public, service_role;
        grant all on public.org_departure_events, public.org_departure_archives, public.chat_subagent_runs to service_role`);
      expect((await executable()).length).toBeGreaterThan(0);
      // Twice, as an interrupted upgrade might.
      await owner.query(migration);
      await owner.query(migration);
      expect(await executable()).toEqual([]);
      const { rows } = await owner.query(
        `select c.relname, privilege from pg_class c, unnest(array['select', 'insert', 'update', 'delete', 'truncate', 'references', 'trigger']) privilege
         where c.oid = any(array['public.org_departure_events', 'public.org_departure_archives', 'public.chat_subagent_runs']::regclass[])
           and has_table_privilege('service_role', c.oid, privilege) order by 1, 2`);
      expect([...new Set(rows.map((row) => row.privilege))]).toEqual(["delete", "insert", "select", "update"]);
      expect(rows).toHaveLength(12);
    } finally {
      await owner.query("rollback");
    }
  });

  it("keeps the functions out of reach of a deployment that grants every table privilege again", async () => {
    // Compose's db-init, backend/scripts/vercel-start.sh and the desktop app
    // do this after the migrations, so there the three tables get TRIGGER back.
    await owner.query("begin");
    try {
      await owner.query("grant all privileges on all tables in schema public to service_role");
      await owner.query("grant all privileges on all sequences in schema public to service_role");
      const { rows } = await owner.query("select has_table_privilege('service_role', 'public.org_departure_events', 'trigger') as attaches");
      expect(rows).toEqual([{ attaches: true }]);
      expect(await executable()).toEqual([]);
    } finally {
      await owner.query("rollback");
    }
  });

  it("stops the upgrade at a trigger somebody had attached before, which would go on running", async () => {
    const migration = readFileSync(MIGRATION, "utf8");
    for (const name of ["document_text_changed", "touch_chat_from_message", "handle_new_user"]) {
      // Without EXECUTE none can be attached any more, but Postgres does not
      // ask for it again when one fires.
      const upgrade = attempt(async () => {
        await owner.query("create table public.zz_made_up (id uuid, document_id uuid, storage_path text)");
        await owner.query(`create trigger zz after insert on public.zz_made_up for each row execute function public.${name}()`);
        await owner.query(migration);
      });
      expect(await upgrade, name).toBe("55000");
    }
    // The schema's own are known to it, each of them.
    expect(await attempt(() => owner.query(migration))).toBe("allowed");
  });
});
