-- Migration date: 2026-12-29

-- Connectors and integrations as the signed-in user: remote MCP connectors,
-- Google Drive, Gmail and Google Calendar.
--
-- Every table here holds, or controls the use of, a person's third-party
-- credentials. Connections are private to their person in every workspace
-- (lib/connectorOwner.ts): nobody else, an organization's owners and admins
-- included, may see or use them. A connection filed under an organization is
-- usable only while its person is a member of that live organization.
--
--   user_mcp_connectors          open: the person's own rows, in a workspace
--                                they still belong to. Column grants keep
--                                id, owner, workspace and created_at out of
--                                reach; updated_at and last_used_at cannot be
--                                moved into the future.
--   user_mcp_connector_tools     open for reading and for switching a tool on
--                                or off; the tool cache itself is written only
--                                by public.sync_user_mcp_connector_tools.
--   user_mcp_tool_audit_logs     read own rows; written only by
--                                public.record_user_mcp_tool_call, never
--                                changed or deleted by a user.
--   user_mcp_oauth_tokens,
--   user_mcp_oauth_states,
--   user_google_drive_tokens,
--   user_google_workspace_tokens,
--   google_workspace_oauth_states closed: no grant to authenticated. Narrow
--                                security-definer functions below read and
--                                write the caller's own rows only.
--
-- Depends on 20261229_11_authz_request_identity.sql.
-- Safe to re-run.

-- ---------------------------------------------------------------------------
-- Verdict helpers (about the caller only)
-- ---------------------------------------------------------------------------

-- A connection's workspace is usable by the caller: Personal (null) or a live
-- organization the caller belongs to.
create or replace function authz.connector_workspace_ok(p_org_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select p_org_id is null or authz.org_role(p_org_id) is not null;
$$;

-- The caller's own MCP connectors in workspaces they can still use. Set-based,
-- for policies: connector_id in (select authz.mcp_connector_ids()).
create or replace function authz.mcp_connector_ids()
returns setof uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  return query
    select c.id
    from public.user_mcp_connectors c
    where c.user_id = authz.uid()
      and (c.org_id is null or c.org_id in (select authz.org_ids()));
end;
$$;

grant execute on function
  authz.connector_workspace_ok(uuid),
  authz.mcp_connector_ids()
to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- user_mcp_connectors: open, owner only
-- ---------------------------------------------------------------------------

alter table public.user_mcp_connectors enable row level security;

revoke all on public.user_mcp_connectors from anon, authenticated;
revoke all on public.user_mcp_connectors from public;

grant select on public.user_mcp_connectors to authenticated;

-- What createUserMcpConnector sends. id, created_at, updated_at and
-- last_used_at take their defaults; require_write_approval and read_only
-- start at their safe defaults (approval on, writes allowed).
grant insert (
  user_id, org_id, name, transport, server_url, auth_type, enabled,
  tool_policy, encrypted_auth_config, auth_config_iv, auth_config_tag
) on public.user_mcp_connectors to authenticated;

-- Never user_id, org_id, id, created_at or tool_policy: a connector cannot
-- change hands or workspace.
grant update (
  name, server_url, auth_type, enabled, require_write_approval, read_only,
  encrypted_auth_config, auth_config_iv, auth_config_tag,
  updated_at, last_used_at
) on public.user_mcp_connectors to authenticated;
grant delete on public.user_mcp_connectors to authenticated;

drop policy if exists user_mcp_connectors_select_owner on public.user_mcp_connectors;

create policy user_mcp_connectors_select_owner on public.user_mcp_connectors
  for select to authenticated
  using (
    user_id = (select authz.uid())
    and (org_id is null or org_id in (select authz.org_ids()))
  );

drop policy if exists user_mcp_connectors_insert_owner on public.user_mcp_connectors;

create policy user_mcp_connectors_insert_owner on public.user_mcp_connectors
  for insert to authenticated
  with check (
    user_id = (select authz.uid())
    and (org_id is null or org_id in (select authz.org_ids()))
  );

-- The idle cleanup (lib/storedCredentials.ts) deletes a credential whose
-- updated_at and last_used_at are both old; neither may be set ahead of now.
drop policy if exists user_mcp_connectors_update_owner on public.user_mcp_connectors;

create policy user_mcp_connectors_update_owner on public.user_mcp_connectors
  for update to authenticated
  using (
    user_id = (select authz.uid())
    and (org_id is null or org_id in (select authz.org_ids()))
  )
  with check (
    user_id = (select authz.uid())
    and (org_id is null or org_id in (select authz.org_ids()))
    and updated_at <= now() + interval '5 minutes'
    and (last_used_at is null or last_used_at <= now() + interval '5 minutes')
  );

drop policy if exists user_mcp_connectors_delete_owner on public.user_mcp_connectors;

create policy user_mcp_connectors_delete_owner on public.user_mcp_connectors
  for delete to authenticated
  using (
    user_id = (select authz.uid())
    and (org_id is null or org_id in (select authz.org_ids()))
  );

-- ---------------------------------------------------------------------------
-- user_mcp_connector_tools: read, and the per-tool on/off switch
-- ---------------------------------------------------------------------------

alter table public.user_mcp_connector_tools enable row level security;

revoke all on public.user_mcp_connector_tools from anon, authenticated;
revoke all on public.user_mcp_connector_tools from public;

grant select on public.user_mcp_connector_tools to authenticated;

-- requires_confirmation, annotations and the names come from the server's
-- tool list (sync_user_mcp_connector_tools), never from a direct write.
grant update (enabled, updated_at) on public.user_mcp_connector_tools to authenticated;

drop policy if exists user_mcp_connector_tools_select_owner on public.user_mcp_connector_tools;

create policy user_mcp_connector_tools_select_owner on public.user_mcp_connector_tools
  for select to authenticated
  using (connector_id in (select authz.mcp_connector_ids()));

drop policy if exists user_mcp_connector_tools_update_owner on public.user_mcp_connector_tools;

create policy user_mcp_connector_tools_update_owner on public.user_mcp_connector_tools
  for update to authenticated
  using (connector_id in (select authz.mcp_connector_ids()))
  with check (
    connector_id in (select authz.mcp_connector_ids())
    and updated_at <= now() + interval '5 minutes'
  );

-- ---------------------------------------------------------------------------
-- user_mcp_tool_audit_logs: insert-only ledger, readable by its person
-- ---------------------------------------------------------------------------

alter table public.user_mcp_tool_audit_logs enable row level security;

revoke all on public.user_mcp_tool_audit_logs from anon, authenticated;
revoke all on public.user_mcp_tool_audit_logs from public;

grant select on public.user_mcp_tool_audit_logs to authenticated;

drop policy if exists user_mcp_tool_audit_logs_select_owner on public.user_mcp_tool_audit_logs;

create policy user_mcp_tool_audit_logs_select_owner on public.user_mcp_tool_audit_logs
  for select to authenticated
  using (user_id = (select authz.uid()));

-- ---------------------------------------------------------------------------
-- Closed tables
-- ---------------------------------------------------------------------------

alter table public.user_mcp_oauth_tokens enable row level security;
alter table public.user_mcp_oauth_states enable row level security;
alter table public.user_google_drive_tokens enable row level security;
alter table public.user_google_workspace_tokens enable row level security;
alter table public.google_workspace_oauth_states enable row level security;

revoke all on public.user_mcp_oauth_tokens from public, anon, authenticated;
revoke all on public.user_mcp_oauth_states from public, anon, authenticated;
revoke all on public.user_google_drive_tokens from public, anon, authenticated;
revoke all on public.user_google_workspace_tokens from public, anon, authenticated;
revoke all on public.google_workspace_oauth_states from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- MCP tool cache and audit
-- ---------------------------------------------------------------------------

-- Replace a connector's cached tool list with the server's current one:
-- upsert each tool by name (keeping its on/off switch) and drop the rest.
-- p_tools is a JSON array of objects with tool_name, openai_tool_name, title,
-- description, input_schema, output_schema, annotations,
-- requires_confirmation and last_seen_at.
create or replace function public.sync_user_mcp_connector_tools(
  p_user_id uuid,
  p_connector_id uuid,
  p_tools jsonb
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_suffix text := '_' || left(replace(p_connector_id::text, '-', ''), 8);
begin
  perform authz.assert_actor(p_user_id);
  if not exists (
    select 1 from public.user_mcp_connectors c
    where c.id = p_connector_id
      and c.user_id = p_user_id
      and (authz.is_trusted_caller() or authz.connector_workspace_ok(c.org_id))
  ) then
    raise exception 'connector not found' using errcode = '42501';
  end if;
  if jsonb_typeof(coalesce(p_tools, '[]'::jsonb)) <> 'array' then
    raise exception 'p_tools must be a JSON array' using errcode = '22023';
  end if;
  -- A tool's model-facing name carries its connector's id, so a user cannot
  -- claim a name another person's connector will need.
  if not authz.is_trusted_caller() and exists (
    select 1 from jsonb_array_elements(coalesce(p_tools, '[]'::jsonb)) e
    where right(coalesce(e->>'openai_tool_name', ''), 9) <> v_suffix
  ) then
    raise exception 'tool names must belong to their connector' using errcode = '22023';
  end if;

  -- Stale tools go first: a renamed tool may take over the model-facing name
  -- of one the server dropped, and that name is unique.
  delete from public.user_mcp_connector_tools t
  where t.connector_id = p_connector_id
    and t.tool_name not in (
      select e->>'tool_name'
      from jsonb_array_elements(coalesce(p_tools, '[]'::jsonb)) e
      where e->>'tool_name' is not null
    );

  insert into public.user_mcp_connector_tools (
    connector_id, tool_name, openai_tool_name, title, description,
    input_schema, output_schema, annotations, requires_confirmation, last_seen_at
  )
  select
    p_connector_id, x.tool_name, x.openai_tool_name, x.title, x.description,
    coalesce(x.input_schema, '{"type": "object", "properties": {}}'::jsonb),
    x.output_schema,
    coalesce(x.annotations, '{}'::jsonb),
    coalesce(x.requires_confirmation, false),
    coalesce(x.last_seen_at, now())
  from jsonb_to_recordset(coalesce(p_tools, '[]'::jsonb)) as x(
    tool_name text, openai_tool_name text, title text, description text,
    input_schema jsonb, output_schema jsonb, annotations jsonb,
    requires_confirmation boolean, last_seen_at timestamptz
  )
  on conflict (connector_id, tool_name) do update set
    openai_tool_name = excluded.openai_tool_name,
    title = excluded.title,
    description = excluded.description,
    input_schema = excluded.input_schema,
    output_schema = excluded.output_schema,
    annotations = excluded.annotations,
    requires_confirmation = excluded.requires_confirmation,
    last_seen_at = excluded.last_seen_at;
end;
$$;

-- Record one tool call. The row is the caller's: user_id is the acting user,
-- the connector must be theirs, and a tool id that is not that connector's
-- (or no longer exists) is recorded as null.
create or replace function public.record_user_mcp_tool_call(
  p_user_id uuid,
  p_connector_id uuid,
  p_tool_id uuid,
  p_tool_name text,
  p_openai_tool_name text,
  p_status text,
  p_error_message text,
  p_duration_ms integer,
  p_result_size_chars integer
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform authz.assert_actor(p_user_id);
  if not exists (
    select 1 from public.user_mcp_connectors c
    where c.id = p_connector_id
      and c.user_id = p_user_id
      and (authz.is_trusted_caller() or authz.connector_workspace_ok(c.org_id))
  ) then
    raise exception 'connector not found' using errcode = '42501';
  end if;
  insert into public.user_mcp_tool_audit_logs (
    user_id, connector_id, tool_id, tool_name, openai_tool_name, status,
    error_message, duration_ms, result_size_chars
  ) values (
    p_user_id,
    p_connector_id,
    (
      select t.id from public.user_mcp_connector_tools t
      where t.id = p_tool_id and t.connector_id = p_connector_id
    ),
    p_tool_name,
    p_openai_tool_name,
    p_status,
    p_error_message,
    greatest(coalesce(p_duration_ms, 0), 0),
    greatest(coalesce(p_result_size_chars, 0), 0)
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- MCP OAuth tokens
-- ---------------------------------------------------------------------------
--
-- Keyed by connector. The caller must own the connector (in a workspace they
-- can use); the worker's trusted path reaches any connector, which the
-- background refresh (mcp.refresh_token) needs.

create or replace function public.user_mcp_oauth_tokens_for(p_connector_ids uuid[])
returns setof public.user_mcp_oauth_tokens
language sql
stable
security definer
set search_path = ''
as $$
  select t.*
  from public.user_mcp_oauth_tokens t
  where t.connector_id = any(p_connector_ids)
    and (
      authz.is_trusted_caller()
      or t.connector_id in (select authz.mcp_connector_ids())
    );
$$;

-- Create or change the connector's token row. Only the keys present in
-- p_values change (a JSON null clears a column); p_new_grant starts a new
-- grant id, which invalidates pending write approvals.
create or replace function public.save_user_mcp_oauth_token(
  p_connector_id uuid,
  p_values jsonb,
  p_new_grant boolean default false
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_values jsonb := coalesce(p_values, '{}'::jsonb);
  v_unknown text;
begin
  if p_connector_id is null then
    raise exception 'connector id is required' using errcode = '22004';
  end if;
  if not authz.is_trusted_caller()
     and p_connector_id not in (select authz.mcp_connector_ids()) then
    raise exception 'connector not found' using errcode = '42501';
  end if;
  if jsonb_typeof(v_values) <> 'object' then
    raise exception 'p_values must be a JSON object' using errcode = '22023';
  end if;
  select string_agg(k, ', ') into v_unknown
  from jsonb_object_keys(v_values) k
  where k not in (
    'encrypted_access_token', 'access_token_iv', 'access_token_tag',
    'encrypted_refresh_token', 'refresh_token_iv', 'refresh_token_tag',
    'token_type', 'scope', 'expires_at', 'authorization_server',
    'token_endpoint', 'client_id', 'encrypted_client_secret',
    'client_secret_iv', 'client_secret_tag', 'resource'
  );
  if v_unknown is not null then
    raise exception 'unknown token fields: %', v_unknown using errcode = '22023';
  end if;

  insert into public.user_mcp_oauth_tokens (connector_id)
  values (p_connector_id)
  on conflict (connector_id) do nothing;

  update public.user_mcp_oauth_tokens t set
    grant_id = case when coalesce(p_new_grant, false) then gen_random_uuid() else t.grant_id end,
    encrypted_access_token = case when v_values ? 'encrypted_access_token' then v_values->>'encrypted_access_token' else t.encrypted_access_token end,
    access_token_iv = case when v_values ? 'access_token_iv' then v_values->>'access_token_iv' else t.access_token_iv end,
    access_token_tag = case when v_values ? 'access_token_tag' then v_values->>'access_token_tag' else t.access_token_tag end,
    encrypted_refresh_token = case when v_values ? 'encrypted_refresh_token' then v_values->>'encrypted_refresh_token' else t.encrypted_refresh_token end,
    refresh_token_iv = case when v_values ? 'refresh_token_iv' then v_values->>'refresh_token_iv' else t.refresh_token_iv end,
    refresh_token_tag = case when v_values ? 'refresh_token_tag' then v_values->>'refresh_token_tag' else t.refresh_token_tag end,
    token_type = case when v_values ? 'token_type' then v_values->>'token_type' else t.token_type end,
    scope = case when v_values ? 'scope' then v_values->>'scope' else t.scope end,
    expires_at = case when v_values ? 'expires_at' then (v_values->>'expires_at')::timestamptz else t.expires_at end,
    authorization_server = case when v_values ? 'authorization_server' then v_values->>'authorization_server' else t.authorization_server end,
    token_endpoint = case when v_values ? 'token_endpoint' then v_values->>'token_endpoint' else t.token_endpoint end,
    client_id = case when v_values ? 'client_id' then v_values->>'client_id' else t.client_id end,
    encrypted_client_secret = case when v_values ? 'encrypted_client_secret' then v_values->>'encrypted_client_secret' else t.encrypted_client_secret end,
    client_secret_iv = case when v_values ? 'client_secret_iv' then v_values->>'client_secret_iv' else t.client_secret_iv end,
    client_secret_tag = case when v_values ? 'client_secret_tag' then v_values->>'client_secret_tag' else t.client_secret_tag end,
    resource = case when v_values ? 'resource' then v_values->>'resource' else t.resource end,
    updated_at = now()
  where t.connector_id = p_connector_id;
end;
$$;

create or replace function public.delete_user_mcp_oauth_token(p_connector_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not authz.is_trusted_caller()
     and p_connector_id not in (select authz.mcp_connector_ids()) then
    raise exception 'connector not found' using errcode = '42501';
  end if;
  delete from public.user_mcp_oauth_tokens where connector_id = p_connector_id;
end;
$$;

-- ---------------------------------------------------------------------------
-- MCP OAuth states (a pending sign-in, bound to the person who started it)
-- ---------------------------------------------------------------------------

create or replace function public.create_user_mcp_oauth_state(
  p_user_id uuid,
  p_connector_id uuid,
  p_state_hash text,
  p_encrypted_state_config text,
  p_state_config_iv text,
  p_state_config_tag text,
  p_expires_at timestamptz
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform authz.assert_actor(p_user_id);
  if not exists (
    select 1 from public.user_mcp_connectors c
    where c.id = p_connector_id
      and c.user_id = p_user_id
      and (authz.is_trusted_caller() or authz.connector_workspace_ok(c.org_id))
  ) then
    raise exception 'connector not found' using errcode = '42501';
  end if;
  if not authz.is_trusted_caller()
     and (p_expires_at is null or p_expires_at > now() + interval '1 hour') then
    raise exception 'a sign-in may stay pending for at most an hour' using errcode = '22023';
  end if;
  delete from public.user_mcp_oauth_states
  where state_hash = p_state_hash and user_id = p_user_id;
  insert into public.user_mcp_oauth_states (
    user_id, connector_id, state_hash, encrypted_state_config,
    state_config_iv, state_config_tag, expires_at
  ) values (
    p_user_id, p_connector_id, p_state_hash, p_encrypted_state_config,
    p_state_config_iv, p_state_config_tag, p_expires_at
  );
end;
$$;

-- The caller's own unexpired pending sign-in for this state, or nothing.
create or replace function public.user_mcp_oauth_state(
  p_user_id uuid,
  p_state_hash text
)
returns table (
  id uuid,
  user_id uuid,
  connector_id uuid,
  encrypted_state_config text,
  state_config_iv text,
  state_config_tag text,
  expires_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform authz.assert_actor(p_user_id);
  return query
  select s.id, s.user_id, s.connector_id, s.encrypted_state_config,
         s.state_config_iv, s.state_config_tag, s.expires_at
  from public.user_mcp_oauth_states s
  where s.state_hash = p_state_hash
    and s.user_id = p_user_id
    and s.expires_at > now();
end;
$$;

create or replace function public.delete_user_mcp_oauth_state(
  p_user_id uuid,
  p_state_hash text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform authz.assert_actor(p_user_id);
  delete from public.user_mcp_oauth_states
  where state_hash = p_state_hash and user_id = p_user_id;
end;
$$;

-- ---------------------------------------------------------------------------
-- Google Drive grant (one per person per workspace)
-- ---------------------------------------------------------------------------

-- The person's grant row, ciphertext included, for the person alone.
-- p_record_use stamps last_used_at (at most once an hour), which the idle
-- cleanup reads: a grant used to call Google is not idle.
create or replace function public.google_drive_grant(
  p_user_id uuid,
  p_org_id uuid default null,
  p_record_use boolean default false
)
returns setof public.user_google_drive_tokens
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform authz.assert_actor(p_user_id);
  if not authz.is_trusted_caller() and not authz.connector_workspace_ok(p_org_id) then
    return;
  end if;
  if coalesce(p_record_use, false) then
    update public.user_google_drive_tokens t
    set last_used_at = now()
    where t.user_id = p_user_id
      and t.org_id is not distinct from p_org_id
      and (t.last_used_at is null or t.last_used_at < now() - interval '1 hour');
  end if;
  return query
  select t.* from public.user_google_drive_tokens t
  where t.user_id = p_user_id and t.org_id is not distinct from p_org_id;
end;
$$;

-- Change the person's grant: settings, or tokens after a refresh. Only the
-- keys present in p_patch change; p_match narrows the row (compare-and-set on
-- grant_id or the previous encrypted access token). True when a row changed.
create or replace function public.update_google_drive_grant(
  p_user_id uuid,
  p_org_id uuid,
  p_patch jsonb,
  p_match jsonb default '{}'::jsonb
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_patch jsonb := coalesce(p_patch, '{}'::jsonb);
  v_match jsonb := coalesce(p_match, '{}'::jsonb);
  v_unknown text;
begin
  perform authz.assert_actor(p_user_id);
  if not authz.is_trusted_caller() and not authz.connector_workspace_ok(p_org_id) then
    return false;
  end if;
  if jsonb_typeof(v_patch) <> 'object' or jsonb_typeof(v_match) <> 'object' then
    raise exception 'p_patch and p_match must be JSON objects' using errcode = '22023';
  end if;
  select string_agg(k, ', ') into v_unknown
  from jsonb_object_keys(v_patch) k
  where k not in (
    'enabled', 'require_write_approval', 'read_only', 'disabled_tools',
    'encrypted_access_token', 'access_token_iv', 'access_token_tag',
    'encrypted_refresh_token', 'refresh_token_iv', 'refresh_token_tag',
    'scope', 'expires_at', 'updated_at'
  );
  if v_unknown is null then
    select string_agg(k, ', ') into v_unknown
    from jsonb_object_keys(v_match) k
    where k not in ('grant_id', 'encrypted_access_token');
  end if;
  if v_unknown is not null then
    raise exception 'unknown grant fields: %', v_unknown using errcode = '22023';
  end if;

  update public.user_google_drive_tokens t set
    enabled = case when v_patch ? 'enabled' then (v_patch->>'enabled')::boolean else t.enabled end,
    require_write_approval = case when v_patch ? 'require_write_approval' then (v_patch->>'require_write_approval')::boolean else t.require_write_approval end,
    read_only = case when v_patch ? 'read_only' then (v_patch->>'read_only')::boolean else t.read_only end,
    disabled_tools = case when v_patch ? 'disabled_tools'
      then array(select jsonb_array_elements_text(v_patch->'disabled_tools'))
      else t.disabled_tools end,
    encrypted_access_token = case when v_patch ? 'encrypted_access_token' then v_patch->>'encrypted_access_token' else t.encrypted_access_token end,
    access_token_iv = case when v_patch ? 'access_token_iv' then v_patch->>'access_token_iv' else t.access_token_iv end,
    access_token_tag = case when v_patch ? 'access_token_tag' then v_patch->>'access_token_tag' else t.access_token_tag end,
    encrypted_refresh_token = case when v_patch ? 'encrypted_refresh_token' then v_patch->>'encrypted_refresh_token' else t.encrypted_refresh_token end,
    refresh_token_iv = case when v_patch ? 'refresh_token_iv' then v_patch->>'refresh_token_iv' else t.refresh_token_iv end,
    refresh_token_tag = case when v_patch ? 'refresh_token_tag' then v_patch->>'refresh_token_tag' else t.refresh_token_tag end,
    scope = case when v_patch ? 'scope' then v_patch->>'scope' else t.scope end,
    expires_at = case when v_patch ? 'expires_at' then (v_patch->>'expires_at')::timestamptz else t.expires_at end,
    updated_at = case when v_patch ? 'updated_at' then now() else t.updated_at end
  where t.user_id = p_user_id
    and t.org_id is not distinct from p_org_id
    and (not v_match ? 'grant_id' or t.grant_id = (v_match->>'grant_id')::uuid)
    and (not v_match ? 'encrypted_access_token'
         or t.encrypted_access_token = v_match->>'encrypted_access_token');
  return found;
end;
$$;

-- Drop a grant Google says is dead. p_match must name the grant that was
-- tried (grant_id or its encrypted refresh token), so a newer one survives.
create or replace function public.delete_google_drive_grant(
  p_user_id uuid,
  p_org_id uuid,
  p_match jsonb
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_match jsonb := coalesce(p_match, '{}'::jsonb);
begin
  perform authz.assert_actor(p_user_id);
  if jsonb_typeof(v_match) <> 'object'
     or not (v_match ? 'grant_id' or v_match ? 'encrypted_refresh_token')
     or exists (
       select 1 from jsonb_object_keys(v_match) k
       where k not in ('grant_id', 'encrypted_refresh_token')
     ) then
    raise exception 'p_match must name the grant' using errcode = '22023';
  end if;
  delete from public.user_google_drive_tokens t
  where t.user_id = p_user_id
    and t.org_id is not distinct from p_org_id
    and (not v_match ? 'grant_id' or t.grant_id = (v_match->>'grant_id')::uuid)
    and (not v_match ? 'encrypted_refresh_token'
         or t.encrypted_refresh_token = v_match->>'encrypted_refresh_token');
  return found;
end;
$$;

-- ---------------------------------------------------------------------------
-- Gmail and Google Calendar grants (one per person per workspace per service)
-- ---------------------------------------------------------------------------

create or replace function public.google_workspace_grant(
  p_user_id uuid,
  p_org_id uuid,
  p_provider text,
  p_record_use boolean default false
)
returns setof public.user_google_workspace_tokens
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform authz.assert_actor(p_user_id);
  if not authz.is_trusted_caller() and not authz.connector_workspace_ok(p_org_id) then
    return;
  end if;
  if coalesce(p_record_use, false) then
    update public.user_google_workspace_tokens t
    set last_used_at = now()
    where t.user_id = p_user_id
      and t.org_id is not distinct from p_org_id
      and t.provider = p_provider
      and (t.last_used_at is null or t.last_used_at < now() - interval '1 hour');
  end if;
  return query
  select t.* from public.user_google_workspace_tokens t
  where t.user_id = p_user_id
    and t.org_id is not distinct from p_org_id
    and t.provider = p_provider;
end;
$$;

create or replace function public.update_google_workspace_grant(
  p_user_id uuid,
  p_org_id uuid,
  p_provider text,
  p_patch jsonb,
  p_match jsonb default '{}'::jsonb
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_patch jsonb := coalesce(p_patch, '{}'::jsonb);
  v_match jsonb := coalesce(p_match, '{}'::jsonb);
  v_unknown text;
begin
  perform authz.assert_actor(p_user_id);
  if not authz.is_trusted_caller() and not authz.connector_workspace_ok(p_org_id) then
    return false;
  end if;
  if jsonb_typeof(v_patch) <> 'object' or jsonb_typeof(v_match) <> 'object' then
    raise exception 'p_patch and p_match must be JSON objects' using errcode = '22023';
  end if;
  select string_agg(k, ', ') into v_unknown
  from jsonb_object_keys(v_patch) k
  where k not in (
    'enabled', 'require_write_approval', 'read_only', 'disabled_tools',
    'encrypted_access_token', 'access_token_iv', 'access_token_tag',
    'encrypted_refresh_token', 'refresh_token_iv', 'refresh_token_tag',
    'scope', 'expires_at', 'write_enabled', 'updated_at'
  );
  if v_unknown is null then
    select string_agg(k, ', ') into v_unknown
    from jsonb_object_keys(v_match) k
    where k not in ('grant_id', 'encrypted_access_token');
  end if;
  if v_unknown is not null then
    raise exception 'unknown grant fields: %', v_unknown using errcode = '22023';
  end if;

  update public.user_google_workspace_tokens t set
    enabled = case when v_patch ? 'enabled' then (v_patch->>'enabled')::boolean else t.enabled end,
    require_write_approval = case when v_patch ? 'require_write_approval' then (v_patch->>'require_write_approval')::boolean else t.require_write_approval end,
    read_only = case when v_patch ? 'read_only' then (v_patch->>'read_only')::boolean else t.read_only end,
    disabled_tools = case when v_patch ? 'disabled_tools'
      then array(select jsonb_array_elements_text(v_patch->'disabled_tools'))
      else t.disabled_tools end,
    encrypted_access_token = case when v_patch ? 'encrypted_access_token' then v_patch->>'encrypted_access_token' else t.encrypted_access_token end,
    access_token_iv = case when v_patch ? 'access_token_iv' then v_patch->>'access_token_iv' else t.access_token_iv end,
    access_token_tag = case when v_patch ? 'access_token_tag' then v_patch->>'access_token_tag' else t.access_token_tag end,
    encrypted_refresh_token = case when v_patch ? 'encrypted_refresh_token' then v_patch->>'encrypted_refresh_token' else t.encrypted_refresh_token end,
    refresh_token_iv = case when v_patch ? 'refresh_token_iv' then v_patch->>'refresh_token_iv' else t.refresh_token_iv end,
    refresh_token_tag = case when v_patch ? 'refresh_token_tag' then v_patch->>'refresh_token_tag' else t.refresh_token_tag end,
    scope = case when v_patch ? 'scope' then v_patch->>'scope' else t.scope end,
    expires_at = case when v_patch ? 'expires_at' then (v_patch->>'expires_at')::timestamptz else t.expires_at end,
    write_enabled = case when v_patch ? 'write_enabled' then (v_patch->>'write_enabled')::boolean else t.write_enabled end,
    updated_at = case when v_patch ? 'updated_at' then now() else t.updated_at end
  where t.user_id = p_user_id
    and t.org_id is not distinct from p_org_id
    and t.provider = p_provider
    and (not v_match ? 'grant_id' or t.grant_id = (v_match->>'grant_id')::uuid)
    and (not v_match ? 'encrypted_access_token'
         or t.encrypted_access_token = v_match->>'encrypted_access_token');
  return found;
end;
$$;

create or replace function public.delete_google_workspace_grant(
  p_user_id uuid,
  p_org_id uuid,
  p_provider text,
  p_grant_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform authz.assert_actor(p_user_id);
  if p_grant_id is null then
    raise exception 'p_grant_id is required' using errcode = '22004';
  end if;
  delete from public.user_google_workspace_tokens t
  where t.user_id = p_user_id
    and t.org_id is not distinct from p_org_id
    and t.provider = p_provider
    and t.grant_id = p_grant_id;
  return found;
end;
$$;

-- ---------------------------------------------------------------------------
-- Google sign-in states (Drive, Gmail and Calendar share the table)
-- ---------------------------------------------------------------------------

-- Start a sign-in for the caller in one of their workspaces. Also clears the
-- caller's expired states in that workspace.
create or replace function public.create_google_oauth_state(
  p_user_id uuid,
  p_org_id uuid,
  p_provider text,
  p_state_hash text,
  p_encrypted_state_config text,
  p_state_config_iv text,
  p_state_config_tag text,
  p_expires_at timestamptz
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform authz.assert_actor(p_user_id);
  if not authz.is_trusted_caller() then
    if not authz.connector_workspace_ok(p_org_id) then
      raise exception 'workspace not found' using errcode = '42501';
    end if;
    if p_expires_at is null or p_expires_at > now() + interval '1 hour' then
      raise exception 'a sign-in may stay pending for at most an hour' using errcode = '22023';
    end if;
  end if;
  delete from public.google_workspace_oauth_states s
  where s.user_id = p_user_id
    and s.org_id is not distinct from p_org_id
    and s.expires_at < now();
  insert into public.google_workspace_oauth_states (
    user_id, org_id, provider, state_hash, encrypted_state_config,
    state_config_iv, state_config_tag, expires_at
  ) values (
    p_user_id, p_org_id, p_provider, p_state_hash, p_encrypted_state_config,
    p_state_config_iv, p_state_config_tag, p_expires_at
  );
end;
$$;

-- The caller's own unexpired pending sign-in for this state, or nothing.
create or replace function public.google_oauth_state(
  p_user_id uuid,
  p_provider text,
  p_state_hash text
)
returns table (
  user_id uuid,
  org_id uuid,
  provider text,
  encrypted_state_config text,
  state_config_iv text,
  state_config_tag text,
  expires_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform authz.assert_actor(p_user_id);
  return query
  select s.user_id, s.org_id, s.provider, s.encrypted_state_config,
         s.state_config_iv, s.state_config_tag, s.expires_at
  from public.google_workspace_oauth_states s
  where s.state_hash = p_state_hash
    and s.user_id = p_user_id
    and s.provider = p_provider
    and s.expires_at > now();
end;
$$;

create or replace function public.cancel_google_oauth_state(
  p_user_id uuid,
  p_org_id uuid,
  p_provider text,
  p_state_hash text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform authz.assert_actor(p_user_id);
  delete from public.google_workspace_oauth_states s
  where s.user_id = p_user_id
    and s.org_id is not distinct from p_org_id
    and s.provider = p_provider
    and s.state_hash = p_state_hash;
end;
$$;

-- ---------------------------------------------------------------------------
-- Google sign-in completion and disconnect (existing functions, hardened)
-- ---------------------------------------------------------------------------
--
-- Completion runs in the signed-in finish request (the provider's callback
-- only relays to it). A signed-in caller completes only a state they started,
-- in a workspace they still belong to; tokens are stored for the user the
-- state names, never one named by a parameter. A refused state is left
-- untouched and reads as "expired or cancelled".

create or replace function public.complete_google_drive_oauth(p_state_hash text, p_tokens jsonb)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid;
  v_org_id uuid;
begin
  select s.user_id, s.org_id into v_user_id, v_org_id
  from public.google_workspace_oauth_states s
  where s.state_hash = p_state_hash and s.provider = 'google-drive';
  if not found then return false; end if;
  if not authz.is_trusted_caller() and (
    v_user_id is distinct from authz.uid()
    or not authz.connector_workspace_ok(v_org_id)
  ) then
    return false;
  end if;
  perform 1 from auth.users where id = v_user_id for update;
  if not found then return false; end if;
  -- The workspace the sign-in was started in.
  delete from public.google_workspace_oauth_states
    where state_hash = p_state_hash and provider = 'google-drive'
      and user_id = v_user_id and expires_at > now()
    returning org_id into v_org_id;
  if not found then return false; end if;
  insert into public.user_google_drive_tokens (
    user_id, org_id, account_email, encrypted_access_token, access_token_iv, access_token_tag,
    encrypted_refresh_token, refresh_token_iv, refresh_token_tag, scope, expires_at
  ) values (
    v_user_id, v_org_id, p_tokens->>'account_email', p_tokens->>'encrypted_access_token',
    p_tokens->>'access_token_iv', p_tokens->>'access_token_tag',
    p_tokens->>'encrypted_refresh_token', p_tokens->>'refresh_token_iv',
    p_tokens->>'refresh_token_tag', p_tokens->>'scope',
    (p_tokens->>'expires_at')::timestamptz
  ) on conflict (user_id, org_id) do update set
    grant_id = gen_random_uuid(),
    account_email = excluded.account_email,
    encrypted_access_token = excluded.encrypted_access_token,
    access_token_iv = excluded.access_token_iv, access_token_tag = excluded.access_token_tag,
    encrypted_refresh_token = excluded.encrypted_refresh_token,
    refresh_token_iv = excluded.refresh_token_iv, refresh_token_tag = excluded.refresh_token_tag,
    scope = excluded.scope, expires_at = excluded.expires_at, updated_at = now();
  return true;
end;
$$;

create or replace function public.complete_google_workspace_oauth(p_state_hash text, p_provider text, p_tokens jsonb)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare v_state public.google_workspace_oauth_states;
begin
  select * into v_state from public.google_workspace_oauth_states where state_hash = p_state_hash and provider = p_provider;
  if not found then return false; end if;
  if not authz.is_trusted_caller() and (
    v_state.user_id is distinct from authz.uid()
    or not authz.connector_workspace_ok(v_state.org_id)
  ) then
    return false;
  end if;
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

-- A person disconnects only their own connection. Nobody else, an
-- organization's admins included, may: connections are private to their
-- person (docs/connectors.md). Returns the removed row without its secrets.
create or replace function public.disconnect_google_drive(p_user_id uuid, p_org_id uuid default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare v_token jsonb;
begin
  perform authz.assert_actor(p_user_id);
  perform 1 from auth.users where id = p_user_id for update;
  if not found then return null; end if;
  delete from public.google_workspace_oauth_states
    where user_id = p_user_id and provider = 'google-drive'
      and org_id is not distinct from p_org_id;
  delete from public.user_google_drive_tokens
    where user_id = p_user_id and org_id is not distinct from p_org_id
    returning to_jsonb(user_google_drive_tokens) - array[
      'encrypted_access_token', 'access_token_iv', 'access_token_tag',
      'encrypted_refresh_token', 'refresh_token_iv', 'refresh_token_tag'
    ] into v_token;
  return v_token;
end;
$$;

create or replace function public.disconnect_google_workspace(p_user_id uuid, p_provider text, p_org_id uuid default null)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform authz.assert_actor(p_user_id);
  perform 1 from auth.users where id = p_user_id for update;
  if not found then return; end if;
  delete from public.google_workspace_oauth_states
    where user_id = p_user_id and provider = p_provider
      and org_id is not distinct from p_org_id;
  delete from public.user_google_workspace_tokens
    where user_id = p_user_id and provider = p_provider
      and org_id is not distinct from p_org_id;
end;
$$;

-- ---------------------------------------------------------------------------
-- Execute grants: signed-in users (through the gate) and the worker only
-- ---------------------------------------------------------------------------

revoke all on function
  public.sync_user_mcp_connector_tools(uuid, uuid, jsonb),
  public.record_user_mcp_tool_call(uuid, uuid, uuid, text, text, text, text, integer, integer),
  public.user_mcp_oauth_tokens_for(uuid[]),
  public.save_user_mcp_oauth_token(uuid, jsonb, boolean),
  public.delete_user_mcp_oauth_token(uuid),
  public.create_user_mcp_oauth_state(uuid, uuid, text, text, text, text, timestamptz),
  public.user_mcp_oauth_state(uuid, text),
  public.delete_user_mcp_oauth_state(uuid, text),
  public.google_drive_grant(uuid, uuid, boolean),
  public.update_google_drive_grant(uuid, uuid, jsonb, jsonb),
  public.delete_google_drive_grant(uuid, uuid, jsonb),
  public.google_workspace_grant(uuid, uuid, text, boolean),
  public.update_google_workspace_grant(uuid, uuid, text, jsonb, jsonb),
  public.delete_google_workspace_grant(uuid, uuid, text, uuid),
  public.create_google_oauth_state(uuid, uuid, text, text, text, text, text, timestamptz),
  public.google_oauth_state(uuid, text, text),
  public.cancel_google_oauth_state(uuid, uuid, text, text),
  public.complete_google_drive_oauth(text, jsonb),
  public.complete_google_workspace_oauth(text, text, jsonb),
  public.disconnect_google_drive(uuid, uuid),
  public.disconnect_google_workspace(uuid, text, uuid)
from public, anon;

grant execute on function
  public.sync_user_mcp_connector_tools(uuid, uuid, jsonb),
  public.record_user_mcp_tool_call(uuid, uuid, uuid, text, text, text, text, integer, integer),
  public.user_mcp_oauth_tokens_for(uuid[]),
  public.save_user_mcp_oauth_token(uuid, jsonb, boolean),
  public.delete_user_mcp_oauth_token(uuid),
  public.create_user_mcp_oauth_state(uuid, uuid, text, text, text, text, timestamptz),
  public.user_mcp_oauth_state(uuid, text),
  public.delete_user_mcp_oauth_state(uuid, text),
  public.google_drive_grant(uuid, uuid, boolean),
  public.update_google_drive_grant(uuid, uuid, jsonb, jsonb),
  public.delete_google_drive_grant(uuid, uuid, jsonb),
  public.google_workspace_grant(uuid, uuid, text, boolean),
  public.update_google_workspace_grant(uuid, uuid, text, jsonb, jsonb),
  public.delete_google_workspace_grant(uuid, uuid, text, uuid),
  public.create_google_oauth_state(uuid, uuid, text, text, text, text, text, timestamptz),
  public.google_oauth_state(uuid, text, text),
  public.cancel_google_oauth_state(uuid, uuid, text, text),
  public.complete_google_drive_oauth(text, jsonb),
  public.complete_google_workspace_oauth(text, text, jsonb),
  public.disconnect_google_drive(uuid, uuid),
  public.disconnect_google_workspace(uuid, text, uuid)
to authenticated, service_role;

notify pgrst, 'reload schema';
