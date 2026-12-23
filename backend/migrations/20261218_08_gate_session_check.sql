-- Migration date: 2026-12-18
--
-- The request gate refuses a token whose session has ended.
--
-- An access token stays valid until it expires, whether or not its session
-- still exists. With the session checked on every Data API request, a
-- signed-in user's token can be given a lifetime long enough for the longest
-- run (the Supabase Auth JWT expiry), and signing out still ends its access
-- at once. That is what lets a long chat or tabular run keep its access
-- without the backend minting tokens, which needed the project's JWT secret.
--
-- The secret key (service_role) is unaffected: the gate returns for it
-- before any check. The call that reports the sign-in rules
-- (/rpc/auth_session_state) is unaffected too, as before.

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

    -- The token's session must still exist, so signing out, "sign out
    -- everywhere", deleting the account or ending the session in the
    -- dashboard refuses every token it issued on its next request, however
    -- long the token itself has left.
    if not exists (
      select 1
      from auth.sessions s
      where s.id = nullif(auth.jwt() ->> 'session_id', '')::uuid
        and s.user_id = v_uid
        and (s.not_after is null or s.not_after > now())
    ) then
      raise exception 'session_not_found' using errcode = '42501';
    end if;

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
