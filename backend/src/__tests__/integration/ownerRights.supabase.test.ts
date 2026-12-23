import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { beforeAll, describe, expect, it } from "vitest";
import { literal, ownerSql, undone } from "../helpers/ownerSql";

// Trigger functions that run as the owner of the database (schema.sql,
// 20261222_02_owner_rights_triggers.sql). Whoever can put one on a table of
// their own, or their code on a table one of them writes, acts as the owner.
// Gated like the other suites: it runs only against a real (local) stack.
const url = process.env.SUPABASE_TEST_URL;
const serviceKey = process.env.SUPABASE_TEST_SERVICE_ROLE_KEY;
const ready = url && serviceKey && process.env.SUPABASE_TEST_DB_URL;
const MIGRATION = path.join(__dirname, "../../../migrations/20261222_02_owner_rights_triggers.sql");
const ON_ACCOUNTS = ["handle_new_user", "handle_user_email_updated", "initialize_new_user_memory"];
const ROLES = ["anon", "authenticated", "service_role"];
const NARROWED = ["chat_subagent_runs", "org_departure_archives", "org_departure_events"];
const roleNames = ROLES.map(literal).join(", ");

/** The trigger functions with the owner's rights, and which of those roles may use each. */
const EXECUTABLE = `
  select p.proname, r.rolname from pg_proc p, pg_roles r
  where p.pronamespace = 'public'::regnamespace and p.prosecdef and p.prorettype = 'trigger'::regtype
    and r.rolname in (${roleNames}) and has_function_privilege(r.oid, p.oid, 'execute') order by 1, 2`;

/** What a login could do with one of them: a table of its own, with rows it made up. */
const fire = (name: string, role: string) => `
  set local role ${role};
  create temp table made_up (id uuid, email text, email_confirmed_at timestamptz, raw_user_meta_data jsonb) on commit drop;
  create trigger fire after insert or update on made_up for each row execute function public.${name}();
  insert into made_up values (${literal(randomUUID())}, 'old@example.test', now(), '{}');
  update made_up set email = 'new@example.test'`;

(ready ? describe : describe.skip)("what runs as the owner of the database", () => {
  let admin: SupabaseClient;
  let supabase = false;
  beforeAll(() => {
    admin = createClient(url!, serviceKey!, { auth: { persistSession: false, autoRefreshToken: false } });
    supabase = ownerSql("select 1 from pg_roles where rolname = 'supabase_admin'").length === 1;
  });

  it("is nobody's to attach to a table of their own", () => {
    expect(ownerSql(EXECUTABLE)).toEqual([]);
    for (const role of ROLES) {
      for (const name of ON_ACCOUNTS) expect(undone(fire(name, role)).code, `${name} as ${role}`).toBe("42501");
    }
  });

  it("does nothing off auth.users, even for the owner", () => {
    const [[me]] = ownerSql("select current_user");
    for (const name of ON_ACCOUNTS) expect(undone(fire(name, `"${me}"`)).code, name).toBe("42501");
  });

  it("still runs where the schema put it, for whoever makes the account", async () => {
    const email = `trigger-${randomUUID()}@example.test`;
    const { data, error } = await admin.auth.admin.createUser({ email, password: "StackTest1!", email_confirm: true });
    expect(error).toBeNull();
    const id = literal(data.user!.id);
    expect(ownerSql(`
      select (select email from public.user_profiles where user_id = ${id}),
        exists (select from public.memory_files where user_id = ${id} and scope = 'user')`)).toEqual([[email, "t"]]);
    expect((await admin.auth.admin.deleteUser(data.user!.id)).error).toBeNull();
  });

  it("cannot be given code to run by the backend's own role", async () => {
    // Supabase grants all of it on each new table, to a role nobody logs in
    // as: PostgREST, the way in, has no request that creates a trigger.
    if (supabase) return;
    expect(ownerSql(`
      select c.relname, r.rolname from pg_class c, pg_roles r
      where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') and r.rolname in (${roleNames})
        and has_table_privilege(r.oid, c.oid, 'trigger, truncate, references') order by 1, 2`)).toEqual([]);
    for (const table of NARROWED) {
      const attached = undone(`
        create function public.zz_as_owner() returns trigger language plpgsql as $$ begin return new; end $$;
        grant execute on function public.zz_as_owner() to service_role;
        set local role service_role;
        create trigger zz before insert on public.${table} for each row execute function public.zz_as_owner()`);
      expect(attached.code, table).toBe("42501");
      // The data it is there for, it still has.
      expect((await admin.from(table).select("*").limit(1)).error, table).toBeNull();
    }
  });

  it("is taken back from an install that had given it away", () => {
    const migration = readFileSync(MIGRATION, "utf8");
    const tables = NARROWED.map((table) => `public.${table}`);
    const given = `
      grant execute on function public.handle_new_user(), public.handle_user_email_updated(), public.document_text_changed() to public, service_role;
      grant all on ${tables.join(", ")} to service_role`;
    expect(undone(`${given};\n${EXECUTABLE}`).rows.length).toBeGreaterThan(0);
    // Twice, as an interrupted upgrade might.
    const { rows, code } = undone(`${given};\n${migration}\n;${migration}\n;${EXECUTABLE};
      select c.relname, privilege from pg_class c, unnest(array['select', 'insert', 'update', 'delete', 'truncate', 'references', 'trigger']) privilege
      where c.oid = any(array[${tables.map(literal).join(", ")}]::regclass[])
        and has_table_privilege('service_role', c.oid, privilege) order by 1, 2`);
    expect(code).toBeNull();
    // Nothing from the first query, so only the privileges on the three tables.
    expect(rows).toEqual(NARROWED.flatMap((table) => ["delete", "insert", "select", "update"].map((privilege) => [table, privilege])));
  });

  it("keeps the functions out of reach of a deployment that grants every table privilege again", () => {
    // Compose's db-init, backend/scripts/vercel-start.sh and the desktop app
    // do this after the migrations, so there the three tables get TRIGGER back.
    const { rows, code } = undone(`
      grant all privileges on all tables in schema public to service_role;
      grant all privileges on all sequences in schema public to service_role;
      select has_table_privilege('service_role', 'public.${NARROWED[0]}', 'trigger');
      ${EXECUTABLE}`);
    expect({ rows, code }).toEqual({ rows: [["t"]], code: null });
  });

  it("stops the upgrade at a trigger somebody had attached before, which would go on running", () => {
    const migration = readFileSync(MIGRATION, "utf8");
    // Without EXECUTE none can be attached any more, but Postgres does not ask
    // for it again when one fires.
    const attached = (name: string) => `
      create table public.zz_made_up (id uuid, document_id uuid, storage_path text);
      create trigger zz after insert on public.zz_made_up for each row execute function public.${name}()`;
    for (const name of ["document_text_changed", "touch_chat_from_message", "handle_new_user"]) {
      expect(undone(`${attached(name)};\n${migration}`).code, name).toBe("55000");
    }
    // The schema's own are known to it, each of them.
    expect(undone(migration).code).toBeNull();
  });
});
