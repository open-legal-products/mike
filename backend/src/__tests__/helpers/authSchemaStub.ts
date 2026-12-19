/**
 * The parts of Supabase Auth's schema that schema.sql reads, for the
 * *.postgres.test.ts suites, which load schema.sql into a bare database
 * rather than a Supabase stack. Each suite first creates its own auth.users;
 * this adds what the request gate and the sign-in checks need (the user's
 * confirmation time, sessions, MFA factors and the token claims), and leaves
 * anything a suite already defined as it is.
 */
export const AUTH_SCHEMA_STUB = `
create schema if not exists auth;
create table if not exists auth.users (id uuid primary key, email text);
alter table auth.users
  add column if not exists email_confirmed_at timestamptz,
  add column if not exists encrypted_password text,
  add column if not exists raw_user_meta_data jsonb default '{}',
  add column if not exists created_at timestamptz default now();
create table if not exists auth.sessions (
  id uuid primary key,
  user_id uuid not null,
  created_at timestamptz default now(),
  not_after timestamptz
);
create table if not exists auth.mfa_factors (
  id uuid primary key,
  user_id uuid not null,
  factor_type text,
  status text
);
create or replace function auth.jwt() returns jsonb
language sql stable
as $$
  select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb
$$;
create or replace function auth.uid() returns uuid
language sql stable
as $$
  select nullif(auth.jwt() ->> 'sub', '')::uuid
$$;
`;
