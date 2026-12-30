-- Migration date: 2026-12-29
--
-- Two definitions from the row-level-security migrations, as they are now.
-- A database that applied 20261216_01 or 20261217_01 before they read this
-- way has the earlier text; one that applies them today gets this from them
-- and nothing new here. Nothing changes for the secret key or a direct
-- connection.
--
-- authz.actor_is answered null, not false, for a signed-in role with no user
-- behind it, and authz.assert_actor let a null pass. The Data API never makes
-- such a request: the request gate refuses a token without a live session
-- first. It is closed here so that no caller depends on the gate for it.
--
-- public.run_token_renewable was `language sql`, which Postgres checks against
-- auth.jwt() and auth.sessions.not_after when it is created. Those are Supabase
-- Auth's; a database whose sign-in is the backend's own has neither, and could
-- not be installed. In plpgsql it is read only when it is called.
--
-- Safe to re-run: create or replace.

create or replace function authz.actor_is(p_user_id uuid)
returns boolean
language sql
stable
set search_path = ''
as $$
  -- Never null: with no signed-in user the comparison is unknown, and a guard
  -- that reads `if not actor_is(...)` would let an unknown pass.
  select authz.is_trusted_caller()
    or coalesce(p_user_id = authz.uid(), false);
$$;

create or replace function authz.actor_is(p_user_id text)
returns boolean
language sql
stable
set search_path = ''
as $$
  select authz.is_trusted_caller()
    or coalesce(p_user_id = authz.uid()::text, false);
$$;

create or replace function public.run_token_renewable()
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  -- plpgsql, so that this is read when it is called: auth.jwt() and
  -- auth.sessions.not_after are Supabase Auth's, and a database whose sign-in
  -- is the backend's own has neither. Nothing calls this there.
  return authz.uid() is not null
    and exists (
      select 1
      from auth.sessions s
      where s.id = nullif(auth.jwt() ->> 'session_id', '')::uuid
        and s.user_id = authz.uid()
        and (s.not_after is null or s.not_after > now())
    );
end;
$$;
