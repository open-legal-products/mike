-- Migration date: 2026-12-29
--
-- The built-in sign-in's session token, verified by the database from the
-- token itself.
--
-- 20261229_04 had the backend hand authz.begin_request a session's token in
-- the form auth.sessions keeps: an HMAC keyed with AUTH_SESSION_SECRET. So the
-- process that serves data had to hold that secret, and whoever holds it
-- beside a login that writes auth.sessions can make a session for anybody.
--
-- Here the database seals the token itself, with the same secret, which its
-- owner registers once (scripts/migrate.sh session-secret). A process that
-- serves data then needs no secret at all for sessions: it passes on the
-- token the browser sent. Sign-in can run as a process of its own, the only
-- one that holds the secret and the login that writes sessions
-- (docs/deployment.md, "Sign-in as its own process").
--
-- What a session's row holds does not change, so nobody is signed out, and a
-- login that can write auth.sessions still cannot make a session up without
-- the secret.
--
-- Nothing changes through PostgREST, for a privileged login, or for Supabase
-- Auth.

-- ---------------------------------------------------------------------------
-- 1. The secret sessions are sealed with
-- ---------------------------------------------------------------------------
-- One row. Only the owner reads it.
create table if not exists authz.session_secrets (
  id boolean primary key default true check (id),
  secret bytea not null,
  updated_at timestamptz not null default now()
);

alter table authz.session_secrets enable row level security;
revoke all on authz.session_secrets from public, anon, authenticated, service_role;

-- Register AUTH_SESSION_SECRET, in place of any other: the sign-in seals with
-- one secret at a time, and a new one ends every session there is.
create or replace function authz.register_session_secret(p_secret text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_secret text := btrim(coalesce(p_secret, ''));
begin
  if length(v_secret) < 32 then
    raise exception 'the session secret must be at least 32 characters';
  end if;
  insert into authz.session_secrets (id, secret)
  values (true, convert_to(v_secret, 'UTF8'))
  on conflict (id) do update set secret = excluded.secret, updated_at = now();
end;
$$;

revoke all on function authz.register_session_secret(text) from public, anon, authenticated, service_role;

-- A session token as auth.sessions.token has it
-- (sealedToken in backend/src/lib/auth/builtin/betterAuth.ts): base64url,
-- unpadded, of HMAC-SHA256 over 'mike-session-v2:' and the token. Null while
-- no secret is registered.
create or replace function authz.sealed_session(p_token text)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select translate(
    rtrim(encode(authz.hmac_sha256(k.secret, convert_to('mike-session-v2:' || p_token, 'UTF8')), 'base64'), '='),
    '+/', '-_')
  from authz.session_secrets k;
$$;

revoke all on function authz.sealed_session(text) from public, anon, authenticated, service_role;

-- Whether the secret a process holds is the one registered here, asked with
-- what that process makes of a word everybody knows. A sign-in process checks
-- at startup, so that a secret changed in one place and not the other is a
-- refusal to start and not everybody signed out on their next request.
create or replace function authz.session_secret_is(p_sealed_probe text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(authz.sealed_session('mike-session-secret-probe') = p_sealed_probe, false);
$$;

revoke all on function authz.session_secret_is(text) from public, anon;
grant execute on function authz.session_secret_is(text) to authenticated;

-- ---------------------------------------------------------------------------
-- 2. The sign-in rules: three calls are not held to them
-- ---------------------------------------------------------------------------
-- As 20261229_04 has it, but for the two calls added below.
create or replace function authz.enforce_sign_in_rules(p_method text, p_path text)
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid;
  v_deletion timestamptz;
  v_mfa boolean;
begin
  -- The calls that report the rules, say whose session this is, or end it,
  -- are not held to them.
  if p_path in ('/rpc/auth_session_state', '/rpc/auth_session_identity', '/rpc/auth_end_own_sessions') then
    return;
  end if;

  v_uid := authz.uid();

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
    raise exception 'account_deletion_pending' using errcode = '42501';
  end if;

  -- The backend's rule (requireAuth): the setting is on, the account has a
  -- verified second factor, and this session has not used it.
  if v_mfa
     and coalesce(authz.claim('aal'), '') <> 'aal2'
     and not authz.is_sign_in_profile_read(p_method, p_path)
     and authz.has_verified_factor(v_uid) then
    raise exception 'mfa_verification_required' using errcode = '42501';
  end if;
end;
$$;

revoke all on function authz.enforce_sign_in_rules(text, text) from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 3. begin_request takes the token itself
-- ---------------------------------------------------------------------------
-- As 20261229_04 has it, but for the `session` scheme: p_credential is the
-- token the browser holds, and the database seals it. Without a registered
-- secret that is refused under a name of its own, which the backend reports
-- as an install problem and not as somebody's session being over.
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

  perform authz.enforce_sign_in_rules(p_method, p_path);
end;
$$;

revoke all on function authz.begin_request(text, text, text, text) from public, anon;
grant execute on function authz.begin_request(text, text, text, text) to authenticated;

-- ---------------------------------------------------------------------------
-- 4. What a process that holds no sign-in secret asks about a session
-- ---------------------------------------------------------------------------
-- Whose session the caller's is, for the backend's own request check where
-- sign-in runs as another process. The caller is whoever begin_request found,
-- so this says nothing about anybody else.
--
-- It also does for the session what the sign-in does when it is used
-- (betterAuth.ts): one unused for thirty days is over, using it starts that
-- again once a day, and one older than p_max_seconds is ended whatever its
-- use. Only the caller's own session, and never for longer than that.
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
  v_uid uuid := authz.uid();
  v_session uuid := nullif(authz.claim('session_id'), '')::uuid;
  v_created timestamptz;
begin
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
end;
$$;

revoke all on function public.auth_session_identity(integer) from public, anon;
grant execute on function public.auth_session_identity(integer) to authenticated;

-- End every session of the caller's account, as "sign out everywhere" and a
-- request to delete the account do. Like the sign-in, it asks for the second
-- factor where the account has one.
create or replace function public.auth_end_own_sessions()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := authz.uid();
  v_ended integer;
begin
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
  return v_ended;
end;
$$;

revoke all on function public.auth_end_own_sessions() from public, anon;
grant execute on function public.auth_end_own_sessions() to authenticated;

-- ---------------------------------------------------------------------------
-- 5. Asking for one's own account to be deleted, with the built-in sign-in
-- ---------------------------------------------------------------------------
-- The built-in sign-in keeps a record of who asked, which the worker reads
-- before it deletes an account (builtin_auth_request_deletion, in
-- backend/scripts/builtin-auth.sql). That function is the accounts login's,
-- which a request acting as its user does not use and an API beside a
-- sign-in process does not hold. This is the same request for the caller's
-- own account: request_account_deletion still checks who is asking and
-- their second factor.
create or replace function public.auth_request_own_deletion()
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := authz.uid();
begin
  if v_uid is null then
    raise exception 'auth_request_own_deletion needs a signed-in caller'
      using errcode = '42501';
  end if;
  if to_regclass('auth.builtin_auth') is null then
    raise exception 'auth_request_own_deletion is for the built-in sign-in'
      using errcode = '0A000';
  end if;
  return public.builtin_auth_request_deletion(v_uid);
end;
$$;

revoke all on function public.auth_request_own_deletion() from public, anon;
grant execute on function public.auth_request_own_deletion() to authenticated;

notify pgrst, 'reload schema';
