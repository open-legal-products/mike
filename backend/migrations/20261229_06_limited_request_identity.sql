-- Migration date: 2026-12-29
--
-- A session that owes a sign-in rule gets an identity good for one thing.
--
-- authz.begin_request (20261229_04) is told what a statement is about to do
-- by its caller: PostgREST's words for it, a method and a path. The sign-in
-- rules spare a few of those: a session that still owes its second factor
-- may read its own profile, and the call that reports the rules is not held
-- to them. Through PostgREST the words are PostgREST's own. On a direct
-- connection they are the backend's, so whoever holds the backend's login
-- and a session that owes a rule could name a spared path and then run
-- anything as that account: the note begin_request left was a full one.
--
-- Now such a session's note says what it is for (`scope`) and what the
-- session owes (`owes`). authz.uid() refuses it. Only what the spared path
-- names accepts it: the two tables' own-row read policies, and the spared
-- functions, for as long as they run. So naming a spared path buys exactly
-- what PostgREST would have answered for it, and nothing else.
--
-- Also here: a Supabase Auth token's signature is compared in constant time.
--
-- Nothing changes through PostgREST or for a privileged login.

-- ---------------------------------------------------------------------------
-- 1. Who is asking, when the note may be a limited one
-- ---------------------------------------------------------------------------
-- The caller of a confined login, from its note. p_path is what the asker
-- is: null for anything at all, which a limited note is refused for under
-- the name of the rule its session owes.
create or replace function authz.confined_uid(p_path text)
returns uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_identity jsonb := authz.verified_identity();
begin
  if v_identity is null then
    return authz.no_identity();
  end if;
  if v_identity ? 'scope' and (p_path is null or v_identity ->> 'scope' is distinct from p_path) then
    raise exception '%', coalesce(v_identity ->> 'owes', 'mfa_verification_required')
      using errcode = '42501';
  end if;
  return (v_identity ->> 'sub')::uuid;
end;
$$;

revoke all on function authz.confined_uid(text) from public, anon;
grant execute on function authz.confined_uid(text) to authenticated, service_role;

create or replace function authz.uid()
returns uuid
language sql
stable
set search_path = ''
as $$
  select case
    when not authz.login_is_confined() then
      coalesce(
        nullif(current_setting('request.jwt.claim.sub', true), ''),
        nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub'
      )::uuid
    else authz.confined_uid(null)
  end;
$$;

-- The same, for the one table a limited note may be for.
create or replace function authz.uid_in(p_path text)
returns uuid
language sql
stable
set search_path = ''
as $$
  select case
    when not authz.login_is_confined() then authz.uid()
    else authz.confined_uid(p_path)
  end;
$$;

revoke all on function authz.uid_in(text) from public, anon;
grant execute on function authz.uid_in(text) to authenticated, service_role;

-- A spared function runs as the account for as long as it runs: it calls
-- this first, and leave_spared before it returns. Both are the owner's to
-- call, so only a function that acts as the owner can. If the function
-- fails, its transaction, or the savepoint it ran in, takes the note back to
-- what it was.
create or replace function authz.enter_spared(p_path text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_identity jsonb;
  v_payload text;
begin
  if not authz.login_is_confined() then
    return;
  end if;
  v_identity := authz.verified_identity();
  if v_identity is null or not v_identity ? 'scope' then
    return;
  end if;
  if v_identity ->> 'scope' is distinct from p_path then
    raise exception '%', coalesce(v_identity ->> 'owes', 'mfa_verification_required')
      using errcode = '42501';
  end if;
  v_payload := ((v_identity - 'scope' - 'owes')
    || jsonb_build_object('spared', jsonb_build_object('scope', v_identity -> 'scope', 'owes', v_identity -> 'owes')))::text;
  perform set_config('authz.identity', authz.sign_identity(v_payload) || '.' || v_payload, true);
end;
$$;

create or replace function authz.leave_spared()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_identity jsonb;
  v_payload text;
begin
  if not authz.login_is_confined() then
    return;
  end if;
  v_identity := authz.verified_identity();
  if v_identity is null or not v_identity ? 'spared' then
    return;
  end if;
  v_payload := ((v_identity - 'spared') || (v_identity -> 'spared'))::text;
  perform set_config('authz.identity', authz.sign_identity(v_payload) || '.' || v_payload, true);
end;
$$;

revoke all on function authz.enter_spared(text), authz.leave_spared() from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 2. The sign-in rules, said once
-- ---------------------------------------------------------------------------
-- The rule the caller's session owes, or null. The session itself must still
-- exist.
create or replace function authz.owed_sign_in_rule()
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := authz.uid();
  v_deletion timestamptz;
  v_mfa boolean;
begin
  -- The token's session must still exist, so signing out, "sign out
  -- everywhere", deleting the account or ending the session in the
  -- dashboard refuses every token it issued on its next request, however
  -- long the token itself has left.
  if not authz.session_alive() then
    raise exception 'session_not_found' using errcode = '42501';
  end if;

  select p.account_deletion_requested_at, coalesce(p.mfa_on_login, false)
    into v_deletion, v_mfa
  from public.user_profiles p
  where p.user_id = v_uid;

  if v_deletion is not null then
    return 'account_deletion_pending';
  end if;
  -- The backend's rule (requireAuth): the setting is on, the account has a
  -- verified second factor, and this session has not used it.
  if v_mfa
     and coalesce(authz.claim('aal'), '') <> 'aal2'
     and authz.has_verified_factor(v_uid) then
    return 'mfa_verification_required';
  end if;
  return null;
end;
$$;

revoke all on function authz.owed_sign_in_rule() from public, anon, authenticated, service_role;

-- What a session that owes p_owes may still ask. The calls that report the
-- rules, say whose session this is, or end it, whatever it owes; its own
-- profile, while it owes only its second factor.
create or replace function authz.sign_in_rule_spares(p_owes text, p_method text, p_path text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select coalesce(
    (p_method = 'POST' and p_path in (
      '/rpc/auth_session_state', '/rpc/auth_session_identity', '/rpc/auth_end_own_sessions'))
    or (p_owes = 'mfa_verification_required' and authz.is_sign_in_profile_read(p_method, p_path)),
    false);
$$;

revoke all on function authz.sign_in_rule_spares(text, text, text) from public, anon, authenticated, service_role;

-- For the request gate (authz.check_request), where the words are
-- PostgREST's own: as before.
create or replace function authz.enforce_sign_in_rules(p_method text, p_path text)
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_owes text;
begin
  if p_path in ('/rpc/auth_session_state', '/rpc/auth_session_identity', '/rpc/auth_end_own_sessions') then
    return;
  end if;
  v_owes := authz.owed_sign_in_rule();
  if v_owes is not null and not authz.sign_in_rule_spares(v_owes, p_method, p_path) then
    raise exception '%', v_owes using errcode = '42501';
  end if;
end;
$$;

revoke all on function authz.enforce_sign_in_rules(text, text) from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 3. begin_request leaves a limited note for a spared path
-- ---------------------------------------------------------------------------
-- As 20261229_05 has it, but for its last step.
create or replace function authz.begin_request(
  p_scheme text,
  p_credential text,
  p_method text,
  p_path text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid;
  v_aal text;
  v_session text;
  v_claims jsonb;
  v_payload text;
  v_sealed text;
  v_owes text;
begin
  if authz.request_role() <> 'authenticated' then
    raise exception 'begin_request is for a signed-in user''s request'
      using errcode = '42501';
  end if;
  perform set_config('authz.identity', '', true);

  if p_scheme = 'session' then
    -- Only where the accounts are the backend's own: Supabase Auth keeps
    -- other things in a table of the same name.
    if to_regclass('auth.builtin_auth') is not null then
      v_sealed := authz.sealed_session(coalesce(p_credential, ''));
      if v_sealed is null then
        raise exception 'session_secret_not_registered' using errcode = '55000';
      end if;
      select s.user_id, s.aal, s.id::text
        into v_user, v_aal, v_session
      from auth.sessions s
      where s.token = v_sealed
        and s.expires_at > now();
    end if;
  elsif p_scheme = 'jwt' then
    v_claims := authz.verified_jwt(p_credential);
    if v_claims is not null
       and v_claims ->> 'role' = 'authenticated'
       and to_regclass('auth.builtin_auth') is null then
      select s.user_id, coalesce(v_claims ->> 'aal', 'aal1'), s.id::text
        into v_user, v_aal, v_session
      from auth.sessions s
      where s.id = nullif(v_claims ->> 'session_id', '')::uuid
        and s.user_id = nullif(v_claims ->> 'sub', '')::uuid
        and (s.not_after is null or s.not_after > now());
    end if;
  else
    raise exception 'unknown credential scheme' using errcode = '22023';
  end if;

  if v_user is null then
    raise exception 'session_not_found' using errcode = '42501';
  end if;

  v_payload := jsonb_build_object(
    'sub', v_user,
    'aal', v_aal,
    'session_id', v_session,
    'pid', pg_backend_pid(),
    'at', to_char(transaction_timestamp() at time zone 'UTC', 'YYYYMMDDHH24MISSUS')
  )::text;
  perform set_config('authz.identity', authz.sign_identity(v_payload) || '.' || v_payload, true);

  -- A session that owes a sign-in rule is refused, or, for the few things
  -- such a session may still ask, noted as good for that one thing only.
  -- What is asked is the caller's word, so it must not be worth more.
  v_owes := authz.owed_sign_in_rule();
  if v_owes is null then
    return;
  end if;
  if not authz.sign_in_rule_spares(v_owes, p_method, p_path) then
    perform set_config('authz.identity', '', true);
    raise exception '%', v_owes using errcode = '42501';
  end if;
  v_payload := (v_payload::jsonb || jsonb_build_object('scope', p_path, 'owes', v_owes))::text;
  perform set_config('authz.identity', authz.sign_identity(v_payload) || '.' || v_payload, true);
end;
$$;

revoke all on function authz.begin_request(text, text, text, text) from public, anon;
grant execute on function authz.begin_request(text, text, text, text) to authenticated;

-- ---------------------------------------------------------------------------
-- 4. What a limited note is good for
-- ---------------------------------------------------------------------------
-- The two own-row reads.
drop policy if exists user_profiles_select_own on public.user_profiles;
create policy user_profiles_select_own on public.user_profiles
  for select to authenticated
  using (user_id = (select authz.uid_in('/user_profiles')));

drop policy if exists user_router_models_select_own on public.user_router_models;
create policy user_router_models_select_own on public.user_router_models
  for select to authenticated
  using (user_id = (select authz.uid_in('/user_router_models')));

-- The spared functions: each as it was, between enter_spared and
-- leave_spared.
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
  v_uid uuid;
begin
  perform authz.enter_spared('/rpc/auth_session_state');
  v_uid := authz.uid();
  if v_uid is null then
    raise exception 'auth_session_state needs a signed-in caller'
      using errcode = '42501';
  end if;
  perform public.sync_own_profile_email();
  return query
    select p.account_deletion_requested_at, coalesce(p.mfa_on_login, false)
    from public.user_profiles p
    where p.user_id = v_uid;
  perform authz.leave_spared();
end;
$$;

revoke all on function public.auth_session_state() from public, anon;
grant execute on function public.auth_session_state() to authenticated, service_role;

-- plpgsql now, for the two calls around it; what it returns is unchanged.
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
begin
  perform authz.enter_spared('/rpc/own_api_key_status');
  return query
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
  perform authz.leave_spared();
end;
$$;

revoke all on function public.own_api_key_status() from public, anon;
grant execute on function public.own_api_key_status() to authenticated, service_role;

create or replace function public.reset_own_message_credits(p_user_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform authz.enter_spared('/rpc/reset_own_message_credits');
  perform authz.assert_actor(p_user_id);
  update public.user_profiles
     set message_credits_used = 0,
         credits_reset_date = now() + interval '30 days',
         updated_at = now()
   where user_id = p_user_id
     and credits_reset_date < now();
  perform authz.leave_spared();
end;
$$;

revoke all on function public.reset_own_message_credits(uuid) from public, anon;
grant execute on function public.reset_own_message_credits(uuid) to authenticated, service_role;

create or replace function public.auth_session_identity(p_max_seconds integer default null)
returns table (
  user_id uuid,
  email text,
  email_confirmed boolean,
  aal text,
  second_factor boolean,
  session_created_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid;
  v_session uuid;
  v_created timestamptz;
begin
  perform authz.enter_spared('/rpc/auth_session_identity');
  v_uid := authz.uid();
  v_session := nullif(authz.claim('session_id'), '')::uuid;
  if v_uid is null or v_session is null then
    raise exception 'auth_session_identity needs a signed-in caller'
      using errcode = '42501';
  end if;
  if to_regclass('auth.builtin_auth') is null then
    raise exception 'auth_session_identity is for the built-in sign-in'
      using errcode = '0A000';
  end if;

  select s.created_at into v_created
  from auth.sessions s
  where s.id = v_session and s.user_id = v_uid and s.expires_at > now();
  if v_created is null then
    raise exception 'session_not_found' using errcode = '42501';
  end if;
  if p_max_seconds is not null and v_created < now() - make_interval(secs => p_max_seconds) then
    delete from auth.sessions s where s.id = v_session;
    return;
  end if;

  update auth.sessions s
  set expires_at = now() + interval '30 days', updated_at = now()
  where s.id = v_session
    and s.expires_at < now() + interval '29 days';

  return query
    select u.id,
           u.email::text,
           u.email_verified,
           s.aal,
           (select f.verified from auth.two_factors f where f.user_id = u.id limit 1),
           s.created_at
    from auth.sessions s
    join auth.users u on u.id = s.user_id
    where s.id = v_session;
  perform authz.leave_spared();
end;
$$;

revoke all on function public.auth_session_identity(integer) from public, anon;
grant execute on function public.auth_session_identity(integer) to authenticated;

create or replace function public.auth_end_own_sessions()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid;
  v_ended integer;
begin
  perform authz.enter_spared('/rpc/auth_end_own_sessions');
  v_uid := authz.uid();
  if v_uid is null then
    raise exception 'auth_end_own_sessions needs a signed-in caller'
      using errcode = '42501';
  end if;
  if to_regclass('auth.builtin_auth') is null then
    raise exception 'auth_end_own_sessions is for the built-in sign-in'
      using errcode = '0A000';
  end if;
  if coalesce(authz.claim('aal'), '') <> 'aal2' and authz.has_verified_factor(v_uid) then
    raise exception 'insufficient_aal' using errcode = '42501';
  end if;
  delete from auth.sessions s where s.user_id = v_uid;
  get diagnostics v_ended = row_count;
  perform authz.leave_spared();
  return v_ended;
end;
$$;

revoke all on function public.auth_end_own_sessions() from public, anon;
grant execute on function public.auth_end_own_sessions() to authenticated;

-- ---------------------------------------------------------------------------
-- 5. A token's signature, compared in constant time
-- ---------------------------------------------------------------------------
-- As 20261229_04 has it, but both sides are hashed before they are compared,
-- as the note's signature is, so how long the comparison takes says nothing
-- about how much of a guess was right.
create or replace function authz.verified_jwt(p_token text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_parts text[] := string_to_array(coalesce(p_token, ''), '.');
  v_signature bytea;
  v_claims jsonb;
begin
  if array_length(v_parts, 1) is distinct from 3 then
    return null;
  end if;
  begin
    if convert_from(authz.base64url_decode(v_parts[1]), 'UTF8')::jsonb ->> 'alg' is distinct from 'HS256' then
      return null;
    end if;
    v_signature := authz.base64url_decode(v_parts[3]);
    v_claims := convert_from(authz.base64url_decode(v_parts[2]), 'UTF8')::jsonb;
  exception when others then
    return null;
  end;
  if not exists (
    select 1 from authz.jwt_secrets s
    where sha256(authz.hmac_sha256(
      convert_to(s.secret, 'UTF8'),
      convert_to(v_parts[1] || '.' || v_parts[2], 'UTF8'))) = sha256(v_signature)
  ) then
    return null;
  end if;
  if jsonb_typeof(v_claims -> 'exp') is distinct from 'number'
     or (v_claims ->> 'exp')::numeric <= extract(epoch from now()) then
    return null;
  end if;
  return v_claims;
end;
$$;

revoke all on function authz.verified_jwt(text) from public, anon, authenticated, service_role;

notify pgrst, 'reload schema';
