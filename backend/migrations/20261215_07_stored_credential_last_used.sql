-- Migration date: 2026-12-15
-- When each stored third-party credential was last used, so one nobody uses
-- can be deleted (STORED_CREDENTIAL_MAX_IDLE_DAYS, off unless set; see
-- backend/src/lib/storedCredentials.ts).
--
-- The backend writes last_used_at when it uses the credential to call the
-- third party, at most once an hour per credential. A remote MCP connector's
-- OAuth tokens (user_mcp_oauth_tokens) are tracked on their connector: they
-- belong to it and are deleted with it.
--
-- `default now()` is evaluated once, when the column is added, and stored as
-- the value existing rows read: Postgres does not rewrite the table. A
-- credential stored before this migration therefore counts as idle from the
-- moment tracking began on this database, never from earlier, however late a
-- deployment applies it. A new row starts its idle clock when it is stored.
--
-- A credential is idle only when its last change is old too. Every table
-- here already has updated_at except user_google_workspace_tokens, which
-- gets one: the backend sets it when Gmail or Calendar settings change, and
-- complete_google_workspace_oauth sets it on a reconnect, which replaces the
-- grant on the existing row and would otherwise leave an old last_used_at on
-- a connection made a minute ago.
--
-- A disabled provider key (enabled = false) is its owner's "off" switch for
-- the provider: while the row exists the deployment's own key is not used for
-- them either. Deleting an idle one would turn the provider back on, so the
-- cleanup erases its secret and keeps the row, which the key columns must
-- allow. An enabled row always has a key.
--
-- Safe to re-run: `add column if not exists` and `drop not null` are no-ops
-- the second time, the check constraints are dropped before they are added,
-- and the function is replaced with the same definition.

alter table public.user_api_keys
  add column if not exists last_used_at timestamptz default now();
alter table public.org_api_keys
  add column if not exists last_used_at timestamptz default now();
alter table public.user_courtlistener_connections
  add column if not exists last_used_at timestamptz default now();
alter table public.user_mcp_connectors
  add column if not exists last_used_at timestamptz default now();
alter table public.user_google_drive_tokens
  add column if not exists last_used_at timestamptz default now();
alter table public.user_google_workspace_tokens
  add column if not exists last_used_at timestamptz default now();

alter table public.user_api_keys
  alter column encrypted_key drop not null,
  alter column iv drop not null,
  alter column auth_tag drop not null;
alter table public.org_api_keys
  alter column encrypted_key drop not null,
  alter column iv drop not null,
  alter column auth_tag drop not null;
alter table public.user_api_keys drop constraint if exists user_api_keys_enabled_has_key;
alter table public.user_api_keys add constraint user_api_keys_enabled_has_key
  check (not enabled or (encrypted_key is not null and iv is not null and auth_tag is not null));
alter table public.org_api_keys drop constraint if exists org_api_keys_enabled_has_key;
alter table public.org_api_keys add constraint org_api_keys_enabled_has_key
  check (not enabled or (encrypted_key is not null and iv is not null and auth_tag is not null));

alter table public.user_google_workspace_tokens
  add column if not exists updated_at timestamptz not null default now();

-- Unchanged from 20261022_01_workspace_connectors.sql except for the last
-- assignment, `updated_at = now()`. `create or replace` keeps its grants.
create or replace function public.complete_google_workspace_oauth(p_state_hash text, p_provider text, p_tokens jsonb)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_state public.google_workspace_oauth_states;
begin
  select * into v_state from public.google_workspace_oauth_states where state_hash = p_state_hash and provider = p_provider;
  if not found then return false; end if;
  perform 1 from auth.users where id = v_state.user_id for update;
  if not found then return false; end if;
  delete from public.google_workspace_oauth_states where state_hash = p_state_hash and provider = p_provider and expires_at > now() returning * into v_state;
  if not found then return false; end if;
  insert into public.user_google_workspace_tokens(user_id, org_id, provider, account_email, account_id, encrypted_access_token, access_token_iv, access_token_tag, encrypted_refresh_token, refresh_token_iv, refresh_token_tag, scope, expires_at, write_enabled)
  values (v_state.user_id, v_state.org_id, p_provider, p_tokens->>'account_email', p_tokens->>'account_id', p_tokens->>'encrypted_access_token', p_tokens->>'access_token_iv', p_tokens->>'access_token_tag', p_tokens->>'encrypted_refresh_token', p_tokens->>'refresh_token_iv', p_tokens->>'refresh_token_tag', p_tokens->>'scope', (p_tokens->>'expires_at')::timestamptz, coalesce((p_tokens->>'write_enabled')::boolean, false))
  on conflict (user_id, org_id, provider) do update set
    grant_id = gen_random_uuid(), account_email = excluded.account_email, account_id = excluded.account_id, encrypted_access_token = excluded.encrypted_access_token,
    access_token_iv = excluded.access_token_iv, access_token_tag = excluded.access_token_tag,
    encrypted_refresh_token = excluded.encrypted_refresh_token, refresh_token_iv = excluded.refresh_token_iv, refresh_token_tag = excluded.refresh_token_tag,
    scope = excluded.scope, expires_at = excluded.expires_at, write_enabled = excluded.write_enabled,
    updated_at = now();
  return true;
end;
$$;
