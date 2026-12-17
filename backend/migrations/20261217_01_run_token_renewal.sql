-- Migration date: 2026-12-17
--
-- A server-owned run (an assistant turn, a tabular generation) can outlive
-- the access token of the request that started it. In user mode the backend
-- keeps such a run's access by exchanging its token, while still valid, for
-- a short-lived one with the same claims (lib/runTokens.ts). This function
-- is the database's say in that exchange, asked as the user: the session
-- must still exist (signing out ends the run's access) and the user must
-- have a run open. The request gate has already refused an account pending
-- deletion and a session that owes its second factor.

create or replace function public.run_token_renewable()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select authz.uid() is not null
    and exists (
      select 1
      from auth.sessions s
      where s.id = nullif(auth.jwt() ->> 'session_id', '')::uuid
        and s.user_id = authz.uid()
        and (s.not_after is null or s.not_after > now())
    )
    and (
      exists (
        select 1
        from public.assistant_turn_runs r
        where r.user_id = authz.uid()
          and r.closed_at is null
          and r.expires_at > now()
      )
      or exists (
        select 1
        from public.tabular_reviews t
        where t.active_generation_id is not null
          and t.generation_lease_expires_at > now()
          and authz.role_at_least(authz.review_role(t.id), 'editor')
      )
    );
$$;

revoke all on function public.run_token_renewable() from public, anon;
grant execute on function public.run_token_renewable() to authenticated, service_role;
