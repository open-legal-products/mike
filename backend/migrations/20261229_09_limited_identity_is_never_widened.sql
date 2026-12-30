-- Migration date: 2026-12-29
--
-- A session that owes a sign-in rule is never anything but limited; and a
-- request's identity does not outlive a few minutes.
--
-- 20261229_06 gave a session that owes a sign-in rule a limited note, and
-- had each function such a session may still call trade it for a full one
-- while it ran: authz.enter_spared rewrote the note, authz.leave_spared wrote
-- it back. That left the trade to every exit of every such function. One
-- returned early without the second call (public.auth_session_identity, for
-- a session past the age its caller named), and the full note then stood for
-- the rest of the transaction: a session that owed its second factor, on the
-- login requests act on, read and wrote as its account.
--
-- Now nothing is traded, so there is nothing to give back. The note is
-- written once, by authz.begin_request, and by nothing else. A spared
-- function asks for the caller the way the two spared tables' policies
-- already do, authz.uid_in('<its own path>'), which answers a limited note
-- only for the path the note names. authz.uid() refuses a limited note
-- wherever it is asked, inside these functions too. enter_spared and
-- leave_spared are dropped.
--
-- The second part bounds what an open transaction is worth. The note names
-- its transaction, and a transaction can be kept open past the end of its
-- session: signed out, revoked or expired, the note went on being believed.
-- The backend's statements are each a transaction of their own, ended within
-- its statement timeout (a minute). A note is now refused once its
-- transaction is older than authz.identity_max_age(), five minutes. Nothing
-- is looked up for it.
--
-- Nothing changes through PostgREST or for a privileged login.

-- ---------------------------------------------------------------------------
-- 1. How long a note is believed
-- ---------------------------------------------------------------------------
create or replace function authz.identity_max_age()
returns interval
language sql
immutable
set search_path = ''
as $$
  select interval '5 minutes';
$$;

revoke all on function authz.identity_max_age() from public, anon, authenticated, service_role;

-- As 20261229_04 has it, and: no note older than identity_max_age().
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
  if clock_timestamp() > transaction_timestamp() + authz.identity_max_age() then
    return null;
  end if;
  return v_identity;
end;
$$;

revoke all on function authz.verified_identity() from public, anon;
grant execute on function authz.verified_identity() to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 2. The spared functions ask for their caller by their own name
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

create or replace function public.sync_own_profile_email()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := authz.uid();
begin
  if v_uid is null then
    raise exception 'sync_own_profile_email needs a signed-in caller'
      using errcode = '42501';
  end if;
  perform authz.sync_profile_email(v_uid);
end;
$$;

revoke all on function public.sync_own_profile_email() from public, anon;
grant execute on function public.sync_own_profile_email() to authenticated, service_role;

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

create or replace function public.reset_own_message_credits(p_user_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- authz.assert_actor, asked of the one identity this function may be
  -- called with.
  if not (authz.is_trusted_caller()
          or coalesce(p_user_id = authz.uid_in('/rpc/reset_own_message_credits'), false)) then
    raise exception 'caller is not the acting user' using errcode = '42501';
  end if;
  update public.user_profiles
     set message_credits_used = 0,
         credits_reset_date = now() + interval '30 days',
         updated_at = now()
   where user_id = p_user_id
     and credits_reset_date < now();
end;
$$;

revoke all on function public.reset_own_message_credits(uuid) from public, anon;
grant execute on function public.reset_own_message_credits(uuid) to authenticated, service_role;

-- With the registered limit in place of the caller's (20261229_08).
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

-- ---------------------------------------------------------------------------
-- 3. Nothing rewrites a note any more
-- ---------------------------------------------------------------------------
drop function if exists authz.enter_spared(text);
drop function if exists authz.leave_spared();

notify pgrst, 'reload schema';
