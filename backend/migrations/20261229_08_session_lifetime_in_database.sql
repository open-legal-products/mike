-- Migration date: 2026-12-29
--
-- How old a session may get is the database's to say.
--
-- The built-in sign-in ends a session AUTH_SESSION_MAX_DAYS after it began,
-- however much it is used. Where requests act as their user the backend
-- passed that number to public.auth_session_identity on each request, and
-- the function believed it: a caller that passed nothing, on the login
-- requests act on, kept a session alive for as long as it liked, and
-- authz.begin_request never asked how old a session was at all.
--
-- The number now lives beside the secret sessions are sealed with, which
-- only the schema's owner writes: `migrate.sh session-secret` registers both.
-- begin_request finds no session older than it, and auth_session_identity
-- (20261229_09) takes its argument only as a wish for less. Thirty days, the
-- backend's own default, until another number is registered.
--
-- Nothing changes through PostgREST, for a privileged login, or for Supabase
-- Auth, which ends its own sessions.

-- ---------------------------------------------------------------------------
-- 1. The number, and who sets it
-- ---------------------------------------------------------------------------
alter table authz.session_secrets
  add column if not exists max_seconds integer not null default 2592000;

alter table authz.session_secrets drop constraint if exists session_secrets_max_seconds_check;
alter table authz.session_secrets
  add constraint session_secrets_max_seconds_check check (max_seconds between 86400 and 863913600);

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
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((select k.max_seconds from authz.session_secrets k), 2592000);
$$;

revoke all on function authz.session_max_seconds() from public, anon;
grant execute on function authz.session_max_seconds() to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 2. begin_request finds no session older than that
-- ---------------------------------------------------------------------------
-- As 20261229_06 has it, but for the one condition.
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

notify pgrst, 'reload schema';
