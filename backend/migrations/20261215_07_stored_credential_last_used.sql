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
-- Safe to re-run: `add column if not exists` is a no-op the second time.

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
