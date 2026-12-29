-- The `auth` schema for AUTH_DRIVER=builtin: what Better Auth
-- (https://better-auth.com) keeps for the backend, with no GoTrue. See
-- docs/plain-postgres.md, "Built-in sign-in".
--
-- Order on a new database: plain-postgres-prelude.sql with
-- `-v auth_driver=builtin`, then this file, then schema.sql, then
-- migrate.sh up. Run it with psql as the same role as those (DATABASE_URL).
-- Safe to run again, and an upgrade says when to: the backend refuses to start
-- against an older version of it.
--
-- The tables are Better Auth's core schema and those of its two-factor and
-- single sign-on plugins, under the names src/lib/auth/builtin/betterAuth.ts maps them to. Check both when
-- Better Auth is upgraded.
--
-- Who may do what:
--   * The role that runs this owns everything here. schema.sql's foreign keys,
--     triggers and security-definer functions on auth.users need exactly that.
--   * mike_auth, the API's login for signing in, reads and writes the rows of
--     these tables, and has nothing of Mike's own data. It cannot delete an
--     account, but for a sign-up nobody confirmed, and cannot say whose company
--     login is trusted (sso_providers): the owner does (npm run auth:admin).
--   * mike_accounts, the API's and the worker's, may only run the functions
--     that find an account, record that it asked to be deleted, and delete it,
--     and make the very first one.
--   * mike_app, everything else the backend does, may only ask the version.
--
-- A database belongs to one auth driver. This file refuses one that GoTrue has
-- set up, the prelude refuses the reverse, and the backend checks at startup.
\set ON_ERROR_STOP on

begin;
set local client_min_messages = warning;

do $$
begin
  if exists (select from pg_roles where rolname = 'supabase_admin') then
    raise exception 'this is a Supabase database: its accounts belong to Supabase Auth';
  end if;
  if current_user in ('mike_app', 'mike_auth', 'mike_accounts') then
    raise exception 'connect as the role that owns the schema, not as %', current_user;
  end if;
  if to_regclass('auth.builtin_auth') is null
     and exists (select from pg_class where relnamespace = to_regnamespace('auth')) then
    raise exception 'the auth schema of this database was set up by GoTrue: AUTH_DRIVER=builtin needs a database of its own';
  end if;
  if to_regclass('auth.refresh_tokens') is not null then
    raise exception 'the accounts in this database are from before Better Auth, and are not converted: start with a new database';
  end if;
  if (select count(*) from pg_roles where rolname in ('mike_app', 'mike_auth', 'mike_accounts')) < 3 then
    raise exception 'run plain-postgres-prelude.sql with -v auth_driver=builtin first';
  end if;
  if exists (select from pg_namespace where nspname = 'auth' and nspowner <> (select oid from pg_roles where rolname = current_user)) then
    raise exception 'the auth schema belongs to another role: run plain-postgres-prelude.sql with -v auth_driver=builtin, and this file, as the same role';
  end if;
end $$;

create schema if not exists auth;
revoke all on schema auth from public;

-- An older version's functions, which may take other arguments: replacing one
-- would leave it standing beside the new one, with its grants.
do $$
declare
  f regprocedure;
begin
  for f in
    select p.oid from pg_proc p
    where (p.pronamespace = 'public'::regnamespace and p.proname like 'builtin\_auth\_%')
       or (p.pronamespace = 'auth'::regnamespace and p.proname like 'builtin\_%')
  loop
    execute format('drop function %s cascade', f);
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

-- Marks the database as this driver's. One row.
create table if not exists auth.builtin_auth (
  singleton boolean primary key default true check (singleton),
  installed_at timestamptz not null default now()
);
insert into auth.builtin_auth default values on conflict do nothing;

create table if not exists auth.users (
  id uuid primary key default gen_random_uuid(),
  name text not null default '',
  -- GoTrue's type, which the definition of schema.sql's email trigger shows.
  email character varying not null unique check (email = lower(btrim(email))),
  email_verified boolean not null default false,
  image text,
  -- Always false: Mike decides itself when a code is needed (betterAuth.ts).
  two_factor_enabled boolean not null default false check (not two_factor_enabled),
  -- Somebody signed up with this address and nobody has shown yet that it is
  -- theirs, so the account is nobody's. Only such a one may go to whoever reads
  -- the mailbox, or give its address up. Every other account is somebody's,
  -- confirmed or not.
  pending_sign_up boolean not null default false check (not (pending_sign_up and email_verified)),
  -- The address waiting for its owner to open the link sent to it.
  pending_email character varying,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- GoTrue's names for what schema.sql and the migrations read. Kept by the
  -- triggers below, never written by the backend.
  encrypted_password text,
  email_confirmed_at timestamptz,
  raw_user_meta_data jsonb not null default '{}'::jsonb
);

-- One signed-in browser. Its row is what makes a token valid: every request
-- looks it up, so deleting it ends the session at once.
create table if not exists auth.sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  -- An HMAC of the token, keyed with a secret only the API has.
  token text not null unique,
  -- The same of the session it carries on from, after a new password or a code.
  -- That one is over; all this is for is that logging out with it, from a tab
  -- that had not heard, logs the browser out.
  previous_token text,
  expires_at timestamptz not null,
  ip_address text,
  user_agent text,
  -- aal2 once an authenticator's code was given in it.
  aal text not null default 'aal1' check (aal in ('aal1', 'aal2')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists sessions_user_id_idx on auth.sessions (user_id);
create index if not exists sessions_previous_token_idx on auth.sessions (previous_token) where previous_token is not null;
create index if not exists sessions_expires_at_idx on auth.sessions (expires_at);

-- How an account signs in: `credential` is its password, `google` a Google
-- account, and anything else the company login of that name in sso_providers.
create table if not exists auth.accounts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  account_id text not null,
  provider_id text not null,
  access_token text,
  refresh_token text,
  id_token text,
  access_token_expires_at timestamptz,
  refresh_token_expires_at timestamptz,
  scope text,
  password text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (provider_id, account_id)
);
create index if not exists accounts_user_id_idx on auth.accounts (user_id);

-- Company logins (SAML). Whoever can write here can sign in as anybody at the
-- domains it names, so only the owner does.
create table if not exists auth.sso_providers (
  id uuid primary key default gen_random_uuid(),
  provider_id text not null unique check (provider_id ~ '^[a-z0-9][a-z0-9-]*$' and provider_id not in ('credential', 'google')),
  -- Mike's own name (entity ID) at the identity provider.
  issuer text not null,
  -- Comma-separated, lower case.
  domain text not null check (domain <> '' and domain = lower(domain)),
  saml_config text,
  oidc_config text,
  domain_verified boolean not null default true,
  user_id uuid,
  organization_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- What works once: links that were mailed, a sign-in under way at Google or a
-- company login, the code it ends with, and the SAML answers already taken.
-- `identifier` is an HMAC, as above. Where it is for an account, `value` begins
-- with the account's id.
create table if not exists auth.verifications (
  id uuid primary key default gen_random_uuid(),
  identifier text not null unique,
  value text not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists verifications_value_idx on auth.verifications (value text_pattern_ops);
create index if not exists verifications_expires_at_idx on auth.verifications (expires_at);

create table if not exists auth.two_factors (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null unique references auth.users(id) on delete cascade,
  -- Both encrypted by the backend; the key is not in the database.
  secret text not null,
  backup_codes text not null,
  verified boolean not null default false,
  failed_verification_count integer not null default 0,
  locked_until timestamptz,
  friendly_name text not null default '',
  created_at timestamptz not null default now()
);

-- Codes that were accepted, so that none is accepted twice. Better Auth takes a
-- code for a minute and a half and does not remember it.
create table if not exists auth.used_totp_codes (
  two_factor_id uuid not null references auth.two_factors(id) on delete cascade,
  code text not null,
  used_at timestamptz not null default clock_timestamp(),
  primary key (two_factor_id, code)
);

-- The accounts that asked to be deleted, and the job that is to do it. The jobs
-- are rows mike_app may write, and the worker deletes accounts as a login that
-- mike_app is not: without this, whoever has mike_app's password could have it
-- delete anybody. No reference to auth.users: a job that has deleted the account
-- and is run again must still find its request.
create table if not exists auth.account_deletions (
  job_id uuid primary key,
  user_id uuid not null,
  requested_at timestamptz not null default now()
);
create index if not exists account_deletions_user_id_idx on auth.account_deletions (user_id);

-- ---------------------------------------------------------------------------
-- What follows from a change, whoever makes it: the API or the operator
-- ---------------------------------------------------------------------------

create or replace function auth.builtin_user_row()
returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'INSERT' and new.name <> '' then
    new.raw_user_meta_data := pg_catalog.jsonb_build_object('display_name', new.name) || new.raw_user_meta_data;
  end if;
  if tg_op = 'UPDATE' and new.email <> old.email and exists (select from auth.account_deletions d where d.user_id = new.id) then
    raise exception 'this account has asked to be deleted' using errcode = '55006';
  end if;
  -- What is shared with a confirmed address moves with it (handle_user_email_updated,
  -- in schema.sql). Moved to one nobody has checked, it would wait there for whoever has that.
  if tg_op = 'UPDATE' and new.email <> old.email and old.email_verified and not new.email_verified then
    raise exception 'a confirmed address is only replaced by a confirmed one' using errcode = '55000';
  end if;
  new.email_confirmed_at := case
    when not new.email_verified then null
    when tg_op = 'UPDATE' and old.email = new.email then coalesce(old.email_confirmed_at, pg_catalog.clock_timestamp())
    else pg_catalog.clock_timestamp() end;
  -- A link is for the address it was mailed to, and an operator who takes a
  -- confirmation back means the links that are out as well.
  if tg_op = 'UPDATE' and (new.email <> old.email or (old.email_verified and not new.email_verified)) then
    new.pending_email := null;
    delete from auth.verifications where value like old.id || '%';
  end if;
  return new;
end $$;
drop trigger if exists builtin_user_row on auth.users;
create trigger builtin_user_row before insert or update on auth.users
  for each row execute function auth.builtin_user_row();

-- A new password ends every session, and cancels every link and a change of
-- address that is waiting.
create or replace function auth.builtin_password_changed()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.provider_id <> 'credential' or (tg_op = 'UPDATE' and new.password is not distinct from old.password) then return new; end if;
  update auth.users set encrypted_password = case when new.password <> '' then 'set' end, pending_email = null where id = new.user_id;
  delete from auth.verifications where value like new.user_id || '%';
  delete from auth.sessions where user_id = new.user_id;
  return new;
end $$;
drop trigger if exists builtin_password_changed on auth.accounts;
create trigger builtin_password_changed after insert or update on auth.accounts
  for each row execute function auth.builtin_password_changed();

-- A company says who is at an address of its own. An account that moves to
-- another one is no longer the company's to open, whoever has the old address
-- next; at an address of the company's, it is found again by that. The API may
-- not delete these rows itself, so this acts as the owner.
create or replace function auth.builtin_address_changed()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  delete from auth.accounts where user_id = new.id and provider_id not in ('credential', 'google');
  return new;
end $$;
drop trigger if exists builtin_address_changed on auth.users;
create trigger builtin_address_changed after update of email on auth.users
  for each row when (new.email is distinct from old.email) execute function auth.builtin_address_changed();

-- The sessions an authenticator raised fall back with it.
create or replace function auth.builtin_two_factor_removed()
returns trigger language plpgsql set search_path = '' as $$
begin
  update auth.sessions set aal = 'aal1' where user_id = old.user_id and aal = 'aal2';
  return old;
end $$;
drop trigger if exists builtin_two_factor_removed on auth.two_factors;
create trigger builtin_two_factor_removed after delete on auth.two_factors
  for each row execute function auth.builtin_two_factor_removed();

-- ---------------------------------------------------------------------------
-- What the backend's logins may run
-- ---------------------------------------------------------------------------

-- Before Better Auth there were versions 1 to 6. 8 adds sso_providers and the
-- functions for the first account.
create or replace function public.builtin_auth_version()
returns integer language sql immutable security definer set search_path = '' as $$ select 8 $$;

-- A sign-up that nobody confirmed does not keep its address from somebody who
-- has it, or signing up with other people's addresses would.
create or replace function public.builtin_auth_release_address(p_email text)
returns void language sql security definer set search_path = '' as $$
  delete from auth.users where email = lower(btrim(p_email)) and pending_sign_up
$$;

create or replace function public.builtin_auth_get_user(p_user_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'id', u.id,
    'email', u.email,
    'email_confirmed_at', u.email_confirmed_at,
    'new_email', u.pending_email,
    'user_metadata', u.raw_user_meta_data,
    'app_metadata', jsonb_build_object('provider', coalesce((
      select case a.provider_id when 'credential' then 'email' else a.provider_id end
      from auth.accounts a where a.user_id = u.id order by a.created_at, a.id limit 1), 'email')),
    'created_at', u.created_at,
    'factors', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', f.id, 'friendly_name', f.friendly_name, 'factor_type', 'totp', 'created_at', f.created_at,
        'status', case when f.verified then 'verified' else 'unverified' end))
      from auth.two_factors f where f.user_id = u.id), '[]'::jsonb))
  from auth.users u where u.id = p_user_id
$$;

-- One account, or null while the deployment has none. A sign-up that nobody has
-- confirmed is nobody's, and does not keep the operator from setting up.
create or replace function public.builtin_auth_first_account()
returns uuid language sql stable security definer set search_path = '' as $$
  select id from auth.users where not pending_sign_up order by created_at limit 1
$$;

-- Make the first account of a deployment, confirmed (POST /auth/setup). Null
-- when there is one already: of two at once, one makes it.
create or replace function public.builtin_auth_create_first_account(p_email text, p_password_hash text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid;
begin
  if coalesce(p_password_hash, '') = '' then raise exception 'a password hash is required' using errcode = '22004'; end if;
  perform pg_advisory_xact_lock(hashtextextended('mike.builtin_auth.first_account', 0));
  if public.builtin_auth_first_account() is not null then return null; end if;
  perform public.builtin_auth_release_address(p_email);
  insert into auth.users (email, email_verified) values (lower(btrim(p_email)), true) returning id into v_id;
  insert into auth.accounts (user_id, account_id, provider_id, password) values (v_id, v_id::text, 'credential', p_password_hash);
  return v_id;
end $$;

-- Queue the account's deletion (request_account_deletion, in schema.sql, which
-- hands over its work and shuts it out) and record that it was asked for, in one
-- transaction. The API calls it for an account it has just authenticated. The
-- account's row is locked first, so that a change of address being confirmed at
-- the same time is over before this or refused after it. The job is given no
-- address: see builtin_auth_deletion_requested.
create or replace function public.builtin_auth_request_deletion(p_user_id uuid)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_job uuid;
begin
  perform from auth.users where id = p_user_id for no key update;
  v_job := public.request_account_deletion(p_user_id, null);
  delete from auth.account_deletions d
  where d.requested_at < clock_timestamp() - interval '90 days'
    and not exists (select from auth.users u where u.id = d.user_id);
  insert into auth.account_deletions (job_id, user_id) values (v_job, p_user_id)
  on conflict (job_id) do update set user_id = excluded.user_id, requested_at = clock_timestamp();
  return v_job;
end $$;

-- Null unless this job is that account's own request. Whoever does the job asks
-- before deleting anything, however often it has to try, and is told whose shares go as
-- well: `email` is the address the account has confirmed, as long as there is an
-- account. Once that is deleted the address can be somebody else's, whatever the
-- job's row says, and a job that is run again leaves what is shared with it.
create or replace function public.builtin_auth_deletion_requested(p_user_id uuid, p_job_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('email', (
    select u.email from auth.users u where u.id = d.user_id and u.email_confirmed_at is not null))
  from auth.account_deletions d where d.job_id = p_job_id and d.user_id = p_user_id
$$;

-- False when there is no such account (any more).
create or replace function public.builtin_auth_delete_user(p_user_id uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select from auth.users where id = p_user_id) then return false; end if;
  if not exists (select from auth.account_deletions where user_id = p_user_id) then
    raise exception 'this account has not asked to be deleted' using errcode = '42501';
  end if;
  delete from auth.users where id = p_user_id;
  return true;
end $$;

-- ---------------------------------------------------------------------------
-- Privileges
-- ---------------------------------------------------------------------------
-- The prelude's default privileges give service_role, and through it mike_app,
-- EXECUTE on every new function in public. Take that back from all of these,
-- then give each login what is its job. The backend checks at startup that this
-- is what they have (src/lib/db/postgres/role.ts).
revoke all on all tables in schema auth from public, anon, authenticated, service_role, mike_app, mike_auth, mike_accounts;
revoke all on schema auth from public, anon, authenticated, service_role, mike_app, mike_auth, mike_accounts;
do $$
declare
  f regprocedure;
begin
  for f in
    select p.oid from pg_proc p
    where (p.pronamespace = 'public'::regnamespace and p.proname like 'builtin\_auth\_%')
       or (p.pronamespace = 'auth'::regnamespace and p.proname like 'builtin\_%')
  loop
    execute format('revoke all on function %s from public, anon, authenticated, service_role, mike_app, mike_auth, mike_accounts', f);
  end loop;
end $$;

grant execute on function public.builtin_auth_version() to mike_app, mike_auth, mike_accounts;
grant execute on function public.builtin_auth_get_user(uuid), public.builtin_auth_request_deletion(uuid),
  public.builtin_auth_deletion_requested(uuid, uuid), public.builtin_auth_delete_user(uuid),
  public.builtin_auth_first_account(), public.builtin_auth_create_first_account(text, text) to mike_accounts;

grant usage on schema auth to mike_auth;
grant execute on function public.builtin_auth_release_address(text) to mike_auth;
grant select, insert, update on auth.users, auth.accounts to mike_auth;
grant select, insert, update, delete on auth.sessions, auth.verifications, auth.two_factors, auth.used_totp_codes to mike_auth;
grant select on auth.sso_providers to mike_auth;
-- Better Auth holds a company login's row while it links an account to it, by
-- writing it its own name.
grant update (provider_id) on auth.sso_providers to mike_auth;
-- For the trigger on auth.users.
grant select on auth.account_deletions to mike_auth;

commit;
