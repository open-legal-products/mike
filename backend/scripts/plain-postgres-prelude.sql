-- Prepare a plain Postgres database for Mike: the roles, the `auth` schema and
-- the default privileges that Supabase's Postgres image ships with and that
-- schema.sql, the migrations and GoTrue take for granted. Compose runs it on
-- every start of a new install (compose-db-roles.sh). See docs/plain-postgres.md.
--
-- Order on a new database: this file, then GoTrue (whose own migrations create
-- auth.users), then schema.sql, then migrate.sh up. With the built-in sign-in
-- (AUTH_DRIVER=builtin) there is no GoTrue: pass `-v auth_driver=builtin` and
-- run builtin-auth.sql in its place. Safe to run again at any time; it is one
-- transaction, so an interrupted run leaves nothing behind.
--
-- Run it with psql, connected to Mike's database as the role that will also
-- run schema.sql and migrate.sh (the "bootstrap" role, DATABASE_URL). The
-- default privileges below apply only to objects that same role creates. That
-- role is a superuser, or owns the database and has CREATEROLE and BYPASSRLS
-- (Postgres only lets a role give out BYPASSRLS if it has it).
--
-- psql variables (required unless noted):
--   auth_driver             optional: `supabase` (GoTrue, the default) or
--                           `builtin`. A database keeps the one it began with.
--   gotrue_password         password for supabase_auth_admin, GoTrue's login.
--                           Not used with auth_driver=builtin.
--   mike_app_password       password for mike_app, the backend's runtime login
--   mike_auth_password      with auth_driver=builtin only: passwords for the two
--   mike_accounts_password  logins that reach the accounts, which mike_app does
--                           not (builtin-auth.sql says what each may do)
--   authenticator_password  optional: also create PostgREST's login. Leave it
--                           out when nothing uses PostgREST.
--   mike_user_password      optional: also create mike_user, the login a
--                           request's statements run on where requests act as
--                           their user (DB_ACCESS_MODE=user). Leave it out
--                           otherwise.
--   mike_user_connection_limit  optional, with mike_user_password: how many
--                           connections that login may hold at once, 60 when
--                           left out. Every process that holds its URL (the
--                           API, the sign-in process, the storage broker)
--                           opens up to MIKE_DATABASE_POOL_MAX of them, ten
--                           unless set.
--   mike_app_opens_later    optional: leave mike_app open or closed as it is, and
--                           a new one closed. compose-db-roles.sh opens it, after
--                           the migrations.
-- A `-v name=value` argument is visible in the process list; feed the values
-- on stdin instead, as scripts/pg-direct-stack.sh does:
--   { printf "\\set mike_app_password '%s'\n" "$PW"; cat this.sql; } | psql ...
--
-- Roles belong to the whole cluster, not to one database: running this for a
-- second database in the same cluster resets these passwords for both.
\set ON_ERROR_STOP on

\if :{?auth_driver}
\else
\set auth_driver supabase
\endif
select :'auth_driver' = 'builtin' as builtin_auth, :'auth_driver' in ('supabase', 'builtin') as known_driver
\gset
\if :known_driver
\else
do $$ begin raise exception 'plain-postgres-prelude: psql variable auth_driver must be supabase or builtin'; end $$;
\endif
\if :builtin_auth
\elif :{?gotrue_password}
\else
do $$ begin raise exception 'plain-postgres-prelude: psql variable gotrue_password is not set'; end $$;
\endif
\if :{?mike_app_password}
\else
do $$ begin raise exception 'plain-postgres-prelude: psql variable mike_app_password is not set'; end $$;
\endif
\if :builtin_auth
\if :{?mike_auth_password}
\else
do $$ begin raise exception 'plain-postgres-prelude: psql variable mike_auth_password is not set'; end $$;
\endif
\if :{?mike_accounts_password}
\else
do $$ begin raise exception 'plain-postgres-prelude: psql variable mike_accounts_password is not set'; end $$;
\endif
\endif

begin;
set local client_min_messages = warning;

do $$
begin
  if exists (select from pg_roles where rolname = 'supabase_admin') then
    raise exception 'this is a Supabase database: it already has these roles, and this file would change them';
  end if;
  if current_user in ('mike_app', 'mike_auth', 'mike_accounts', 'mike_user') then
    raise exception 'connect as the role that owns the schema, not as %', current_user;
  end if;
end $$;

-- The accounts in auth.users belong to whichever driver made the table, and
-- neither can take over the other's.
\if :builtin_auth
do $$
begin
  if to_regclass('auth.builtin_auth') is null
     and exists (select from pg_class where relnamespace = to_regnamespace('auth')) then
    raise exception 'the auth schema of this database was set up by GoTrue: auth_driver=builtin needs a database of its own';
  end if;
end $$;
\else
do $$
begin
  if to_regclass('auth.builtin_auth') is not null then
    raise exception 'the accounts in this database belong to the built-in sign-in: pass -v auth_driver=builtin, or use another database for GoTrue';
  end if;
end $$;
\endif

-- ---------------------------------------------------------------------------
-- Roles
-- ---------------------------------------------------------------------------
-- anon, authenticated, service_role: never log in here. schema.sql and the
-- migrations name them in GRANT and REVOKE. service_role is the group that
-- carries every privilege the backend has.
--
-- postgres: one of GoTrue's migrations grants SELECT on the auth tables to a
-- role with exactly this name, so it has to exist even where the
-- administrator is called something else.
select format('create role %I nologin', name)
from unnest(array['anon', 'authenticated', 'service_role', 'mike_app']) as name
where not exists (select from pg_roles where rolname = name)
\gexec
\if :builtin_auth
select format('create role %I nologin', name)
from unnest(array['mike_auth', 'mike_accounts']) as name
where not exists (select from pg_roles where rolname = name)
\gexec
\else
select format('create role %I nologin', name)
from unnest(array['postgres', 'supabase_auth_admin']) as name
where not exists (select from pg_roles where rolname = name)
\gexec
\endif

-- schema.sql enables row-level security with no policies, so a role that is
-- not the owner sees no rows without BYPASSRLS. The attribute is not
-- inherited through membership: service_role needs it for PostgREST, which
-- switches to that role, and mike_app needs its own, because it does not.
alter role service_role with bypassrls;

-- GoTrue. It owns the auth schema and nothing else. Its migrator creates its
-- own schema_migrations table without naming a schema, so the search path has
-- to send that to auth; public has a table of the same name.
\if :builtin_auth
\else
alter role supabase_auth_admin with login password :'gotrue_password';
alter role supabase_auth_admin set search_path = auth;
\endif

-- mike_app: what the backend connects as. It owns nothing. Membership in
-- service_role gives it each grant that schema.sql and later migrations make
-- to that role by name, so its privileges cannot drift from the ones the
-- Supabase path runs with. The settings are the ones PostgREST gave the
-- backend, or that a Supabase server has: functions without their own search
-- path resolve names in public, and timestamps come back in UTC whatever the
-- server's time zone is.
alter role mike_app with inherit bypassrls password :'mike_app_password';
alter role mike_app set search_path = public;
alter role mike_app set timezone = 'UTC';
\if :{?mike_app_opens_later}
\else
alter role mike_app login;
grant service_role to mike_app;
\endif

-- mike_auth and mike_accounts: what the backend reaches people's accounts as,
-- where it keeps them itself. Apart from each other and from mike_app because
-- not every process of the backend needs both, or either. They are members of
-- nothing and hold no table; builtin-auth.sql grants each its functions.
\if :builtin_auth
alter role mike_auth with login password :'mike_auth_password';
alter role mike_auth set search_path = public;
alter role mike_auth set timezone = 'UTC';
alter role mike_accounts with login password :'mike_accounts_password';
alter role mike_accounts set search_path = public;
alter role mike_accounts set timezone = 'UTC';
\endif

-- mike_user: what a request's statements run on where requests act as their
-- user. It holds nothing and inherits nothing. For each statement it becomes
-- `authenticated`, the role the row-level security policies are written for,
-- and hands the database the caller's own session, which the database looks up
-- (authz.begin_request). Without one it reads no row, so the URL of this login
-- is worth nothing to whoever copies it.
\if :{?mike_user_password}
select 'create role mike_user nologin'
where not exists (select from pg_roles where rolname = 'mike_user')
\gexec
alter role mike_user with login noinherit nobypassrls password :'mike_user_password';
alter role mike_user set search_path = public;
alter role mike_user set timezone = 'UTC';
alter role mike_user reset row_security;
grant authenticated to mike_user;
-- Its URL is the one the API holds. Without a limit, whoever has that URL
-- could hold every connection the server allows, and nobody else would get
-- one. With it, what such a holder can exhaust is this login's own share.
\if :{?mike_user_connection_limit}
\else
\set mike_user_connection_limit 60
\endif
select format('alter role mike_user connection limit %s', (:'mike_user_connection_limit')::integer)
\gexec
-- Nor may it make anything, not even for the length of a connection: a
-- temporary table or type is looked for before the ones a function that acts
-- as the owner names without their schema. Every role has that right on a
-- database until it is taken from all of them, so it is, and given back by
-- name to every role there is but this login and the two a request of
-- anybody's runs as: nothing changes for the others. A role made later starts
-- without it.
select format('revoke temporary on database %I from public', current_database())
\gexec
select format('grant temporary on database %I to %I', current_database(), rolname)
from pg_roles
where rolname not in ('mike_user', 'authenticated', 'anon', 'authenticator')
  and rolname !~ '^pg_'
\gexec
\endif

do $$
declare
  v_name text;
begin
  select rolname into v_name from pg_roles
  where rolname in ('mike_app', 'mike_auth', 'mike_accounts', 'mike_user')
    and (rolsuper or rolcreaterole or rolcreatedb or rolreplication);
  if found then
    raise exception '% already existed with administrator attributes; remove them first', v_name;
  end if;
end $$;

-- PostgREST's login: no privileges of its own, it switches to the role a
-- request's token names.
\if :{?authenticator_password}
select 'create role authenticator nologin'
where not exists (select from pg_roles where rolname = 'authenticator')
\gexec
alter role authenticator with login noinherit password :'authenticator_password';
alter role authenticator set timezone = 'UTC';
grant anon, authenticated, service_role to authenticator;
\endif

-- ---------------------------------------------------------------------------
-- Schemas and extensions
-- ---------------------------------------------------------------------------
-- schema.sql puts foreign keys and triggers on auth.users, and its
-- security-definer functions read it. A superuser may do that anyway; any
-- other bootstrap role gets it by being a member of the owner, or by being the
-- owner itself, as it is of the built-in driver's tables.
\if :builtin_auth
create schema if not exists auth authorization current_user;
\else
select 'grant supabase_auth_admin to current_user'
where not (select rolsuper from pg_roles where rolname = current_user)
\gexec
create schema if not exists auth authorization supabase_auth_admin;
\endif

-- schema.sql creates these too. Doing it here fails before anything else has
-- been written when the server does not offer them.
create extension if not exists pgcrypto with schema public;
create extension if not exists pg_trgm with schema public;

grant usage on schema public to anon, authenticated, service_role;
\if :builtin_auth
grant usage on schema public to mike_auth, mike_accounts;
\endif
revoke create on schema public from public;

-- ---------------------------------------------------------------------------
-- Default privileges
-- ---------------------------------------------------------------------------
-- Not needed for today's schema: schema.sql and the migrations so far grant
-- service_role what the backend uses. Supabase also grants it everything on
-- each new object in public, and the migrations are tested there, so a later
-- one that forgets its grant would pass CI and fail only here. These are the
-- same defaults, narrowed to what schema.sql grants on tables and sequences.
-- An explicit REVOKE still wins, which keeps public.schema_migrations out of
-- the backend's reach; re-granting "all tables" after each migration run, as
-- Compose's db-init does, would undo that.
alter default privileges in schema public
  grant select, insert, update, delete on tables to service_role;
alter default privileges in schema public
  grant usage, select on sequences to service_role;
alter default privileges in schema public
  grant execute on functions to service_role;

commit;
