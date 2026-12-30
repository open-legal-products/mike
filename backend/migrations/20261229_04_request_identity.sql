-- Migration date: 2026-12-29
--
-- Acting as the signed-in user on a direct connection (DB_ACCESS_MODE=user
-- with DB_DRIVER=postgres).
--
-- Through PostgREST the database is told who is asking by PostgREST, which
-- has verified the user's token. On a direct connection nobody stands
-- between: the backend's login is the one talking. So that the row-level
-- security policies still decide, and the backend's word is not what they go
-- by, the backend connects with a login that holds nothing and bypasses
-- nothing, and hands the database the caller's own credential
-- (authz.begin_request). The database looks the session up itself and notes
-- who it belongs to for the rest of the transaction, under a signature only
-- it can make. authz.uid() believes that note and nothing else from such a
-- login: request.jwt.claims, which any connection can set, counts only where
-- PostgREST or a privileged login set it.
--
-- Nothing changes for PostgREST or for a privileged login.

-- ---------------------------------------------------------------------------
-- 1. Which logins are confined
-- ---------------------------------------------------------------------------
-- A login is confined when it can become `authenticated` or `anon`, bypasses
-- nothing and owns nothing here: it reaches rows only as a user, so who that
-- user is must not be its own to say. PostgREST's login is told apart by
-- name, as authz.is_trusted_caller() already does; a superuser, a login that
-- bypasses row-level security (the backend's privileged one) and the owner
-- of this schema are trusted, as before.
create or replace function authz.login_is_confined()
returns boolean
language sql
stable
set search_path = ''
as $$
  select case
    when session_user = 'authenticator' then false
    else (pg_catalog.pg_has_role(session_user, 'authenticated', 'MEMBER')
          or pg_catalog.pg_has_role(session_user, 'anon', 'MEMBER'))
      and not exists (
        select 1 from pg_catalog.pg_roles r
        where r.rolname = session_user and (r.rolsuper or r.rolbypassrls))
      and not exists (
        select 1 from pg_catalog.pg_namespace n
        where n.nspname = 'authz'
          and pg_catalog.pg_has_role(session_user, n.nspowner, 'USAGE'))
  end;
$$;

-- A confined login that has taken no role was trusted until now, because it
-- is not called `authenticator`.
create or replace function authz.is_trusted_caller()
returns boolean
language sql
stable
set search_path = ''
as $$
  select case authz.request_role()
    when 'service_role' then true
    when 'authenticated' then false
    when 'anon' then false
    else session_user <> 'authenticator' and not authz.login_is_confined()
  end;
$$;

-- ---------------------------------------------------------------------------
-- 2. The note of who a transaction acts for
-- ---------------------------------------------------------------------------
-- The key the note is signed with. Made here, never leaves the database, and
-- no role but the owner reads it.
create table if not exists authz.identity_keys (
  id boolean primary key default true check (id),
  key bytea not null,
  created_at timestamptz not null default now()
);

alter table authz.identity_keys enable row level security;
revoke all on authz.identity_keys from public, anon, authenticated, service_role;

insert into authz.identity_keys (key)
values (sha256(convert_to(
  gen_random_uuid()::text || gen_random_uuid()::text || gen_random_uuid()::text || gen_random_uuid()::text,
  'UTF8')))
on conflict (id) do nothing;

-- HMAC-SHA256 (RFC 2104) from the built-in sha256, so that neither the note
-- nor a token's signature depends on where pgcrypto is installed.
create or replace function authz.hmac_sha256(p_key bytea, p_message bytea)
returns bytea
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_key bytea := p_key;
  v_inner bytea := decode(repeat('36', 64), 'hex');
  v_outer bytea := decode(repeat('5c', 64), 'hex');
  v_at integer;
begin
  if length(v_key) > 64 then
    v_key := sha256(v_key);
  end if;
  v_key := v_key || decode(repeat('00', 64 - length(v_key)), 'hex');
  for v_at in 0..63 loop
    v_inner := set_byte(v_inner, v_at, get_byte(v_key, v_at) # 54);
    v_outer := set_byte(v_outer, v_at, get_byte(v_key, v_at) # 92);
  end loop;
  return sha256(v_outer || sha256(v_inner || p_message));
end;
$$;

revoke all on function authz.hmac_sha256(bytea, bytea) from public, anon, authenticated, service_role;

create or replace function authz.sign_identity(p_payload text)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select encode(authz.hmac_sha256(k.key, convert_to(p_payload, 'UTF8')), 'hex')
  from authz.identity_keys k;
$$;

revoke all on function authz.sign_identity(text) from public, anon, authenticated, service_role;

-- The note, if this transaction has one that the database itself wrote: the
-- signature is right, and it names this connection and this transaction, so
-- one read out of an earlier request is worth nothing later.
create or replace function authz.verified_identity()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_note text := nullif(current_setting('authz.identity', true), '');
  v_signature text;
  v_payload text;
  v_identity jsonb;
begin
  if v_note is null then
    return null;
  end if;
  v_signature := split_part(v_note, '.', 1);
  v_payload := substr(v_note, length(v_signature) + 2);
  if v_signature = '' or v_payload = '' then
    return null;
  end if;
  -- Hashed before they are compared, so how long the comparison takes says
  -- nothing about how much of a guess was right.
  if sha256(convert_to(v_signature, 'UTF8'))
     is distinct from sha256(convert_to(authz.sign_identity(v_payload), 'UTF8')) then
    return null;
  end if;
  v_identity := v_payload::jsonb;
  if v_identity ->> 'pid' is distinct from pg_backend_pid()::text
     or v_identity ->> 'at' is distinct from
        to_char(transaction_timestamp() at time zone 'UTC', 'YYYYMMDDHH24MISSUS') then
    return null;
  end if;
  return v_identity;
end;
$$;

revoke all on function authz.verified_identity() from public, anon;
grant execute on function authz.verified_identity() to authenticated, service_role;

-- A confined login that asks who it acts for before saying whose credential
-- it carries is refused, as the request gate refuses a request that did not
-- come through the backend.
create or replace function authz.no_identity()
returns uuid
language plpgsql
stable
set search_path = ''
as $$
begin
  raise exception 'direct access to the database is not allowed'
    using errcode = '42501';
end;
$$;

revoke all on function authz.no_identity() from public, anon;
grant execute on function authz.no_identity() to authenticated, service_role;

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
    else coalesce((authz.verified_identity() ->> 'sub')::uuid, authz.no_identity())
  end;
$$;

-- One claim of the caller's token (`aal`, `session_id`): PostgREST's, or the
-- note's for a confined login.
create or replace function authz.claim(p_name text)
returns text
language sql
stable
set search_path = ''
as $$
  select case
    when not authz.login_is_confined() then
      nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> p_name
    else authz.verified_identity() ->> p_name
  end;
$$;

revoke all on function authz.login_is_confined(), authz.claim(text) from public, anon;
grant execute on function authz.login_is_confined(), authz.claim(text) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 3. Sessions and second factors, whoever keeps the accounts
-- ---------------------------------------------------------------------------
-- Supabase Auth and the backend's own sign-in keep them in different tables
-- (auth.builtin_auth marks the second). plpgsql, so that each is read only
-- where it exists.
create or replace function authz.has_verified_factor(p_user_id uuid, p_totp_only boolean default false)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if to_regclass('auth.builtin_auth') is not null then
    return exists (
      select 1 from auth.two_factors f
      where f.user_id = p_user_id and f.verified
    );
  end if;
  return exists (
    select 1 from auth.mfa_factors f
    where f.user_id = p_user_id
      and f.status = 'verified'
      and (not coalesce(p_totp_only, false) or f.factor_type = 'totp')
  );
end;
$$;

revoke all on function authz.has_verified_factor(uuid, boolean) from public, anon, authenticated, service_role;

-- Whether the caller's session still exists. A confined login's was looked up
-- by authz.begin_request, in this transaction.
create or replace function authz.session_alive()
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := authz.uid();
begin
  if v_uid is null then
    return false;
  end if;
  if authz.login_is_confined() then
    return true;
  end if;
  return exists (
    select 1
    from auth.sessions s
    where s.id = nullif(authz.claim('session_id'), '')::uuid
      and s.user_id = v_uid
      and (s.not_after is null or s.not_after > now())
  );
end;
$$;

revoke all on function authz.session_alive() from public, anon;
grant execute on function authz.session_alive() to authenticated, service_role;

-- The sign-in rules every request of a signed-in user must meet, whichever
-- way it reached the database. p_method and p_path are PostgREST's words for
-- what is asked (GET /user_profiles, POST /rpc/own_api_key_status).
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
  -- The call that reports the rules is not held to them.
  if p_path = '/rpc/auth_session_state' then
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

    -- Through the backend. The sign-in rules follow.
    perform authz.enforce_sign_in_rules(
      current_setting('request.method', true),
      current_setting('request.path', true));
    return;
  end if;

  raise exception 'direct access to the database API is not allowed'
    using errcode = '42501';
end;
$$;

revoke all on function authz.check_request() from public, anon;
grant execute on function authz.check_request() to authenticated, service_role;

create or replace function authz.assert_mfa_if_enrolled()
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if authz.is_trusted_caller() then
    return;
  end if;
  if authz.has_verified_factor(authz.uid())
     and coalesce(authz.claim('aal'), '') <> 'aal2' then
    raise exception 'mfa_verification_required' using errcode = '42501';
  end if;
end;
$$;

create or replace function public.set_own_mfa_on_login(p_user_id uuid, p_enabled boolean)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform authz.assert_actor(p_user_id);
  perform authz.assert_mfa_if_enrolled();
  if p_enabled is null then
    raise exception 'p_enabled is required' using errcode = '22023';
  end if;
  if p_enabled and not authz.has_verified_factor(p_user_id, true) then
    return false;
  end if;
  insert into public.user_profiles (user_id) values (p_user_id)
  on conflict (user_id) do nothing;
  update public.user_profiles
     set mfa_on_login = p_enabled, updated_at = now()
   where user_id = p_user_id;
  return true;
end;
$$;

create or replace function public.run_token_renewable()
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  return authz.uid() is not null and authz.session_alive();
end;
$$;

-- ---------------------------------------------------------------------------
-- 4. Tokens of Supabase Auth, verified here
-- ---------------------------------------------------------------------------
-- A direct connection has no PostgREST to verify a Supabase Auth token, so
-- the database does: HS256, with the project's JWT secret, which the owner
-- registers (scripts/migrate.sh jwt-secret). Only the owner reads it.
create table if not exists authz.jwt_secrets (
  secret text primary key,
  created_at timestamptz not null default now()
);

alter table authz.jwt_secrets enable row level security;
revoke all on authz.jwt_secrets from public, anon, authenticated, service_role;

-- Register the secret tokens are verified with, replacing any other unless
-- p_keep_others (for the time both an old and a new secret sign tokens).
create or replace function authz.register_jwt_secret(p_secret text, p_keep_others boolean default false)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_secret is null or length(p_secret) < 32 then
    raise exception 'the JWT secret must be at least 32 characters';
  end if;
  if not coalesce(p_keep_others, false) then
    delete from authz.jwt_secrets s where s.secret <> p_secret;
  end if;
  insert into authz.jwt_secrets (secret) values (p_secret)
  on conflict (secret) do nothing;
end;
$$;

revoke all on function authz.register_jwt_secret(text, boolean) from public, anon, authenticated, service_role;

create or replace function authz.base64url_decode(p_text text)
returns bytea
language sql
immutable
set search_path = ''
as $$
  select decode(
    translate(p_text, '-_', '+/') || repeat('=', (4 - length(p_text) % 4) % 4),
    'base64');
$$;

revoke all on function authz.base64url_decode(text) from public, anon, authenticated, service_role;

-- The claims of a token one of the registered secrets signed and that has
-- not expired, or null.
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
    where authz.hmac_sha256(
      convert_to(s.secret, 'UTF8'),
      convert_to(v_parts[1] || '.' || v_parts[2], 'UTF8')) = v_signature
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

-- ---------------------------------------------------------------------------
-- 5. Saying whose request a transaction is
-- ---------------------------------------------------------------------------
-- The backend's confined login calls this first in every transaction, as
-- `authenticated`, with the caller's own credential:
--
--   session  the built-in sign-in's session token, in the form its table
--            keeps (auth.sessions.token). The row must exist and not have
--            expired, so signing out ends it at once.
--   jwt      a Supabase Auth access token. It must verify (above) and its
--            session must still exist.
--
-- Then the sign-in rules, as the request gate applies them. A credential
-- that is refused leaves no note, so nothing later in the transaction reads
-- a row.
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
      select s.user_id, s.aal, s.id::text
        into v_user, v_aal, v_session
      from auth.sessions s
      where s.token = p_credential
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

notify pgrst, 'reload schema';
