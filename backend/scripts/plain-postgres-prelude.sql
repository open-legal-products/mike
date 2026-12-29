-- Prepare a plain Postgres database for Mike: the roles, the `auth` schema and
-- the default privileges that Supabase's Postgres image ships with and that
-- schema.sql, the migrations and GoTrue take for granted. PROTOTYPE, see
-- docs/plain-postgres.md.
--
-- Order on a new database: this file, then GoTrue (whose own migrations create
-- auth.users), then schema.sql, then migrate.sh up. Safe to run again at any
-- time; it is one transaction, so an interrupted run leaves nothing behind.
--
-- Run it with psql, connected to Mike's database as the role that will also
-- run schema.sql and migrate.sh (the "bootstrap" role, DATABASE_URL). The
-- default privileges below apply only to objects that same role creates. That
-- role is a superuser, or owns the database and has CREATEROLE and BYPASSRLS
-- (Postgres only lets a role give out BYPASSRLS if it has it).
--
-- psql variables (required unless noted):
--   gotrue_password         password for supabase_auth_admin, GoTrue's login.
--   mike_app_password       password for mike_app, the backend's runtime login
--   authenticator_password  optional: also create PostgREST's login. Leave it
--                           out when nothing uses PostgREST.
-- A `-v name=value` argument is visible in the process list; feed the values
-- on stdin instead, as scripts/pg-direct-stack.sh does:
--   { printf "\\set mike_app_password '%s'\n" "$PW"; cat this.sql; } | psql ...
--
-- Roles belong to the whole cluster, not to one database: running this for a
-- second database in the same cluster resets these passwords for both.
\set ON_ERROR_STOP on

\if :{?gotrue_password}
\else
do $$ begin raise exception 'plain-postgres-prelude: psql variable gotrue_password is not set'; end $$;
\endif
\if :{?mike_app_password}
\else
do $$ begin raise exception 'plain-postgres-prelude: psql variable mike_app_password is not set'; end $$;
\endif

begin;
set local client_min_messages = warning;

do $$
begin
  if exists (select from pg_roles where rolname = 'supabase_admin') then
    raise exception 'this is a Supabase database: it already has these roles, and this file would change them';
  end if;
  if current_user = 'mike_app' then
    raise exception 'connect as the role that owns the schema, not as mike_app';
  end if;
end $$;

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
from unnest(array['postgres', 'anon', 'authenticated', 'service_role', 'supabase_auth_admin', 'mike_app']) as name
where not exists (select from pg_roles where rolname = name)
\gexec

-- schema.sql enables row-level security with no policies, so a role that is
-- not the owner sees no rows without BYPASSRLS. The attribute is not
-- inherited through membership: service_role needs it for PostgREST, which
-- switches to that role, and mike_app needs its own, because it does not.
alter role service_role with bypassrls;

-- GoTrue. It owns the auth schema and nothing else. Its migrator creates its
-- own schema_migrations table without naming a schema, so the search path has
-- to send that to auth; public has a table of the same name.
alter role supabase_auth_admin with login password :'gotrue_password';
alter role supabase_auth_admin set search_path = auth;

-- mike_app: what the backend connects as. It owns nothing. Membership in
-- service_role gives it each grant that schema.sql and later migrations make
-- to that role by name, so its privileges cannot drift from the ones the
-- Supabase path runs with. The settings are the ones PostgREST gave the
-- backend, or that a Supabase server has: functions without their own search
-- path resolve names in public, and timestamps come back in UTC whatever the
-- server's time zone is.
alter role mike_app with login inherit bypassrls password :'mike_app_password';
alter role mike_app set search_path = public;
alter role mike_app set timezone = 'UTC';
grant service_role to mike_app;

do $$
begin
  if exists (select from pg_roles where rolname = 'mike_app'
             and (rolsuper or rolcreaterole or rolcreatedb or rolreplication)) then
    raise exception 'mike_app already existed with administrator attributes; remove them first';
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
-- other bootstrap role gets it by being a member of the owner.
select 'grant supabase_auth_admin to current_user'
where not (select rolsuper from pg_roles where rolname = current_user)
\gexec
create schema if not exists auth authorization supabase_auth_admin;

-- schema.sql creates these too. Doing it here fails before anything else has
-- been written when the server does not offer them.
create extension if not exists pgcrypto with schema public;
create extension if not exists pg_trgm with schema public;

grant usage on schema public to anon, authenticated, service_role;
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
