-- Migration date: 2026-12-29
--
-- Closes what 20261229_11 to _23 leave open, by what an object is and not by
-- its name, so that one added to those files later is covered too. Safe to
-- re-run: each statement only takes away, or says again what already holds.

-- Nothing outside the signed-in role and the secret key calls a helper in
-- schema authz. Postgres makes every new function executable by PUBLIC, and a
-- schema's default privileges cannot take that away.
do $$
declare
  f record;
begin
  for f in
    select p.oid::regprocedure as signature
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'authz'
  loop
    execute format('revoke execute on function %s from public, anon', f.signature);
  end loop;
end
$$;

-- But for the request gate: PostgREST runs it as the request's own role, and
-- an anonymous request passes it.
grant execute on function authz.check_request() to anon;

-- A trigger function that runs as its owner is executable by nobody: firing a
-- trigger takes no EXECUTE, and with it a role could attach the function to a
-- table of its own and have the owner act on a row it made up
-- (20261222_02_owner_rights_triggers.sql). The grant loops of the files
-- before this one hand service_role some of them again.
do $$
declare
  f regprocedure;
begin
  for f in
    select p.oid::regprocedure
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname in ('public', 'authz')
      and p.prosecdef
      and p.prorettype = 'trigger'::regtype
  loop
    execute format('revoke all on function %s from public, anon, authenticated, service_role', f);
  end loop;
end;
$$;

-- A function that acts as the schema's owner and names `public` as its whole
-- search path would find a caller's temporary table before the real one: a
-- session's temporary schema is searched first unless the path says where it
-- comes. pg_temp last, for each. A path of '' is left: nothing is looked up
-- by a bare name there.
do $$
declare
  v_function record;
begin
  for v_function in
    select p.oid::regprocedure as signature,
           substr(c.setting, length('search_path=') + 1) as path
    from pg_catalog.pg_proc p
    join pg_catalog.pg_namespace n on n.oid = p.pronamespace
    cross join lateral unnest(p.proconfig) as c(setting)
    where n.nspname in ('public', 'authz')
      and p.prosecdef
      and c.setting like 'search\_path=%'
      and c.setting <> 'search_path=""'
      and c.setting !~ '(^search_path=|, *)"?pg_temp"?$'
      and pg_catalog.pg_get_userbyid(p.proowner) = current_user
  loop
    execute format('alter function %s set search_path = %s, pg_temp', v_function.signature, v_function.path);
  end loop;
end
$$;

-- A sequence gives its next number to whoever holds USAGE on it. Where a
-- platform's default privileges handed one in public to the Data API's roles,
-- they are taken back.
do $$
declare
  v_sequence regclass;
begin
  for v_sequence in
    select c.oid::regclass
    from pg_catalog.pg_class c
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'S'
  loop
    execute format('revoke all on sequence %s from public, anon, authenticated', v_sequence);
  end loop;
end
$$;

-- Every table that has a policy shows rows only to a transaction
-- that has an identity (authz.has_identity). The two a limited note may read
-- its own row of say so.
do $$
declare
  v_table record;
begin
  for v_table in
    select c.oid::regclass as name, c.relname
    from pg_catalog.pg_class c
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r', 'p') and c.relrowsecurity
      -- A table without a policy shows nobody anything already.
      and exists (
        select 1 from pg_catalog.pg_policy p
        where p.polrelid = c.oid and p.polpermissive)
    order by c.relname
  loop
    execute format('drop policy if exists request_has_identity on %s', v_table.name);
    execute format(
      'create policy request_has_identity on %s as restrictive for all to authenticated
         using ((select authz.has_identity(%L))) with check ((select authz.has_identity(%L)))',
      v_table.name,
      case when v_table.relname in ('user_profiles', 'user_router_models') then '/' || v_table.relname end,
      case when v_table.relname in ('user_profiles', 'user_router_models') then '/' || v_table.relname end);
  end loop;
end;
$$;

-- Left in a database that ran this work's migrations before they were
-- released: nothing calls them.
drop function if exists public.run_token_renewable();
drop function if exists authz.skill_content_role(uuid);
drop function if exists authz.assert_trusted();
drop function if exists authz.confined_uid(text);
-- There, the profile lookups also have a form without p_with_photo, which a
-- call that leaves the argument out could not be told from.
drop function if exists public.lookup_profiles_by_ids(uuid[]);
drop function if exists public.lookup_profiles_by_emails(text[]);

notify pgrst, 'reload schema';
