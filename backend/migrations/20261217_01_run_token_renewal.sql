-- Migration date: 2026-12-17
--
-- A server-owned run (an assistant turn, a tabular generation or review
-- chat) can outlive the access token of the request that started it. In
-- user mode the backend keeps such a run's access by exchanging its token,
-- while still valid, for a short-lived one with the same claims
-- (lib/runTokens.ts). This function is the database's say in that exchange,
-- asked as the user: the session the token belongs to must still exist, so
-- signing out ends the run's access. The request gate has already refused an
-- account pending deletion and a session that owes its second factor. What
-- the run may still touch is decided on each write, as for any request; the
-- backend stops asking when the run ends.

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

revoke all on function public.run_token_renewable() from public, anon;
grant execute on function public.run_token_renewable() to authenticated, service_role;
