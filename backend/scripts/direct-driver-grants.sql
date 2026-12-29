-- Take back from service_role what the direct driver's login may not have, since
-- it is a member of that role: with any of this it could have the owner run its
-- code (lib/db/postgres/role.ts refuses it at startup). Reading and writing rows
-- stays as it is.
--
-- Compose runs it on every start of a new install: after the migrations, and
-- before the login is opened (compose-db-roles.sh). A migration may grant
-- service_role everything on a table by name. docs/plain-postgres.md names the
-- databases of your own that need it as well.
--
-- Run it as the owner, with psql. Safe to run again.
\set ON_ERROR_STOP on
begin;

revoke trigger, truncate, references on all tables in schema public from service_role;
-- Setting a sequence back has every later insert collide.
revoke update on all sequences in schema public from service_role;

do $$
declare
  v_function regprocedure;
begin
  -- Not there in a database from before the ledger.
  if to_regclass('public.schema_migrations') is not null then
    execute 'revoke all on public.schema_migrations from service_role';
  end if;
  if current_setting('server_version_num')::int >= 170000 then
    execute 'revoke maintain on all tables in schema public from service_role';
  end if;
  -- Firing a trigger takes no privilege on its function; attaching one does.
  for v_function in
    select oid::regprocedure from pg_proc
    where pronamespace = 'public'::regnamespace and prosecdef and prorettype = 'trigger'::regtype
  loop
    execute format('revoke all on function %s from public, anon, authenticated, service_role', v_function);
  end loop;
end $$;

commit;
