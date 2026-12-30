-- Migration date: 2026-12-16

-- Foundation for running user requests as the signed-in user instead of with
-- the secret key.
--
-- Nothing in this file opens a table. It adds:
--
--   1. The `authz` schema: identity helpers (who is calling, is the caller the
--      backend's own privileged path) and the assertions guarded functions use.
--   2. A request gate. PostgREST runs authz.check_request() before every
--      request. A signed-in user's request passes only when it carries the
--      backend's gate header, so a user cannot reach the data API directly
--      with their own token even once later migrations add policies. Until a
--      gate key is registered every such request is refused, which is what
--      the absence of policies meant before.
--
-- `authz` is not an exposed API schema: its functions are reachable from
-- policies and from other functions, never as /rpc endpoints.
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
language sql
stable
set search_path = ''
as $$
  select coalesce(nullif(current_setting('role', true), ''), 'none');
$$;

-- True for the backend's privileged path: the secret key (service_role) or a
-- direct database session. False for anything that arrived through PostgREST
-- as a signed-in or anonymous user. Unknown combinations are not trusted.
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
    else session_user <> 'authenticator'
  end;
$$;

-- The signed-in user's id, or null.
-- Read from the request's verified token claims, as Supabase's auth.uid()
-- does, without touching the auth schema: the API roles are not granted that
-- schema on every stack (the desktop app's local database, for one), and
-- this runs for the secret key as well.
create or replace function authz.uid()
returns uuid
language sql
stable
set search_path = ''
as $$
  select coalesce(
    nullif(current_setting('request.jwt.claim.sub', true), ''),
    nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub'
  )::uuid;
$$;

-- The signed-in user's confirmed email address, lowercased, or '' when the
-- account has not confirmed one. This is the only address grants and
-- invitations are matched against: it is read from auth.users, never from a
-- column or a parameter the user can write.
create or replace function authz.email()
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(
    (
      select lower(u.email)
      from auth.users u
      where u.id = authz.uid()
        and u.email is not null
        and u.email_confirmed_at is not null
    ),
    ''
  );
$$;

-- ---------------------------------------------------------------------------
-- Guards for functions that take the acting user as a parameter
-- ---------------------------------------------------------------------------
--
-- Most of the schema's functions were written for the secret key and trust
-- p_user_id / p_user_email. A function that becomes callable by signed-in
-- users must first bind those parameters to the caller. The trusted path
-- (worker, migrations) passes unchanged.

create or replace function authz.actor_is(p_user_id uuid)
returns boolean
language sql
stable
set search_path = ''
as $$
  -- Never null: with no signed-in user the comparison is unknown, and a guard
  -- that reads `if not actor_is(...)` would let an unknown pass.
  select authz.is_trusted_caller()
    or coalesce(p_user_id = authz.uid(), false);
$$;

create or replace function authz.actor_is(p_user_id text)
returns boolean
language sql
stable
set search_path = ''
as $$
  select authz.is_trusted_caller()
    or coalesce(p_user_id = authz.uid()::text, false);
$$;

-- An empty address is accepted: it matches no grant, which is how the backend
-- represents an account whose address is not confirmed.
create or replace function authz.actor_email_is(p_user_email text)
returns boolean
language sql
stable
set search_path = ''
as $$
  select authz.is_trusted_caller()
    or coalesce(p_user_email, '') = ''
    or lower(p_user_email) = authz.email();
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

-- For functions only the worker or a deployment step may call.
create or replace function authz.assert_trusted()
returns void
language plpgsql
stable
set search_path = ''
as $$
begin
  if not authz.is_trusted_caller() then
    raise exception 'this function is not available to user requests'
      using errcode = '42501';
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
  authz.assert_trusted(),
  authz.role_rank(text),
  authz.role_at_least(text, text)
to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Request gate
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

revoke all on function authz.register_gate_key(text, text) from public, anon, authenticated, service_role;
revoke all on function authz.revoke_gate_keys(text) from public, anon, authenticated, service_role;

-- Runs before every PostgREST request (see pgrst.db_pre_request below).
--
--   service_role   passes: the worker and the backend's privileged path.
--   authenticated  passes only with a registered gate secret in the
--                  x-mike-backend header, which the browser never has.
--   anon           refused: nothing in Mike reads the database anonymously.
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
    if v_secret is not null and exists (
      select 1
      from authz.gate_keys g
      where g.key_sha256 = encode(sha256(convert_to(v_secret, 'UTF8')), 'hex')
    ) then
      return;
    end if;
  end if;

  raise exception 'direct access to the database API is not allowed'
    using errcode = '42501';
end;
$$;

revoke all on function authz.check_request() from public;
grant execute on function authz.check_request() to anon, authenticated, service_role;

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
notify pgrst, 'reload schema';
