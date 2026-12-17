-- Migration date: 2026-12-16
--
-- Closes what the per-domain migrations (20261216_03 to _19) leave to the
-- shared foundation:
--
--   1. The helpers in schema authz were created executable by PUBLIC. They
--      answer only about the caller, but nothing outside the signed-in role
--      and the secret key has a reason to call them.
--   2. Sign-in rules the backend enforces on every request are enforced by
--      the request gate too: an account whose deletion was requested, and
--      "require two-factor at sign-in" for a session that has not used its
--      second factor. Without this they bind only requests that pass
--      through the backend's own middleware.
--   3. authz.project_ids() uses the set-based project list
--      (authz.accessible_projects, 20261216_12), which returns the same ids
--      as project_list_access at a fraction of the cost.
--
-- Safe to re-run.

-- ---------------------------------------------------------------------------
-- 1. authz helpers: no PUBLIC or anon execute.
-- ---------------------------------------------------------------------------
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

-- The gate runs as the request's own role before every data API request.
grant execute on function authz.check_request() to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 2. Session state for the backend's sign-in checks, and the gate rules.
-- ---------------------------------------------------------------------------

-- The one call the gate lets a signed-in session make before it has met the
-- sign-in rules: it reports what those rules need. It copies the caller's
-- address into their profile on the way, as sync_own_profile_email does, so
-- the backend's per-request checks stay one round trip.
create or replace function public.auth_session_state()
returns table (
  account_deletion_requested_at timestamptz,
  mfa_on_login boolean
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := authz.uid();
begin
  if v_uid is null then
    raise exception 'auth_session_state needs a signed-in caller'
      using errcode = '42501';
  end if;
  perform public.sync_own_profile_email();
  return query
    select p.account_deletion_requested_at, coalesce(p.mfa_on_login, false)
    from public.user_profiles p
    where p.user_id = v_uid;
end;
$$;

revoke all on function public.auth_session_state() from public, anon;
grant execute on function public.auth_session_state() to authenticated, service_role;

create or replace function authz.check_request()
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_role text := authz.request_role();
  v_headers text;
  v_secret text;
  v_uid uuid;
  v_deletion timestamptz;
  v_mfa boolean;
begin
  if v_role = 'service_role' then
    return;
  end if;

  if v_role = 'authenticated' then
    v_headers := nullif(current_setting('request.headers', true), '');
    if v_headers is not null then
      v_secret := v_headers::json ->> 'x-mike-backend';
    end if;
    if v_secret is null or not exists (
      select 1
      from authz.gate_keys g
      where g.key_sha256 = encode(sha256(convert_to(v_secret, 'UTF8')), 'hex')
    ) then
      raise exception 'direct access to the database API is not allowed'
        using errcode = '42501';
    end if;

    -- Through the backend. The sign-in rules follow, except for the call
    -- that reports them.
    if current_setting('request.path', true) = '/rpc/auth_session_state' then
      return;
    end if;

    v_uid := authz.uid();
    select p.account_deletion_requested_at, coalesce(p.mfa_on_login, false)
      into v_deletion, v_mfa
    from public.user_profiles p
    where p.user_id = v_uid;

    if v_deletion is not null then
      raise exception 'account_deletion_pending' using errcode = '42501';
    end if;

    -- The backend's rule (requireAuth): the setting is on, the account has a
    -- verified second factor, and this session has not used it.
    if v_mfa
       and coalesce(auth.jwt() ->> 'aal', '') <> 'aal2'
       and exists (
         select 1 from auth.mfa_factors f
         where f.user_id = v_uid and f.status = 'verified'
       ) then
      raise exception 'mfa_verification_required' using errcode = '42501';
    end if;
    return;
  end if;

  raise exception 'direct access to the database API is not allowed'
    using errcode = '42501';
end;
$$;

revoke all on function authz.check_request() from public, anon;
grant execute on function authz.check_request() to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 3. Project ids from the set-based list.
-- ---------------------------------------------------------------------------
create or replace function authz.project_ids()
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select authz.accessible_project_ids();
$$;

revoke all on function authz.project_ids() from public, anon;
grant execute on function authz.project_ids() to authenticated, service_role;

notify pgrst, 'reload schema';
