-- Migration date: 2026-12-25
-- One approval rule for every connector tool, in every turn: "Always allow"
-- runs the call, "Ask" waits for the person's approval, and a tool left on
-- the default waits when it writes and runs when it reads. "Never" stays each
-- tool's existing off switch (user_mcp_connector_tools.enabled and the Google
-- connections' disabled_tools list).
--
-- user_mcp_connector_tools.permission: the person's choice for an MCP tool,
-- 'allow' or 'ask'; null follows the default.
--
-- Google Drive, Gmail and Calendar get the same per-tool choice:
-- tool_permissions maps a tool's name to 'allow' or 'ask'; a tool not in it
-- follows the default.
--
-- The connector-wide "ask before writing" switch (require_write_approval) is
-- no longer used. Where someone had switched it off, their connector's write
-- tools that had no choice of their own become "Always allow", so those
-- writes keep running without a prompt. The columns stay until a later
-- release so a previous backend still running during a rolling deployment
-- does not fail; this backend neither reads nor writes them. While such an
-- older backend still serves requests it does not honor per-tool choices: it
-- asks before every write and runs every read, including a read set to "Ask".
-- Stop the old API and worker processes before applying this migration to
-- avoid that window (docs/deployment.md, "Per-tool connector permissions").

alter table public.user_mcp_connector_tools
  add column if not exists permission text;

alter table public.user_mcp_connector_tools
  drop constraint if exists user_mcp_connector_tools_permission_check;
alter table public.user_mcp_connector_tools
  add constraint user_mcp_connector_tools_permission_check
  check (permission is null or permission in ('allow', 'ask'));

alter table public.user_google_drive_tokens
  add column if not exists tool_permissions jsonb not null default '{}'::jsonb;
alter table public.user_google_workspace_tokens
  add column if not exists tool_permissions jsonb not null default '{}'::jsonb;

alter table public.user_google_drive_tokens
  drop constraint if exists user_google_drive_tokens_tool_permissions_check;
alter table public.user_google_drive_tokens
  add constraint user_google_drive_tokens_tool_permissions_check
  check (jsonb_typeof(tool_permissions) = 'object');
alter table public.user_google_workspace_tokens
  drop constraint if exists user_google_workspace_tokens_tool_permissions_check;
alter table public.user_google_workspace_tokens
  add constraint user_google_workspace_tokens_tool_permissions_check
  check (jsonb_typeof(tool_permissions) = 'object');

-- Each backfill sets the switch it consumed back to on, so a second run
-- changes nothing and never brings back an "Always allow" the person later
-- reset to the default. (A previous backend still running then asks before
-- writes, the safe direction.) The column checks keep the file runnable once
-- a later release drops the columns.
do $$
begin
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'user_mcp_connectors'
      and column_name = 'require_write_approval'
  ) then
    -- The same write test as mcpToolRequiresWriteAccess (lib/mcp/client.ts).
    update public.user_mcp_connector_tools t
       set permission = 'allow'
      from public.user_mcp_connectors c
     where t.connector_id = c.id
       and c.require_write_approval = false
       and t.permission is null
       and (
         t.requires_confirmation
         or coalesce(t.annotations -> 'destructiveHint', 'false'::jsonb) = 'true'::jsonb
         or coalesce(t.annotations -> 'readOnlyHint', 'false'::jsonb) <> 'true'::jsonb
       );
    update public.user_mcp_connectors
       set require_write_approval = true
     where require_write_approval = false;
  end if;

  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'user_google_drive_tokens'
      and column_name = 'require_write_approval'
  ) then
    -- The Drive write tools (lib/integrations/googleDriveWrites.ts).
    update public.user_google_drive_tokens
       set tool_permissions = (
         select jsonb_object_agg(name, 'allow')
           from unnest(array[
             'google_drive_create_file', 'google_drive_create_folder',
             'google_drive_update_file', 'google_drive_replace_file_content',
             'google_drive_move_file', 'google_drive_copy_file',
             'google_drive_trash_file', 'google_drive_restore_file'
           ]) as name
       ) || tool_permissions
     where require_write_approval = false;
    update public.user_google_drive_tokens
       set require_write_approval = true
     where require_write_approval = false;
  end if;

  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'user_google_workspace_tokens'
      and column_name = 'require_write_approval'
  ) then
    -- The Gmail and Calendar write tools (lib/integrations/googleWorkspaceApi.ts).
    update public.user_google_workspace_tokens
       set tool_permissions = (
         select jsonb_object_agg(name, 'allow')
           from unnest(case provider
             when 'gmail' then array['gmail_send', 'gmail_save_draft', 'gmail_delete_draft']
             else array['google_calendar_create_event', 'google_calendar_update_event', 'google_calendar_delete_event']
           end) as name
       ) || tool_permissions
     where require_write_approval = false;
    update public.user_google_workspace_tokens
       set require_write_approval = true
     where require_write_approval = false;
  end if;
end $$;
