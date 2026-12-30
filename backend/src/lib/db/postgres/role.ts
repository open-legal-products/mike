import { log } from "../../log";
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

/**
 * What a login other than mike_app can do to Mike's own data: read or change a
 * table, or run a function that does so as the owner. It should be nothing.
 */
const DATA_SQL = `
with ${MEMBER_OF}
select
  (select pg_catalog.bool_or(rolname = 'service_role') from member_of) as service,
  (select pg_catalog.count(*) from pg_catalog.pg_class c
   where c.relnamespace = pg_catalog.to_regnamespace('public') and c.relkind in ('r', 'p', 'v', 'm', 'f') and exists (
     select from member_of r where pg_catalog.has_table_privilege(r.oid, c.oid, 'SELECT, INSERT, UPDATE, DELETE')
       or pg_catalog.has_any_column_privilege(r.oid, c.oid, 'SELECT, INSERT, UPDATE'))) as tables,
  (select pg_catalog.string_agg(distinct p.proname, ', ') from pg_catalog.pg_proc p
   where p.pronamespace = pg_catalog.to_regnamespace('public') and p.prosecdef
     and p.proname not like 'builtin\\_auth\\_%' and p.prorettype <> 'pg_catalog.trigger'::pg_catalog.regtype
     and exists (select from member_of r where pg_catalog.has_function_privilege(r.oid, p.oid, 'EXECUTE'))) as functions`;

/**
 * What the login can do to the accounts of the built-in sign-in, whether it was
 * given that itself, through a role it can become, or as everybody was.
 * Asked of the catalogs, since the login has no business in the schema itself.
 */
const SIGN_IN_SQL = `
with ${MEMBER_OF},
accounts as (
  select n.oid, n.nspowner from pg_catalog.pg_namespace n where n.nspname = 'auth'
)
select
  (select pg_catalog.string_agg(what, ', ' order by what)
   from (
     select 'the schema auth' as what from accounts n
     where exists (
       select from member_of r where n.nspowner = r.oid
         or pg_catalog.has_schema_privilege(r.oid, n.oid, 'USAGE, CREATE'))
     union all
     select 'auth.' || c.relname from pg_catalog.pg_class c join accounts n on n.oid = c.relnamespace
     where c.relkind in ('r', 'p', 'v', 'm', 'f') and exists (
       select from member_of r where c.relowner = r.oid
         or pg_catalog.has_table_privilege(r.oid, c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
         or pg_catalog.has_any_column_privilege(r.oid, c.oid, 'SELECT, INSERT, UPDATE, REFERENCES'))
   ) reached) as reaches,
  (select coalesce(pg_catalog.json_agg(distinct p.proname), '[]')::text
   from pg_catalog.pg_proc p
   where (p.pronamespace = pg_catalog.to_regnamespace('public') and p.proname like 'builtin\\_auth\\_%'
       or p.pronamespace in (select oid from accounts) and p.proname like 'builtin\\_%')
     and p.proname <> 'builtin_auth_version'
     and exists (
       select from member_of r where p.proowner = r.oid or pg_catalog.has_function_privilege(r.oid, p.oid, 'EXECUTE'))
  ) as functions`;

/**
 * The same for the login that keeps the accounts' rows: that it can, and that
 * it has no more than that. An account is not its to delete, and neither are the
 * tables: a trigger of its own there would run as whoever writes them.
 */
const ACCOUNT_ROWS_SQL = `
with ${MEMBER_OF},
wanted (name, privileges) as (values
  ('users', '{SELECT,INSERT,UPDATE}'::text[]), ('accounts', '{SELECT,INSERT,UPDATE}'),
  ('sessions', '{SELECT,INSERT,UPDATE,DELETE}'), ('verifications', '{SELECT,INSERT,UPDATE,DELETE}'),
  ('two_factors', '{SELECT,INSERT,UPDATE,DELETE}'), ('used_totp_codes', '{SELECT,INSERT,UPDATE,DELETE}'),
  ('account_deletions', '{SELECT}'), ('sso_providers', '{SELECT}')
),
held as (
  select c.relname::text as name, privilege, coalesce(privilege = any (w.privileges), false) as wanted,
    exists (select from member_of r where pg_catalog.has_table_privilege(r.oid, c.oid, privilege)) as has
  from pg_catalog.pg_class c
  left join wanted w on w.name = c.relname
  cross join pg_catalog.unnest('{SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER}'::text[]) privilege
  where c.relnamespace = pg_catalog.to_regnamespace('auth') and c.relkind in ('r', 'p', 'v', 'm', 'f')
)
select
  (select pg_catalog.string_agg(privilege || ' on auth.' || name, ', ' order by name, privilege) from held where wanted and not has) as missing,
  (select pg_catalog.string_agg(privilege || ' on auth.' || name, ', ' order by name, privilege) from held where has and not wanted) as excess,
  exists (select from member_of r where pg_catalog.has_schema_privilege(r.oid, pg_catalog.to_regnamespace('auth'), 'CREATE')) as creates`;

/** One of the backend's logins, and what it is for. */
export type LoginPurpose = {
  /** The setting its URL is in, and the login the prelude makes for it. */
  variable: string;
  login: string;
  /** Whether it reads and writes Mike's own tables. */
  data: boolean;
  /**
   * Where the backend signs people in itself: which functions of
   * scripts/builtin-auth.sql this login runs. It must be allowed every one of
   * these, and no other. Null where the accounts are GoTrue's.
   */
  signIn: readonly string[] | null;
  /** Whether it is the one login that reads and writes the accounts' tables themselves, as Better Auth does. */
  accountRows?: true;
  /**
   * Whether it is the login a request's statements run on where requests act
   * as their user (DB_ACCESS_MODE=user): it reaches Mike's rows as
   * `authenticated`, under row-level security, and in no other way.
   */
  actsAsUser?: true;
};

/** What that login must be, and must not: asked of the catalogs, which it cannot argue with. */
const USER_SQL = `
with ${MEMBER_OF}
select
  (select pg_catalog.bool_or(rolname = 'authenticated') from member_of) as authenticated,
  (select pg_catalog.bool_or(rolname = 'service_role') from member_of) as service,
  (select pg_catalog.bool_or(rolbypassrls) from member_of) as bypasses,
  exists (select from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'authz' and p.proname = 'begin_request') as installed,
  pg_catalog.has_database_privilege(current_user, pg_catalog.current_database(), 'TEMP')
    or pg_catalog.has_database_privilege('authenticated', pg_catalog.current_database(), 'TEMP') as temporary,
  (select rolconnlimit from pg_catalog.pg_roles where rolname = current_user) as connection_limit,
  pg_catalog.current_setting('row_security') as row_security`;

const UTC = new Set(["UTC", "ETC/UTC", "GMT", "ETC/GMT", "UCT", "ETC/UCT", "ZULU"]);
/** What takes back what no login of the backend needs on Mike's own objects. */
const RESTORE_GRANTS = "run backend/scripts/migrate.sh up, as the database's owner, and revoke what is still there after it";
/** What sets the accounts' privileges back to what they should be. */
const RESTORE_SIGN_IN = "run backend/scripts/plain-postgres-prelude.sql and then backend/scripts/builtin-auth.sql again, as the database's owner";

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
export async function verifyRole(connections: Connections, purpose: LoginPurpose): Promise<void> {
  const [role] = await connections.read(ROLE_SQL);
  const name = `"${role.name}"`;
  // The command for this depends on what else the role is for, so the way out
  // is the role made for it.
  const useAnother = `connect as ${purpose.login}, which backend/scripts/plain-postgres-prelude.sql creates`;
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
    if (purpose.actsAsUser) problems.push(...(await userProblems(connections, name, useAnother)));
    else if (!purpose.data) problems.push(...(await dataProblems(connections, useAnother)));
    if (purpose.signIn) problems.push(...(await signInProblems(connections, purpose, purpose.signIn, useAnother)));
    if (purpose.data && role.bypasses !== "t" && Number(role.hidden) > 0) {
      problems.push(
        `row-level security hides ${role.hidden} of ${role.tables} tables from it; run as a superuser: alter role ${name} bypassrls`,
      );
    }
  }
  if (role.standby === "t") {
    problems.push(`it reaches a standby server, which takes no writes; point ${purpose.variable} at the primary`);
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
      `The database role in ${purpose.variable} cannot run the backend:\n- ${problems.join("\n- ")}\n\nSee docs/plain-postgres.md.`,
    ),
    {
      code: "configuration_invalid",
      configurationFields: [purpose.variable],
      configurationReasons: { [purpose.variable]: "invalid" },
    },
  );
}

/**
 * The login of requests that act as their user can become `authenticated` and
 * nothing that sees more: what it reads is then what the policies give the
 * user the database found behind the request's credential.
 */
async function userProblems(connections: Connections, name: string, useAnother: string): Promise<string[]> {
  const [user] = await connections.read(USER_SQL);
  const problems: string[] = [];
  if (user.installed !== "t") {
    problems.push("the database has no authz.begin_request; run backend/scripts/migrate.sh up, as the database's owner");
  }
  if (user.authenticated !== "t") {
    problems.push(`it cannot become authenticated, the role the policies are written for; ${useAnother}, or run as the owner: grant authenticated to ${name}`);
  }
  if (user.service === "t") problems.push(`it is a member of service_role, which row-level security does not hold; ${useAnother}`);
  if (user.bypasses === "t") problems.push(`it, or a role it can become, bypasses row-level security; ${useAnother}`);
  if (user.temporary === "t") {
    problems.push("it may make temporary tables and types, which a function that acts as the owner would find before the real ones; run backend/scripts/plain-postgres-prelude.sql again with mike_user_password, as the database's owner, or: revoke temporary on database <name> from public");
  }
  if (user.row_security !== "on") problems.push(`its row_security setting is off; run: alter role ${name} reset row_security`);
  // Not a refusal: the login works. But it is the one login whose URL the API
  // holds, and without a limit whoever has that URL can take every connection
  // the server has, for every other login too.
  if (problems.length === 0 && Number(user.connection_limit) < 0) {
    log.warn("db", "The login requests act on has no connection limit. Run backend/scripts/plain-postgres-prelude.sql again with mike_user_password, as the database's owner, or: alter role <login> connection limit <n>");
  }
  return problems;
}

/** The logins that reach the accounts hold nothing of Mike's own data, so that neither they nor mike_app is both. */
async function dataProblems(connections: Connections, useAnother: string): Promise<string[]> {
  const [{ service, tables, functions }] = await connections.read(DATA_SQL);
  const problems: string[] = [];
  if (service === "t") problems.push(`it is a member of service_role, which holds Mike's own data; ${useAnother}`);
  else if (Number(tables) > 0) problems.push(`it can read or change ${tables} of Mike's own tables; ${useAnother}`);
  if (functions) problems.push(`it may run ${functions}, which act as the owner; ${useAnother}`);
  return problems;
}

/**
 * Whoever can write to the accounts' tables, or run another login's functions,
 * can sign in as anybody, or make and confirm an account and be given what is
 * shared with its address. The SQL files leave that to one login, which has none
 * of Mike's own data; a GRANT made since, to another or to a role it is a member
 * of, would not show in any other way.
 */
async function signInProblems(
  connections: Connections, { accountRows }: LoginPurpose, needed: readonly string[], useAnother: string,
): Promise<string[]> {
  const [{ reaches, functions }] = await connections.read(SIGN_IN_SQL);
  const allowed = JSON.parse(functions ?? "[]") as string[];
  const excess = allowed.filter((name) => !needed.includes(name));
  const missing = needed.filter((name) => !allowed.includes(name));
  const problems: string[] = [];
  if (accountRows) {
    const [rows] = await connections.read(ACCOUNT_ROWS_SQL);
    if (rows.missing) problems.push(`it does not have ${rows.missing}; ${useAnother}, or ${RESTORE_SIGN_IN}`);
    if (rows.excess) problems.push(`it has ${rows.excess}, which is not its job; ${RESTORE_SIGN_IN}`);
    if (rows.creates === "t") problems.push(`it can create objects in the schema auth; ${RESTORE_SIGN_IN}`);
  } else if (reaches) {
    problems.push(`it can reach people's accounts directly (${reaches}), itself or as a member of another role; revoke that, or ${RESTORE_SIGN_IN}`);
  }
  if (excess.length > 0) problems.push(`it may run ${excess.join(", ")}, which is not its job; ${RESTORE_SIGN_IN}`);
  if (missing.length > 0) problems.push(`it may not run ${missing.join(", ")}; ${useAnother}, or ${RESTORE_SIGN_IN}`);
  return problems;
}
