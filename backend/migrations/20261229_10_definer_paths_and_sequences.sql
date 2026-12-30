-- Migration date: 2026-12-29
--
-- Two loose ends that nothing reaches today, tied so that nothing can later.
--
-- 1. Eight functions that act as the schema's owner name `public` as their
--    whole search path. A session's temporary schema is searched before any
--    listed one unless the path says where it comes, so a temporary table of
--    the caller's would be found before the real one. No role that reaches
--    these can make a temporary object, and each now says so itself: pg_temp
--    last. The loop takes any other function of this kind the same way, so
--    running it again later is harmless. A path of '' is left: nothing is
--    looked up by a bare name there.
-- 2. A sequence gives its next number to whoever holds USAGE on it. The one
--    sequence in public feeds a table only an owner-rights function writes.
--    Where a platform's default privileges handed it to the Data API's roles
--    when it was made, they are taken back.
--
-- Checked from now on by rlsCatalog.supabase.test.ts: no owner-rights
-- function with a path that could meet a temporary object, no function of
-- authz executable by PUBLIC, no sequence in public usable by anon or
-- authenticated.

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

notify pgrst, 'reload schema';
