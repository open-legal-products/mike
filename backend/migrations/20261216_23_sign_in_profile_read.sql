-- Migration date: 2026-12-16
--
-- A session that still owes its second factor (multi-factor on sign-in is
-- on, the account has a verified factor, the session is not aal2) is refused
-- by the request gate. The app, though, reads the signed-in user's profile
-- before it can show the code prompt, and the backend allows that one read
-- (requireAuth, isLoginMfaBootstrapRoute). In DB_ACCESS_MODE=user the gate
-- refused it, so the profile failed to load and the prompt never appeared.
--
-- The gate now lets such a session make the profile read's own requests and
-- nothing else: its own profile row and router model list (row-level
-- security keeps both to the caller), the due-credit reset, and which
-- providers it has a key for. That last one is a new function that returns
-- no key material; the functions that return ciphertext stay refused until
-- the code is entered. An account pending deletion is refused as before.

-- Which providers the caller has stored a key for, and whether each is
-- switched on: what the key status needs, without the keys. source is 'key'
-- for a provider key and 'courtlistener' for the caller's personal
-- CourtListener connection (has_secret: a token is stored).
create or replace function public.own_api_key_status()
returns table (
  source text,
  provider text,
  settings jsonb,
  enabled boolean,
  has_secret boolean
)
language sql
stable
security definer
set search_path = ''
as $$
  select 'key'::text, k.provider, k.settings, k.enabled,
         k.encrypted_key is not null
  from public.user_api_keys k
  where k.user_id = (select authz.uid())
  union all
  select 'courtlistener'::text, 'courtlistener'::text, null::jsonb, c.enabled,
         c.encrypted_key is not null and c.iv is not null and c.auth_tag is not null
  from public.user_courtlistener_connections c
  where c.user_id = (select authz.uid())
    and c.org_id is null;
$$;

revoke all on function public.own_api_key_status() from public, anon;
grant execute on function public.own_api_key_status() to authenticated, service_role;

-- The requests a session that owes its second factor may still make: the
-- ones the profile read is made of. Reads only, apart from the credit reset,
-- which changes nothing but the caller's own due counter.
create or replace function authz.is_sign_in_profile_read(p_method text, p_path text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select coalesce(
    (p_method in ('GET', 'HEAD') and p_path in ('/user_profiles', '/user_router_models'))
    or (p_method = 'POST' and p_path in (
      '/rpc/own_api_key_status', '/rpc/reset_own_message_credits')),
    false);
$$;

revoke all on function authz.is_sign_in_profile_read(text, text) from public, anon;
grant execute on function authz.is_sign_in_profile_read(text, text) to authenticated, service_role;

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
       and not authz.is_sign_in_profile_read(
         current_setting('request.method', true),
         current_setting('request.path', true))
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

notify pgrst, 'reload schema';
