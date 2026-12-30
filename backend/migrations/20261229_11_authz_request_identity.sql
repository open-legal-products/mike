-- Migration date: 2026-12-29
--
-- Foundation for running user requests as the signed-in user instead of with
-- the secret key (DB_ACCESS_MODE=user). Nothing in this file opens a table.
--
--   1. Schema `authz`: who is calling, the assertions guarded functions use,
--      and the caller's role in each kind of resource. It is not an exposed
--      API schema: its functions are reached from policies and from other
--      functions, never as /rpc endpoints.
--   2. The request gate of the Data API. PostgREST runs authz.check_request()
--      before every request; a signed-in user's request passes only with the
--      backend's gate secret, so a user cannot reach the Data API with their
--      own token. Until a gate key is registered every such request is refused.
--   3. The same for a direct connection. A login that can only become
--      `authenticated` says whose credential it carries with
--      authz.begin_request(); the database verifies the credential itself and
--      leaves a signed note, for that transaction, of who it acts for.
--      authz.uid() believes nothing else from such a login.
--   4. The sign-in rules (an account pending deletion, a second factor owed),
--      enforced by the database on both paths.
--
-- Safe to re-run.

create schema if not exists authz;

revoke all on schema authz from public;
grant usage on schema authz to anon, authenticated, service_role;

-- Functions created in authz are not executable by PUBLIC unless a migration
-- grants them. Applies to the role that runs migrations.
alter default privileges in schema authz revoke execute on functions from public;

-- ---------------------------------------------------------------------------
-- Who is calling
-- ---------------------------------------------------------------------------


-- The role PostgREST switched to for this request: 'authenticated', 'anon' or
-- 'service_role'. A direct database session (migrations, psql) has no request
-- role and reads as 'none'. Read from the `role` setting rather than
-- current_user so the answer is the same inside a security-definer function.
create or replace function authz.request_role()
returns text
language plpgsql
stable
set search_path = ''
as $$
begin
  return coalesce(nullif(current_setting('role', true), ''), 'none');
end;
$$;

-- A login is confined when it can become `authenticated` or `anon`, bypasses
-- nothing and owns nothing here: it reaches rows only as a user, so who that
-- user is must not be its own to say. PostgREST's login is told apart by
-- name; a superuser, a login that bypasses row-level security (the backend's
-- privileged one) and the owner of this schema are trusted.
-- plpgsql here and below where a function is asked many times a request: its
-- plan is kept for the connection, and an SQL function's is made every call.
create or replace function authz.login_is_confined()
returns boolean
language plpgsql
stable
set search_path = ''
as $$
begin
  if session_user = 'authenticator' then
    return false;
  end if;
  return (pg_catalog.pg_has_role(session_user, 'authenticated', 'MEMBER')
          or pg_catalog.pg_has_role(session_user, 'anon', 'MEMBER'))
    and not exists (
      select 1 from pg_catalog.pg_roles r
      where r.rolname = session_user and (r.rolsuper or r.rolbypassrls))
    and not exists (
      select 1 from pg_catalog.pg_namespace n
      where n.nspname = 'authz'
        and pg_catalog.pg_has_role(session_user, n.nspowner, 'USAGE'));
end;
$$;

-- The worker, migrations and the secret key: no request role, or
-- service_role. A confined login is never trusted, whatever role it took.
create or replace function authz.is_trusted_caller()
returns boolean
language plpgsql
stable
set search_path = ''
as $$
begin
  case authz.request_role()
    when 'service_role' then return true;
    when 'authenticated' then return false;
    when 'anon' then return false;
    else return session_user <> 'authenticator' and not authz.login_is_confined();
  end case;
end;
$$;

-- ---------------------------------------------------------------------------
-- The signed note of who a transaction acts for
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
-- The key meets its two pads eight bytes at a time.
create or replace function authz.hmac_sha256(p_key bytea, p_message bytea)
returns bytea
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_key text := rpad(encode(case when length(p_key) > 64 then sha256(p_key) else p_key end, 'hex'), 128, '0');
  v_inner bytea := '';
  v_outer bytea := '';
  v_word bigint;
begin
  for v_at in 0..7 loop
    v_word := ('x' || substr(v_key, v_at * 16 + 1, 16))::bit(64)::bigint;
    v_inner := v_inner || int8send(v_word # 3906369333256140342);  -- 0x36 eight times
    v_outer := v_outer || int8send(v_word # 6655295901103053916);  -- 0x5c eight times
  end loop;
  return sha256(v_outer || sha256(v_inner || p_message));
end;
$$;
revoke all on function authz.hmac_sha256(bytea, bytea) from public, anon, authenticated, service_role;

create or replace function authz.sign_identity(p_payload text)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_key bytea;
begin
  select k.key into v_key from authz.identity_keys k;
  return encode(authz.hmac_sha256(v_key, convert_to(p_payload, 'UTF8')), 'hex');
end;
$$;
revoke all on function authz.sign_identity(text) from public, anon, authenticated, service_role;

-- How long a note is believed.
create or replace function authz.identity_max_age()
returns interval
language sql
immutable
set search_path = ''
as $$
  select interval '5 minutes';
$$;
revoke all on function authz.identity_max_age() from public, anon, authenticated, service_role;

-- The note of this transaction, if its signature is the database's and it is
-- no older than identity_max_age(); null otherwise.
create or replace function authz.verified_identity()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_note text := current_setting('authz.identity', true);
  v_dot integer;
  v_payload text;
  v_key bytea;
  v_identity jsonb;
begin
  if v_note is null or v_note = '' then
    return null;
  end if;
  v_dot := position('.' in v_note);
  if v_dot < 2 or v_dot = length(v_note) then
    return null;
  end if;
  v_payload := substr(v_note, v_dot + 1);
  select k.key into v_key from authz.identity_keys k;
  -- Hashed before they are compared, so how long the comparison takes says
  -- nothing about how much of a guess was right.
  if sha256(convert_to(left(v_note, v_dot - 1), 'UTF8'))
     is distinct from sha256(convert_to(
       encode(authz.hmac_sha256(v_key, convert_to(v_payload, 'UTF8')), 'hex'), 'UTF8')) then
    return null;
  end if;
  v_identity := v_payload::jsonb;
  if v_identity ->> 'pid' is distinct from pg_backend_pid()::text
     or v_identity ->> 'at' is distinct from
        to_char(transaction_timestamp() at time zone 'UTC', 'YYYYMMDDHH24MISSUS') then
    return null;
  end if;
  if clock_timestamp() > transaction_timestamp() + authz.identity_max_age() then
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

-- The signed-in user's id, or null: from the note where the transaction has
-- one, which only authz.begin_request leaves and only on a confined login;
-- otherwise from the request's verified token claims, as Supabase's
-- auth.uid() does, without touching the auth schema (the API roles are not
-- granted it on every stack, and this runs for the secret key as well).
-- p_path is what the asker is: null for anything at all, which a limited
-- note is refused for under the name of the rule its session owes.
create or replace function authz.caller_uid(p_path text)
returns uuid
language plpgsql
stable
set search_path = ''
as $$
declare
  v_identity jsonb := authz.verified_identity();
begin
  if v_identity is null then
    if authz.login_is_confined() then
      return authz.no_identity();
    end if;
    return coalesce(
      nullif(current_setting('request.jwt.claim.sub', true), ''),
      nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub'
    )::uuid;
  end if;
  if v_identity ? 'scope' and (p_path is null or v_identity ->> 'scope' is distinct from p_path) then
    raise exception '%', coalesce(v_identity ->> 'owes', 'mfa_verification_required')
      using errcode = '42501';
  end if;
  return (v_identity ->> 'sub')::uuid;
end;
$$;
revoke all on function authz.caller_uid(text) from public, anon;
grant execute on function authz.caller_uid(text) to authenticated, service_role;

create or replace function authz.uid()
returns uuid
language plpgsql
stable
set search_path = ''
as $$
begin
  return authz.caller_uid(null);
end;
$$;

-- The same, for the one table or function a limited note may be for.
create or replace function authz.uid_in(p_path text)
returns uuid
language plpgsql
stable
set search_path = ''
as $$
begin
  return authz.caller_uid(p_path);
end;
$$;
revoke all on function authz.uid_in(text) from public, anon;
grant execute on function authz.uid_in(text) to authenticated, service_role;

-- Whether rows may be shown to this transaction at all: false for a confined
-- login without a note, and for a limited note anywhere but the one table it
-- is for. Every table has it as a restrictive policy (the last migration of
-- this set adds them), which Postgres evaluates before the policies that ask
-- authz.uid(). Those refuse by raising, and a refusal that is raised only for
-- a row the statement's own conditions found tells whoever is refused which
-- rows exist. This answers false instead, so there is nothing to tell apart.
create or replace function authz.has_identity(p_path text default null)
returns boolean
language plpgsql
stable
set search_path = ''
as $$
declare
  v_identity jsonb := authz.verified_identity();
begin
  if v_identity is null then
    return not authz.login_is_confined();
  end if;
  return not (v_identity ? 'scope')
    or coalesce(v_identity ->> 'scope' = p_path, false);
end;
$$;
revoke all on function authz.has_identity(text) from public, anon;
grant execute on function authz.has_identity(text) to authenticated, service_role;

-- One claim of the caller's token (`aal`, `session_id`): the note's, or
-- PostgREST's.
create or replace function authz.claim(p_name text)
returns text
language plpgsql
stable
set search_path = ''
as $$
declare
  v_identity jsonb := authz.verified_identity();
begin
  if v_identity is not null then
    return v_identity ->> p_name;
  end if;
  if authz.login_is_confined() then
    return null;
  end if;
  return nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> p_name;
end;
$$;
revoke all on function authz.login_is_confined(), authz.claim(text) from public, anon;
grant execute on function authz.login_is_confined(), authz.claim(text) to authenticated, service_role;

-- The signed-in user's confirmed email address, lowercased, or '' when the
-- account has not confirmed one. This is the only address grants and
-- invitations are matched against: it is read from auth.users, never from a
-- column or a parameter the user can write.
create or replace function authz.email()
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := authz.uid();
begin
  return coalesce(
    (
      select lower(u.email)
      from auth.users u
      where u.id = v_uid
        and u.email is not null
        and u.email_confirmed_at is not null
    ),
    ''
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- Guards for functions that take the acting user as a parameter
-- ---------------------------------------------------------------------------


-- Most of the schema's functions were written for the secret key and trust
-- p_user_id / p_user_email. A function that becomes callable by signed-in
-- users must first bind those parameters to the caller. The trusted path
-- (worker, migrations) passes unchanged.

create or replace function authz.actor_is(p_user_id text)
returns boolean
language plpgsql
stable
set search_path = ''
as $$
begin
  return authz.is_trusted_caller()
    or coalesce(p_user_id = authz.uid()::text, false);
end;
$$;

create or replace function authz.actor_is(p_user_id uuid)
returns boolean
language plpgsql
stable
set search_path = ''
as $$
begin
  -- Never null: with no signed-in user the comparison is unknown, and a guard
  -- that reads `if not actor_is(...)` would let an unknown pass.
  return authz.is_trusted_caller()
    or coalesce(p_user_id = authz.uid(), false);
end;
$$;

-- An empty address is accepted: it matches no grant, which is how the backend
-- represents an account whose address is not confirmed.
create or replace function authz.actor_email_is(p_user_email text)
returns boolean
language plpgsql
stable
set search_path = ''
as $$
begin
  return authz.is_trusted_caller()
    or coalesce(p_user_email, '') = ''
    or lower(p_user_email) = authz.email();
end;
$$;

create or replace function authz.assert_actor(p_user_id uuid)
returns void
language plpgsql
stable
set search_path = ''
as $$
begin
  if not authz.actor_is(p_user_id) then
    raise exception 'caller is not the acting user' using errcode = '42501';
  end if;
end;
$$;

create or replace function authz.assert_actor(p_user_id text)
returns void
language plpgsql
stable
set search_path = ''
as $$
begin
  if not authz.actor_is(p_user_id) then
    raise exception 'caller is not the acting user' using errcode = '42501';
  end if;
end;
$$;

create or replace function authz.assert_actor(p_user_id uuid, p_user_email text)
returns void
language plpgsql
stable
set search_path = ''
as $$
begin
  if not authz.actor_is(p_user_id) or not authz.actor_email_is(p_user_email) then
    raise exception 'caller is not the acting user' using errcode = '42501';
  end if;
end;
$$;

create or replace function authz.assert_actor(p_user_id text, p_user_email text)
returns void
language plpgsql
stable
set search_path = ''
as $$
begin
  if not authz.actor_is(p_user_id) or not authz.actor_email_is(p_user_email) then
    raise exception 'caller is not the acting user' using errcode = '42501';
  end if;
end;
$$;

-- Role ladder shared by projects, chats, reviews, skills and playbooks.
create or replace function authz.role_rank(p_role text)
returns integer
language sql
immutable
set search_path = ''
as $$
  select case p_role
    when 'owner' then 3
    when 'editor' then 2
    when 'viewer' then 1
    else 0
  end;
$$;

create or replace function authz.role_at_least(p_role text, p_minimum text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select authz.role_rank(p_role) > 0
    and authz.role_rank(p_role) >= authz.role_rank(p_minimum);
$$;
grant execute on function
  authz.request_role(),
  authz.is_trusted_caller(),
  authz.uid(),
  authz.email(),
  authz.actor_is(uuid),
  authz.actor_is(text),
  authz.actor_email_is(text),
  authz.assert_actor(uuid),
  authz.assert_actor(text),
  authz.assert_actor(uuid, text),
  authz.assert_actor(text, text),
  authz.role_rank(text),
  authz.role_at_least(text, text)
to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Sessions, second factors and the sign-in rules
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

-- The rule a session of this account at this assurance level owes, or null.
create or replace function authz.sign_in_rule_of(p_user_id uuid, p_aal text)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_deletion timestamptz;
  v_mfa boolean;
begin
  select p.account_deletion_requested_at, coalesce(p.mfa_on_login, false)
    into v_deletion, v_mfa
  from public.user_profiles p
  where p.user_id = p_user_id;

  if v_deletion is not null then
    return 'account_deletion_pending';
  end if;
  -- The backend's rule (requireAuth): the setting is on, the account has a
  -- verified second factor, and this session has not used it.
  if v_mfa
     and coalesce(p_aal, '') <> 'aal2'
     and authz.has_verified_factor(p_user_id) then
    return 'mfa_verification_required';
  end if;
  return null;
end;
$$;
revoke all on function authz.sign_in_rule_of(uuid, text) from public, anon, authenticated, service_role;

-- The rule the caller's session owes, or null. The session itself must still
-- exist.
create or replace function authz.owed_sign_in_rule()
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  -- The token's session must still exist, so signing out, "sign out
  -- everywhere", deleting the account or ending the session in the
  -- dashboard refuses every token it issued on its next request, however
  -- long the token itself has left.
  if not authz.session_alive() then
    raise exception 'session_not_found' using errcode = '42501';
  end if;
  return authz.sign_in_rule_of(authz.uid(), authz.claim('aal'));
end;
$$;
revoke all on function authz.owed_sign_in_rule() from public, anon, authenticated, service_role;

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

-- Refuses a request whose session owes a sign-in rule, unless the rule
-- spares it. p_method and p_path are PostgREST's, or what begin_request was
-- given.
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
-- The request gate of the Data API
-- ---------------------------------------------------------------------------


-- SHA-256 of each gate secret the backend may present. Only the hash is
-- stored, so reading this table does not let anyone pass the gate. More than
-- one row allows rotation without downtime.
create table if not exists authz.gate_keys (
  key_sha256 text primary key,
  label text not null default 'backend',
  created_at timestamptz not null default now()
);

alter table authz.gate_keys enable row level security;
revoke all on authz.gate_keys from public, anon, authenticated, service_role;

-- Register a gate secret. Run by the deployment (scripts/migrate.sh) or by an
-- operator over a direct database connection; never reachable through the API.
create or replace function authz.register_gate_key(
  p_secret text,
  p_label text default 'backend'
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_secret is null or length(p_secret) < 32 then
    raise exception 'gate secret must be at least 32 characters';
  end if;
  insert into authz.gate_keys (key_sha256, label)
  values (
    encode(sha256(convert_to(p_secret, 'UTF8')), 'hex'),
    coalesce(nullif(p_label, ''), 'backend')
  )
  on conflict (key_sha256) do update set label = excluded.label;
end;
$$;
revoke all on function authz.register_gate_key(text, text) from public, anon, authenticated, service_role;

-- Remove every gate key except the one for p_keep_secret (rotation), or all
-- of them when p_keep_secret is null.
create or replace function authz.revoke_gate_keys(p_keep_secret text default null)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_removed integer;
begin
  delete from authz.gate_keys g
  where p_keep_secret is null
     or g.key_sha256 <> encode(sha256(convert_to(p_keep_secret, 'UTF8')), 'hex');
  get diagnostics v_removed = row_count;
  return v_removed;
end;
$$;
revoke all on function authz.revoke_gate_keys(text) from public, anon, authenticated, service_role;

-- Runs before every PostgREST request (see pgrst.db_pre_request below).
--
--   service_role   passes: the worker and the backend's privileged path.
--   authenticated  passes only with a registered gate secret in the
--                  x-mike-backend header, which the browser never has.
--   anon           passes: it holds no privilege here to be kept from.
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
  -- The secret key bypasses row-level security, and nobody anonymous holds
  -- anything: neither has something here to be kept from.
  if v_role = 'service_role' or v_role = 'anon' then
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

-- The gate runs as the request's own role, anon included
-- (20261229_24_authz_finalize.sql grants anon, after closing the schema to it).
revoke all on function authz.check_request() from public, anon;
grant execute on function authz.check_request() to authenticated, service_role;

-- A no-op the backend calls at startup to prove its gate secret is accepted.
-- It is an /rpc endpoint, so it lives in public; it returns nothing useful.
create or replace function public.authz_ping()
returns boolean
language sql
stable
set search_path = ''
as $$
  select true;
$$;
revoke all on function public.authz_ping() from public, anon;
grant execute on function public.authz_ping() to authenticated, service_role;

-- PostgREST reads its configuration from the authenticator role's settings
-- (db-config, on by default in the Supabase platform, the CLI stack,
-- docker-compose.yml and the desktop app).
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'authenticator') then
    execute 'alter role authenticator set pgrst.db_pre_request = ''authz.check_request''';
  end if;
end;
$$;

notify pgrst, 'reload config';

-- ---------------------------------------------------------------------------
-- Direct connections: tokens of Supabase Auth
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

-- The claims of a token signed with a registered secret, or null. Both sides
-- of the signature are hashed before they are compared, as the note's is, so
-- how long the comparison takes says nothing about how much of a guess was
-- right.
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

-- ---------------------------------------------------------------------------
-- Direct connections: sessions of the built-in sign-in
-- ---------------------------------------------------------------------------

-- One row. Only the owner reads it.
create table if not exists authz.session_secrets (
  id boolean primary key default true check (id),
  secret bytea not null,
  updated_at timestamptz not null default now(),
  -- AUTH_SESSION_MAX_DAYS, in seconds: one day to 9,999 days.
  max_seconds integer not null default 2592000
    constraint session_secrets_max_seconds_check check (max_seconds between 86400 and 863913600)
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

-- AUTH_SESSION_MAX_DAYS, in days as the backend takes it.
create or replace function authz.set_session_max_days(p_days integer)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_days is null or p_days < 1 or p_days > 9999 then
    raise exception 'the longest a session lasts must be from 1 to 9999 days';
  end if;
  update authz.session_secrets set max_seconds = p_days * 86400, updated_at = now();
  if not found then
    raise exception 'register the session secret first';
  end if;
end;
$$;
revoke all on function authz.set_session_max_days(integer) from public, anon, authenticated, service_role;

-- What is registered. Thirty days where no secret is: nothing is looked up
-- by a token there anyway. A signed-in login may read it, so that a backend
-- can tell at startup that the database goes by the number it was given.
create or replace function authz.session_max_seconds()
returns integer
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  return coalesce((select k.max_seconds from authz.session_secrets k), 2592000);
end;
$$;
revoke all on function authz.session_max_seconds() from public, anon;
grant execute on function authz.session_max_seconds() to authenticated, service_role;

-- A session token as auth.sessions.token has it
-- (sealedToken in backend/src/lib/auth/builtin/betterAuth.ts): base64url,
-- unpadded, of HMAC-SHA256 over 'mike-session-v2:' and the token. Null while
-- no secret is registered.
create or replace function authz.sealed_session(p_token text)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_secret bytea;
begin
  select k.secret into v_secret from authz.session_secrets k;
  return translate(
    rtrim(encode(authz.hmac_sha256(v_secret, convert_to('mike-session-v2:' || p_token, 'UTF8')), 'base64'), '='),
    '+/', '-_');
end;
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
-- Direct connections: who a transaction acts for
-- ---------------------------------------------------------------------------


-- Says whose credential a confined login's transaction carries: 'session'
-- for a token of the built-in sign-in, 'jwt' for one of Supabase Auth. The
-- database finds the session itself and leaves the signed note that
-- authz.uid() believes, for this transaction and this backend process only. A
-- call that is refused leaves no note, so nothing later in the transaction
-- reads a row. Only a confined login is given one: no other needs it, and
-- authz.uid() then never has to ask which kind of login holds a note.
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
  if not authz.login_is_confined() then
    raise exception 'session_not_found' using errcode = '42501';
  end if;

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
        and s.expires_at > now()
        and s.created_at > now() - make_interval(secs => authz.session_max_seconds());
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

  -- A session that owes a sign-in rule is refused, or, for the few things
  -- such a session may still ask, noted as good for that one thing only.
  -- What is asked is the caller's word, so it must not be worth more.
  v_owes := authz.sign_in_rule_of(v_user, v_aal);
  if v_owes is not null and not authz.sign_in_rule_spares(v_owes, p_method, p_path) then
    raise exception '%', v_owes using errcode = '42501';
  end if;

  v_payload := (jsonb_build_object(
    'sub', v_user,
    'aal', v_aal,
    'session_id', v_session,
    'pid', pg_backend_pid(),
    'at', to_char(transaction_timestamp() at time zone 'UTC', 'YYYYMMDDHH24MISSUS')
  ) || case when v_owes is null then '{}'::jsonb
            else jsonb_build_object('scope', p_path, 'owes', v_owes) end)::text;
  perform set_config('authz.identity', authz.sign_identity(v_payload) || '.' || v_payload, true);
end;
$$;
revoke all on function authz.begin_request(text, text, text, text) from public, anon;
grant execute on function authz.begin_request(text, text, text, text) to authenticated;

-- ---------------------------------------------------------------------------
-- What a session may ask about itself
-- ---------------------------------------------------------------------------


-- What public.sync_own_profile_email does, for an account its caller has
-- already established. The owner's to call.
create or replace function authz.sync_profile_email(p_user_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_email text;
begin
  if p_user_id is null then
    return;
  end if;
  select lower(btrim(u.email)) into v_email from auth.users u where u.id = p_user_id;
  if coalesce(v_email, '') = '' then
    return;
  end if;
  insert into public.user_profiles as p (user_id, email)
  values (p_user_id, v_email)
  on conflict (user_id) do update
    set email = excluded.email,
        updated_at = now()
    where p.email is distinct from excluded.email;
end;
$$;
revoke all on function authz.sync_profile_email(uuid) from public, anon, authenticated, service_role;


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
  v_uid uuid;
begin
  v_uid := authz.uid_in('/rpc/auth_session_state');
  if v_uid is null then
    raise exception 'auth_session_state needs a signed-in caller'
      using errcode = '42501';
  end if;
  perform authz.sync_profile_email(v_uid);
  return query
    select p.account_deletion_requested_at, coalesce(p.mfa_on_login, false)
    from public.user_profiles p
    where p.user_id = v_uid;
end;
$$;
revoke all on function public.auth_session_state() from public, anon;
grant execute on function public.auth_session_state() to authenticated, service_role;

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
language plpgsql
security definer
set search_path = ''
as $$
begin
  return query
    select 'key'::text, k.provider, k.settings, k.enabled,
           k.encrypted_key is not null
    from public.user_api_keys k
    where k.user_id = (select authz.uid_in('/rpc/own_api_key_status'))
    union all
    select 'courtlistener'::text, 'courtlistener'::text, null::jsonb, c.enabled,
           c.encrypted_key is not null and c.iv is not null and c.auth_tag is not null
    from public.user_courtlistener_connections c
    where c.user_id = (select authz.uid_in('/rpc/own_api_key_status'))
      and c.org_id is null;
end;
$$;
revoke all on function public.own_api_key_status() from public, anon;
grant execute on function public.own_api_key_status() to authenticated, service_role;

-- Whose session the caller's credential is, for the sign-in process: it finds
-- no session older than the registered limit (authz.session_max_seconds),
-- whatever p_max_seconds says.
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
  v_max integer := authz.session_max_seconds();
begin
  v_uid := authz.uid_in('/rpc/auth_session_identity');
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
  -- The caller may ask for less than the database allows, never for more.
  if p_max_seconds is not null and p_max_seconds < v_max then
    v_max := p_max_seconds;
  end if;
  if v_created < now() - make_interval(secs => v_max) then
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
  v_uid uuid;
  v_ended integer;
begin
  v_uid := authz.uid_in('/rpc/auth_end_own_sessions');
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

-- ---------------------------------------------------------------------------
-- Verdicts: the caller's role in each kind of resource
-- ---------------------------------------------------------------------------

-- Row-level security policies and guarded functions ask one question: what
-- may the caller do with this organization, project, skill, chat, review or
-- document? These answer it with the schema's existing rules
-- (public.project_access_role and its siblings), bound to the caller's own id
-- and confirmed address so no parameter can name somebody else. Each is
-- security definer: the rules read membership, grant and override tables the
-- caller cannot read directly. Each returns only a verdict about the caller.

-- The caller's role in an organization that has not been deleted, or null.
create or replace function authz.org_role(p_org_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select m.role
  from public.org_members m
  join public.organizations o on o.id = m.org_id
  where m.org_id = p_org_id
    and m.user_id = authz.uid()
    and o.deleted_at is null;
$$;

-- Every live organization the caller belongs to.
create or replace function authz.org_ids()
returns setof uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  return query
    select m.org_id
    from public.org_members m
    join public.organizations o on o.id = m.org_id
    where m.user_id = authz.uid()
      and o.deleted_at is null;
end;
$$;

-- Owners and admins administer an organization.
create or replace function authz.is_org_admin(p_org_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(authz.org_role(p_org_id) in ('owner', 'admin'), false);
$$;

create or replace function authz.is_org_owner(p_org_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(authz.org_role(p_org_id) = 'owner', false);
$$;


-- 'owner', 'editor', 'viewer' or null.
create or replace function authz.project_role(p_project_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select public.project_access_role(
    p.id, p.user_id, p.org_id, authz.uid()::text, authz.email()
  )
  from public.projects p
  where p.id = p_project_id;
$$;


create or replace function authz.skill_role(p_skill_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select public.skill_access_role(
    w.id, w.user_id, w.org_id, authz.uid()::text, authz.email()
  )
  from public.skills w
  where w.id = p_skill_id;
$$;

create or replace function authz.skill_ids()
returns setof uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  return query
    select a.skill_id
    from public.skill_list_access(authz.uid()::text, authz.email(), null) a;
end;
$$;


create or replace function authz.chat_role(p_chat_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select public.chat_access_role(
    c.id, c.user_id, c.project_id, c.org_id, authz.uid()::text, authz.email()
  )
  from public.chats c
  where c.id = p_chat_id;
$$;

create or replace function authz.review_role(p_review_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select public.review_access_role(
    r.id, r.user_id, r.project_id, r.org_id, authz.uid()::text, authz.email()
  )
  from public.tabular_reviews r
  where r.id = p_review_id;
$$;

create or replace function authz.review_ids()
returns setof uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  return query
    select a.review_id
    from public.review_list_access(authz.uid()::text, authz.email(), null, null) a;
end;
$$;


-- The SQL twin of ensureDocAccess (src/lib/access.ts). A document in a
-- project or skill takes that container's role. A document in neither is its
-- uploader's alone (who must still belong to a team organization it sits in),
-- or readable through an opened private-content grant.
create or replace function authz.document_role(p_document_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when not public.org_is_active(d.org_id) then null
    when d.project_id is not null then (
      select public.project_access_role(
        p.id, p.user_id, p.org_id, authz.uid()::text, authz.email()
      )
      from public.projects p
      where p.id = d.project_id
    )
    when d.skill_id is not null then (
      select case
        -- A published skill runs in other members' assistants: only its
        -- creator and the organization's admins may change its files.
        when w.visibility = 'organization'
          and w.user_id is distinct from authz.uid()
          and not authz.is_org_admin(w.org_id)
          and public.skill_access_role(
            w.id, w.user_id, w.org_id, authz.uid()::text, authz.email()
          ) is not null
        then 'viewer'
        else public.skill_access_role(
          w.id, w.user_id, w.org_id, authz.uid()::text, authz.email()
        )
      end
      from public.skills w
      where w.id = d.skill_id
    )
    when d.user_id = authz.uid() and (
      not public.org_is_team(d.org_id)
      or authz.org_role(d.org_id) is not null
    ) then 'owner'
    when public.org_private_document_access(d.org_id, d.id, authz.uid()::text)
    then 'viewer'
    else null
  end
  from public.documents d
  where d.id = p_document_id;
$$;
grant execute on function
  authz.org_role(uuid),
  authz.org_ids(),
  authz.is_org_admin(uuid),
  authz.is_org_owner(uuid),
  authz.project_role(uuid),
  authz.skill_role(uuid),
  authz.skill_ids(),
  authz.chat_role(uuid),
  authz.review_role(uuid),
  authz.review_ids(),
  authz.document_role(uuid)
to authenticated, service_role;

notify pgrst, 'reload schema';
