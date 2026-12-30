-- Migration date: 2026-12-30
--
-- public.own_api_key_status asked who is calling inside its query, as
-- `(select authz.uid_in(...))`. Postgres works that out only when a row or an
-- index scan needs it: over a table it knows to be empty it never does, and a
-- session limited to something else was answered with no rows instead of
-- being refused. The function asks first, as public.auth_session_state does.
--
-- Safe to re-run.

create or replace function public.own_api_key_status()
returns table (
  source text,
  provider text,
  settings jsonb,
  enabled boolean,
  has_secret boolean
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  -- Asked before anything is read: inside the query Postgres would work it
  -- out only when a row needed it, and refuse or not by what the table holds.
  v_uid uuid := authz.uid_in('/rpc/own_api_key_status');
begin
  return query
    select 'key'::text, k.provider, k.settings, k.enabled,
           k.encrypted_key is not null
    from public.user_api_keys k
    where k.user_id = v_uid
    union all
    select 'courtlistener'::text, 'courtlistener'::text, null::jsonb, c.enabled,
           c.encrypted_key is not null and c.iv is not null and c.auth_tag is not null
    from public.user_courtlistener_connections c
    where c.user_id = v_uid
      and c.org_id is null;
end;
$$;
