import type { Connections } from "./pool";

/**
 * Every role the connection can act as. Membership counts as much as holding
 * something oneself: a member can become the other role. So does the login
 * itself where the connection has taken on another role (`options=-c role=` in
 * the URL, or ALTER ROLE ... SET role): `reset role` gives it back.
 */
const MEMBER_OF = `member_of as (
  select r.* from pg_catalog.pg_roles r
  where pg_catalog.pg_has_role(current_user, r.oid, 'MEMBER') or pg_catalog.pg_has_role(session_user, r.oid, 'MEMBER')
)`;

/** What the connection can do, as Postgres reports it. */
const ROLE_SQL = `
with ${MEMBER_OF}
select
  current_user::text as name,
  session_user::text as login,
  (select pg_catalog.bool_or(rolsuper) from pg_catalog.pg_roles where rolname in (current_user, session_user)) as superuser,
  r.rolbypassrls as bypasses,
  (select pg_catalog.string_agg(attribute, ', ' order by attribute)
   from (values
     ('CREATEDB', (select pg_catalog.bool_or(rolcreatedb) from member_of)),
     ('CREATEROLE', (select pg_catalog.bool_or(rolcreaterole) from member_of)),
     ('REPLICATION', (select pg_catalog.bool_or(rolreplication) from member_of)),
     ('SUPERUSER', (select pg_catalog.bool_or(rolsuper) from member_of))
   ) held (attribute, yes) where yes) as attributes,
  (select pg_catalog.string_agg(rolname, ', ' order by rolname) from member_of
   where rolname like 'pg\\_%' and rolname <> 'pg_database_owner') as predefined,
  (select pg_catalog.string_agg(what, ', ')
   from (
     select 'the database' as what from pg_catalog.pg_database d
     where d.datname = pg_catalog.current_database() and d.datdba in (select oid from member_of)
     union all
     select 'the schema public' from pg_catalog.pg_namespace n
     where n.nspname = 'public' and n.nspowner in (select oid from member_of)
     union all
     select pg_catalog.count(*) || ' tables and views' from pg_catalog.pg_class c
     where c.relnamespace = pg_catalog.to_regnamespace('public') and c.relkind in ('r', 'p', 'v', 'm', 'f')
       and c.relowner in (select oid from member_of) having pg_catalog.count(*) > 0
     union all
     select pg_catalog.count(*) || ' functions' from pg_catalog.pg_proc p
     where p.pronamespace = pg_catalog.to_regnamespace('public')
       and p.proowner in (select oid from member_of) having pg_catalog.count(*) > 0
   ) owned) as owns,
  (select pg_catalog.string_agg(c.oid::pg_catalog.regclass::text, ', ' order by c.oid::pg_catalog.regclass::text)
   from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
   where c.relkind in ('r', 'p', 'v', 'm', 'f') and n.nspname <> 'information_schema' and n.nspname not like 'pg\\_%'
     and exists (select from member_of r where pg_catalog.has_table_privilege(r.oid, c.oid, 'TRIGGER, TRUNCATE, REFERENCES'))
  ) as beyond_rows,
  (select pg_catalog.string_agg(p.proname, ', ' order by p.proname)
   from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
   where p.prosecdef and p.prorettype = 'pg_catalog.trigger'::pg_catalog.regtype and n.nspname <> 'information_schema' and n.nspname not like 'pg\\_%'
     and exists (select from member_of r where pg_catalog.has_function_privilege(r.oid, p.oid, 'EXECUTE'))
     and exists (select from member_of r where pg_catalog.has_schema_privilege(r.oid, n.oid, 'USAGE'))
  ) as owner_triggers,
  exists (select from member_of r cross join pg_catalog.to_regclass('public.schema_migrations') ledger
   where pg_catalog.has_table_privilege(r.oid, ledger, 'SELECT, INSERT, UPDATE, DELETE')
     or pg_catalog.has_any_column_privilege(r.oid, ledger, 'SELECT, INSERT, UPDATE')) as reaches_ledger,
  (select pg_catalog.string_agg(c.oid::pg_catalog.regclass::text, ', ' order by c.oid::pg_catalog.regclass::text)
   from pg_catalog.pg_class c
   where c.relnamespace = pg_catalog.to_regnamespace('public') and c.relkind = 'S'
     and exists (select from member_of r where pg_catalog.has_sequence_privilege(r.oid, c.oid, 'UPDATE'))) as sets_sequences,
  (select pg_catalog.string_agg(n.nspname, ', ' order by n.nspname) from pg_catalog.pg_namespace n
   where n.nspname = any (pg_catalog.current_schemas(false) || 'public'::name)
     and exists (select from member_of r where pg_catalog.has_schema_privilege(r.oid, n.oid, 'CREATE'))) as creates_in,
  pg_catalog.pg_is_in_recovery() as standby,
  pg_catalog.current_setting('default_transaction_read_only') as read_only,
  pg_catalog.current_setting('TimeZone') as timezone,
  'public' = any (pg_catalog.current_schemas(false)) as resolves_public,
  (select pg_catalog.string_agg(s.name, ', ' order by s.at)
   from pg_catalog.unnest(pg_catalog.current_schemas(false)) with ordinality s (name, at)
   where s.name <> 'pg_catalog'
     and s.at < pg_catalog.array_position(pg_catalog.current_schemas(false), 'public'::name)) as before_public,
  (select count(*) from pg_catalog.pg_class c
   where c.relnamespace = pg_catalog.to_regnamespace('public') and c.relkind in ('r', 'p')) as tables,
  (select count(*) from pg_catalog.pg_class c
   where c.relnamespace = pg_catalog.to_regnamespace('public') and c.relkind in ('r', 'p') and c.relrowsecurity
     and (c.relforcerowsecurity or not pg_catalog.pg_has_role(current_user, c.relowner, 'USAGE'))) as hidden
from pg_catalog.pg_roles r
where r.rolname = current_user`;

const UTC = new Set(["UTC", "ETC/UTC", "GMT", "ETC/GMT", "UCT", "ETC/UCT", "ZULU"]);
/** What takes back what the backend does not need on Mike's own objects. */
const RESTORE_GRANTS = "run backend/scripts/migrate.sh up, as the database's owner, and revoke what is still there after it";
/**
 * Refuse a role the application cannot run as, or should not. The first kind
 * would otherwise surface as wrong data rather than as an error: row-level
 * security hides every row from a role it applies to, dates are cut at the
 * session's midnight, and database functions resolve table names through the
 * search path. The second would work, and hand whoever gets into the backend
 * the schema, the migration ledger and the server's other roles as well.
 *
 * This is one connection, once. That later ones do not lose rows unnoticed is
 * seen to where they are opened (./pool.ts).
 *
 * Refuse a server that takes no writes, too. Everything read above looks the
 * same there, and the first login or job would be what finds out.
 */
export async function verifyRole(connections: Connections): Promise<void> {
  const [role] = await connections.read(ROLE_SQL);
  const name = `"${role.name}"`;
  // The command for this depends on what else the role is for, so the way out
  // is the role made for it.
  const useAnother = "connect as mike_app, which backend/scripts/plain-postgres-prelude.sql creates";
  const problems: string[] = [];
  if (role.login !== role.name) {
    problems.push(
      `the connection logs in as "${role.login}" and only takes on ${name}, which it can undo at any time; ${useAnother}, and set no role in the URL or on the login`,
    );
  }
  if (role.superuser === "t") {
    problems.push(`it is a superuser; ${useAnother}`);
  } else {
    if (role.owns) problems.push(`it owns ${role.owns}, or is a member of a role that does; ${useAnother}`);
    if (role.attributes) problems.push(`it has ${role.attributes}, or is a member of a role that does; ${useAnother}`);
    // Postgres keeps names in pg_ for its own roles. Some read and write the
    // server's files and run its programs, which leads to the whole server, some
    // read or change every table, and the backend has no use for any of them.
    // (pg_database_owner is whoever owns the database, which is said above.)
    if (role.predefined) {
      problems.push(
        `it is a member of ${role.predefined}, itself or through another role; these are Postgres's own roles, with rights beyond Mike's rows: revoke that, or ${useAnother}`,
      );
    }
    if (role.beyond_rows) {
      problems.push(
        `it has TRIGGER, TRUNCATE or REFERENCES on ${role.beyond_rows}: code it attaches there runs as whoever writes the table, the owner included; ${RESTORE_GRANTS}`,
      );
    }
    if (role.owner_triggers) {
      problems.push(`it may attach ${role.owner_triggers} to a table of its own, and so act as the owner; ${RESTORE_GRANTS}`);
    }
    if (role.reaches_ledger === "t") {
      problems.push(
        "it can reach schema_migrations, which says what migrate.sh has still to run; as the database's owner: revoke all on public.schema_migrations from service_role, or from whom else it has that",
      );
    }
    if (role.sets_sequences) {
      problems.push(
        `it can set ${role.sets_sequences}, which could make new rows collide with old ones; as the database's owner: revoke update on all sequences in schema public from service_role`,
      );
    }
    if (role.creates_in) {
      problems.push(
        `it can create objects in ${role.creates_in}, where the names in Mike's own functions are looked up; as the owner of each: revoke create on that schema from public, or from whom else it has that`,
      );
    }
    if (role.bypasses !== "t" && Number(role.hidden) > 0) {
      problems.push(
        `row-level security hides ${role.hidden} of ${role.tables} tables from it; run as a superuser: alter role ${name} bypassrls`,
      );
    }
  }
  if (role.standby === "t") {
    problems.push("it reaches a standby server, which takes no writes; point MIKE_DATABASE_URL at the primary");
  } else if (role.read_only === "on") {
    problems.push(
      `its transactions are read-only (default_transaction_read_only); switch that off where it was set: in the URL, or for the role, the database or the server`,
    );
  }
  if (role.resolves_public !== "t") {
    problems.push(`its search_path does not include public; run: alter role ${name} set search_path = public`);
  }
  if (role.before_public) {
    problems.push(`its search_path finds ${role.before_public} before public; run: alter role ${name} set search_path = public`);
  }
  if (!UTC.has((role.timezone ?? "").toUpperCase())) {
    problems.push(`its time zone is ${role.timezone}, not UTC; run: alter role ${name} set timezone = 'UTC'`);
  }
  if (problems.length === 0) return;
  throw Object.assign(
    new Error(
      `The database role in MIKE_DATABASE_URL cannot run the backend:\n- ${problems.join("\n- ")}\n\nSee docs/plain-postgres.md.`,
    ),
    {
      code: "configuration_invalid",
      configurationFields: ["MIKE_DATABASE_URL"],
      configurationReasons: { MIKE_DATABASE_URL: "invalid" },
    },
  );
}
