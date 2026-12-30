-- Migration date: 2026-12-29
--
-- Trigger functions that run as their owner are executable by nobody, once
-- more. Nothing a client can see changes.
--
-- 20261222_02_owner_rights_triggers.sql took EXECUTE on every such function
-- from every role: firing a trigger takes none, and with it a role could
-- attach the function to a table of its own and have the owner act on a row
-- it made up. The row-level-security migrations (20261216_10 to 20261218_24)
-- sort before that one but were written apart from it. They make more trigger
-- functions run as their owner, and their grant loops hand service_role
-- EXECUTE on those and on two that 20261222_02 had closed. Which of the two
-- ran last depended on whether a database was already past 20261222_02.
-- This runs after both, so every database ends the same way.
--
-- It goes by what the functions are, not by name, so one added between the
-- two is covered as well. Safe to re-run: revoke.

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
