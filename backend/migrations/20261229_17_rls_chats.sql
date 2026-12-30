-- Migration date: 2026-12-29

-- Row-level security for assistant chats, Word add-in chats and memory.
--
-- In DB_ACCESS_MODE=user a request reaches these tables as the signed-in user
-- (see 20261229_11_authz_request_identity.sql). This file decides what that user can
-- touch, table by table, and makes the functions request paths call safe to
-- call as that user.
--
--   chats                        open: read by role, created by the author,
--                                settings changed by editors, deleted by
--                                owners or an editing author
--   chat_access_grants           read by anyone who can open the chat;
--                                written only through set/remove/leave
--                                functions that check the caller manages it
--   chat_messages                read with the chat; a user inserts only
--                                their own 'user' messages into a chat they
--                                may write to; assistant rows are written
--                                only through a turn the caller opened
--   chat_subagent_runs           the caller's own runs in readable chats;
--                                inserted only into the caller's open turn
--   word_documents, word_chats,  the caller's own, and only while they can
--   word_chat_messages,          reach the workspace the chat belongs to
--   word_document_edits
--   memory_files                 read: a person's own file, a project's file
--                                by the project's members; written only
--                                through the guarded memory functions
--   memory_consolidation_*,      closed: curator machinery, reached through
--   memory_conversation_*        guarded functions only
--   assistant_turn_runs (new)    closed: binds assistant-message writes to a
--                                turn the caller started
--
-- Depends on 20261229_11_authz_request_identity.sql. Safe to re-run.

-- ---------------------------------------------------------------------------
-- 1. Verdict helpers for policies
-- ---------------------------------------------------------------------------

-- The chats the caller can open, set-based: the same rows (and verdicts)
-- get_chats_overview lists. Defined further down, after the overview's
-- internal function exists.

-- The verdict for a chat row the caller is looking at, from its own column
-- values. Policies use it for the caller's own rows, including a row being
-- inserted, which no table read inside the statement can see yet.
create or replace function authz.chat_row_role(
  p_chat_id uuid,
  p_chat_user_id uuid,
  p_project_id uuid,
  p_org_id uuid
)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select public.chat_access_role(
    p_chat_id, p_chat_user_id, p_project_id, p_org_id,
    authz.uid()::text, authz.email()
  );
$$;

-- Whether the caller can still reach content filed under an organization:
-- always outside a team organization (Personal), and inside one only while a
-- member of it, and only while it has not been deleted. The SQL twin of
-- creatorCanReachWorkspace (src/lib/access.ts).
create or replace function authz.workspace_reachable(p_org_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select p_org_id is null
    or not public.org_is_team(p_org_id)
    or authz.org_role(p_org_id) is not null;
$$;

-- Whether the caller may file NEW standalone content in a workspace: Personal
-- (null), or a team organization they belong to. Never a person's own
-- organization by id (resolveStandaloneOrgId refuses it).
create or replace function authz.can_file_in_workspace(p_org_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select p_org_id is null
    or (public.org_is_team(p_org_id) and authz.org_role(p_org_id) is not null);
$$;

-- The caller's own Word chats in workspaces they can still reach.
create or replace function authz.word_chat_ids()
returns setof uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  return query
    select c.id
    from public.word_chats c
    where c.user_id = authz.uid()
      and authz.workspace_reachable(c.org_id);
end;
$$;

-- Whether the caller may write to a memory conversation (a chat they may
-- edit, their own reachable Word chat, a review chat whose review they may
-- edit). Memory bookkeeping functions refuse every other conversation.
create or replace function authz.can_write_conversation(
  p_surface text,
  p_conversation_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select case p_surface
    when 'chat' then authz.role_at_least(authz.chat_role(p_conversation_id), 'editor')
    when 'word' then exists (
      select 1 from public.word_chats c
      where c.id = p_conversation_id
        and c.user_id = authz.uid()
        and authz.workspace_reachable(c.org_id)
    )
    when 'tabular' then coalesce((
      select authz.role_at_least(authz.review_role(c.review_id), 'editor')
      from public.tabular_review_chats c
      where c.id = p_conversation_id
    ), false)
    else false
  end;
$$;

-- What the caller may do with a memory file: 'owner' for their own file in a
-- workspace they can reach, the project role for a project's file, else null.
create or replace function authz.memory_file_role(p_memory_file_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when f.scope = 'user' then
      case when f.user_id = authz.uid() and authz.workspace_reachable(f.org_id)
        then 'owner' end
    when f.scope = 'project' then authz.project_role(f.project_id)
  end
  from public.memory_files f
  where f.id = p_memory_file_id;
$$;

grant execute on function
  authz.chat_row_role(uuid, uuid, uuid, uuid),
  authz.workspace_reachable(uuid),
  authz.can_file_in_workspace(uuid),
  authz.word_chat_ids(),
  authz.can_write_conversation(text, uuid),
  authz.memory_file_role(uuid)
to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 2. The chat list (get_chats_overview), and the set-based chat verdict
-- ---------------------------------------------------------------------------

-- The overview's body, unchanged, as an internal function with a fixed
-- search path. It trusts its arguments, so nobody but the functions below
-- may call it.
create or replace function public.chats_overview_rows(
  p_user_id text,
  p_user_email text,
  p_limit integer default null,
  p_offset integer default 0,
  p_before_updated_at timestamptz default null,
  p_before_id uuid default null,
  p_workspace text default null
)
returns table(
  id uuid, project_id uuid, user_id text, title text, model text,
  created_at timestamptz, updated_at timestamptz, project_name text,
  is_owner boolean, access_role text
)
language plpgsql
stable
set search_path = ''
as $$
#variable_conflict use_column
begin
  return query
  with actor as materialized (
    select
      case when p_user_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           then p_user_id::uuid end as id,
      case when coalesce(p_user_email, '') <> '' then lower(p_user_email) end as email
  ),
  membership as materialized (
    select m.org_id, m.role,
           (o.kind = 'team' and o.deleted_at is null
            and (m.role = 'owner' or (m.role = 'admin' and m.can_access_private_content))) as opens_private
    from public.org_members m
    join public.organizations o on o.id = m.org_id
    where m.user_id = (select id from actor)
  ),
  project_candidates as materialized (
    select p.id from public.projects p where p.user_id = (select id from actor)
    union
    select p.id from public.projects p join membership m on m.org_id = p.org_id
    union
    select g.project_id from public.project_access_grants g where g.email = (select email from actor)
    union
    select x.item_id from public.org_private_content_access x
      where x.user_id = (select id from actor) and x.kind = 'project'
  ),
  reachable_projects as materialized (
    select p.id, p.name,
      coalesce(
        case
          when p.org_id is not null and (o.id is null or o.deleted_at is not null) then null
          when p.archived_at is not null then null
          when p.org_id is not null then
            case
              when m.org_id is null then null
              when p.user_id = (select id from actor) then 'owner'
              when m.role = 'owner' and (p.visibility = 'organization'
                   or public.project_is_ownerless(p.id, p.user_id, p.org_id)) then 'owner'
              when ov.role = 'deny' then null
              when ov.role in ('owner', 'editor', 'viewer') then ov.role
              when p.visibility = 'organization' then 'editor'
            end
          when p.user_id = (select id from actor) then 'owner'
          else g.role
        end,
        case when x.item_id is not null and m.opens_private
                  and p.archived_at is null and p.visibility = 'private' then 'viewer' end
      ) as role
    from project_candidates c
    join public.projects p on p.id = c.id
    left join public.organizations o on o.id = p.org_id
    left join membership m on m.org_id = p.org_id
    left join public.project_org_access_overrides ov
      on ov.project_id = p.id and ov.org_id = p.org_id and ov.user_id = (select id from actor)
    left join public.project_access_grants g on g.project_id = p.id and g.email = (select email from actor)
    left join public.org_private_content_access x
      on x.org_id = p.org_id and x.user_id = (select id from actor) and x.kind = 'project' and x.item_id = p.id
  ),
  granted_chats as materialized (
    select g.chat_id, g.role from public.chat_access_grants g where g.email = (select email from actor)
  ),
  opened_chats as materialized (
    select x.org_id, x.item_id from public.org_private_content_access x
    where x.user_id = (select id from actor) and x.kind = 'chat'
  )
  select c.id, c.project_id, c.user_id::text as user_id, c.title, c.model, c.created_at, c.updated_at,
         rp.name as project_name,
         coalesce(c.user_id = (select id from actor), false) as is_owner,
         verdict.role as access_role
  from public.chats c
  left join reachable_projects rp on rp.id = c.project_id
  left join granted_chats g on g.chat_id = c.id
  left join opened_chats x on x.item_id = c.id and x.org_id = c.org_id
  left join membership m on m.org_id = c.org_id
  left join public.organizations o on o.id = c.org_id
  cross join lateral (
    select coalesce(
      case
        when c.org_id is not null and (o.id is null or o.deleted_at is not null) then null
        when c.project_id is not null then rp.role
        when o.kind = 'team' then
          case when m.org_id is null then null
               when c.user_id = (select id from actor) then 'owner'
               else g.role end
        when c.user_id = (select id from actor) then 'owner'
        else g.role
      end,
      case when x.item_id is not null and m.opens_private and c.project_id is null then 'viewer' end
    ) as role
  ) verdict
  where c.archived_at is null
    and public.workspace_matches(p_workspace, c.org_id)
    and (
      p_before_updated_at is null
      or c.updated_at < p_before_updated_at
      or (c.updated_at = p_before_updated_at and c.id > p_before_id)
    )
    and (c.user_id = (select id from actor)
      or c.project_id = any (array(select id from reachable_projects where role is not null))
      or c.id = any (array(select chat_id from granted_chats))
      or c.id = any (array(select item_id from opened_chats)))
    and verdict.role is not null
  order by c.updated_at desc, c.id asc
  limit case when p_limit is null then null else greatest(1, least(p_limit, 100)) end
  offset greatest(coalesce(p_offset, 0), 0);
end;
$$;

revoke all on function public.chats_overview_rows(text, text, integer, integer, timestamptz, uuid, text)
  from public, anon, authenticated;
grant execute on function public.chats_overview_rows(text, text, integer, integer, timestamptz, uuid, text)
  to service_role;

-- The /rpc entry point keeps its signature and result. It is now bound to
-- the caller: a signed-in user may list only their own chats, with their own
-- confirmed address (or none). It reads tables the user cannot read, so it
-- runs as its owner.
create or replace function public.get_chats_overview(
  p_user_id text,
  p_user_email text,
  p_limit integer default null,
  p_offset integer default 0,
  p_before_updated_at timestamptz default null,
  p_before_id uuid default null,
  p_workspace text default null
)
returns table(
  id uuid, project_id uuid, user_id text, title text, model text,
  created_at timestamptz, updated_at timestamptz, project_name text,
  is_owner boolean, access_role text
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform authz.assert_actor(p_user_id, p_user_email);
  return query
    select * from public.chats_overview_rows(
      p_user_id, p_user_email, p_limit, p_offset,
      p_before_updated_at, p_before_id, p_workspace
    );
end;
$$;

revoke all on function public.get_chats_overview(text, text, integer, integer, timestamptz, uuid, text)
  from public, anon;
grant execute on function public.get_chats_overview(text, text, integer, integer, timestamptz, uuid, text)
  to authenticated, service_role;

-- Every chat the caller can open: the overview's rows for the caller.
create or replace function authz.chat_ids()
returns setof uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  return query
    select o.id
    from public.chats_overview_rows(authz.uid()::text, authz.email()) o
    where authz.uid() is not null;
end;
$$;

grant execute on function authz.chat_ids() to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 3. Trigger functions on chats that now fire as the user
-- ---------------------------------------------------------------------------
--
-- The shared trigger functions (sync_project_child_org_id,
-- require_active_organization, cleanup_inherited_direct_grants,
-- clear_org_private_item_access, org_archive_deleted_item) run as the caller
-- and read or write tables a user has no rights on (FOR KEY SHARE on
-- projects/organizations needs UPDATE there). The chats triggers use these
-- chat-only owner-run copies instead. Each acts only on the row being
-- written, which the caller's policies already admitted.

create or replace function public.chats_sync_project_org()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  parent_org_id uuid;
begin
  if new.project_id is null then return new; end if;
  select p.org_id into parent_org_id
  from public.projects p where p.id = new.project_id for key share;
  if not found then
    raise exception 'Project not found' using errcode = '23503';
  end if;
  new.org_id := parent_org_id;
  return new;
end;
$$;

create or replace function public.chats_require_active_organization()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and old.org_id is not null then
    perform 1 from public.organizations
    where id = old.org_id and deleted_at is null for key share;
    if not found then
      raise exception 'Organization is unavailable' using errcode = '23514';
    end if;
  end if;
  if new.org_id is not null then
    perform 1 from public.organizations
    where id = new.org_id and deleted_at is null for key share;
    if not found then
      raise exception 'Organization is unavailable' using errcode = '23514';
    end if;
  end if;
  return new;
end;
$$;

create or replace function public.chats_cleanup_direct_grants()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.project_id is not null then
    delete from public.chat_access_grants where chat_id = new.id;
  end if;
  return new;
end;
$$;

create or replace function public.chats_clear_org_private_item_access()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'DELETE'
    or new.org_id is distinct from old.org_id
    or new.user_id is distinct from old.user_id
    or new.archived_at is distinct from old.archived_at
  then
    delete from public.org_private_content_access
    where kind = 'chat' and item_id = old.id;
  end if;
  return coalesce(new, old);
end;
$$;

create or replace function public.chats_org_archive_cleanup()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.org_departure_archives where kind = 'chat' and item_id = old.id;
  return old;
end;
$$;

-- A chat's title is managed by its owners (PATCH /chat/:id requires
-- access.manage). Editors may still give an untitled chat its first title:
-- the streaming routes do exactly that from the editor's first message.
create or replace function public.chats_guard_user_update()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if authz.is_trusted_caller() then return new; end if;
  if new.title is distinct from old.title
    and old.title is not null
    and authz.chat_role(old.id) is distinct from 'owner'
  then
    raise exception 'only a chat owner can rename this chat' using errcode = '42501';
  end if;
  return new;
end;
$$;

revoke all on function
  public.chats_sync_project_org(),
  public.chats_require_active_organization(),
  public.chats_cleanup_direct_grants(),
  public.chats_clear_org_private_item_access(),
  public.chats_org_archive_cleanup(),
  public.chats_guard_user_update()
from public, anon, authenticated;

drop trigger if exists chats_sync_project_org on public.chats;

create trigger chats_sync_project_org
  before insert or update of project_id, org_id on public.chats
  for each row execute function public.chats_sync_project_org();

drop trigger if exists require_active_organization on public.chats;

create trigger require_active_organization
  before insert or update of org_id on public.chats
  for each row execute function public.chats_require_active_organization();

drop trigger if exists chats_cleanup_direct_grants on public.chats;

create trigger chats_cleanup_direct_grants
  after insert or update of project_id, org_id on public.chats
  for each row execute function public.chats_cleanup_direct_grants();

drop trigger if exists clear_org_private_item_access on public.chats;

create trigger clear_org_private_item_access
  after delete or update on public.chats
  for each row execute function public.chats_clear_org_private_item_access();

drop trigger if exists org_archive_cleanup on public.chats;

create trigger org_archive_cleanup
  after delete on public.chats
  for each row execute function public.chats_org_archive_cleanup();

drop trigger if exists chats_guard_user_update on public.chats;

create trigger chats_guard_user_update
  before update of title on public.chats
  for each row execute function public.chats_guard_user_update();

-- Trigger functions are never /rpc endpoints.
revoke all on function public.set_chat_updated_at() from public, anon, authenticated;
revoke all on function public.touch_chat_from_message() from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 4. Grants and policies: chats, grants, messages, subagent runs
-- ---------------------------------------------------------------------------

alter table public.chats enable row level security;
alter table public.chat_access_grants enable row level security;
alter table public.chat_messages enable row level security;
alter table public.chat_subagent_runs enable row level security;

revoke all on public.chats from anon, authenticated;
revoke all on public.chat_access_grants from anon, authenticated;
revoke all on public.chat_messages from anon, authenticated;
revoke all on public.chat_subagent_runs from anon, authenticated;

-- chats ---------------------------------------------------------------------
-- Insert: who it belongs to and where it is filed; id, title, timestamps and
-- archived_at are the server's. Update: the per-chat settings only, never
-- its owner, project, organization or archive state.
grant select on public.chats to authenticated;
grant insert (user_id, project_id, org_id, model, reasoning_level)
  on public.chats to authenticated;
grant update (title, model, reasoning_level) on public.chats to authenticated;
grant delete on public.chats to authenticated;

-- Read: ensureChatAccess. A project chat takes the project's role; a
-- standalone chat in a team organization is its author's (while a member)
-- plus named grants to members; a personal chat is its creator's plus
-- direct grants by email; an owner or permitted admin may open private
-- content. The set check comes first: it is computed once per statement and
-- answers every row. The second branch, a per-row check, is reached only for
-- the caller's own row as it is inserted (INSERT ... RETURNING), which the
-- set computed before the insert cannot contain.
drop policy if exists chats_select_member on public.chats;

create policy chats_select_member on public.chats
  for select to authenticated
  using (
    id in (select authz.chat_ids())
    or (user_id = (select authz.uid())
      and archived_at is null
      and authz.chat_row_role(id, user_id, project_id, org_id) is not null)
  );

-- Create: createChat / prepareChatStream. In a project the author needs
-- content.edit there; standalone it is filed in Personal or in a team
-- organization the author belongs to.
drop policy if exists chats_insert_author on public.chats;

create policy chats_insert_author on public.chats
  for insert to authenticated
  with check (
    user_id = (select authz.uid())
    and case
      when project_id is not null then
        authz.role_at_least(authz.project_role(project_id), 'editor')
      else authz.can_file_in_workspace(org_id)
    end
  );

-- Settings: model and reasoning are content.edit; the title is guarded by
-- chats_guard_user_update (owners, or the first title of an untitled chat).
drop policy if exists chats_update_editor on public.chats;

create policy chats_update_editor on public.chats
  for update to authenticated
  using (authz.role_at_least(authz.chat_role(id), 'editor'))
  with check (authz.role_at_least(authz.chat_role(id), 'editor'));

-- Delete: owners delete any chat; an editor may delete a chat they started.
drop policy if exists chats_delete_owner_or_author on public.chats;

create policy chats_delete_owner_or_author on public.chats
  for delete to authenticated
  using (
    authz.chat_role(id) = 'owner'
    or (user_id = (select authz.uid())
      and authz.role_at_least(authz.chat_role(id), 'editor'))
  );

-- chat_access_grants --------------------------------------------------------
-- Readable with the chat (GET /chat/:id/people lists the same roster to
-- anyone who can see the chat). Written only by the functions below.
grant select on public.chat_access_grants to authenticated;

drop policy if exists chat_access_grants_select_member on public.chat_access_grants;

create policy chat_access_grants_select_member on public.chat_access_grants
  for select to authenticated
  using (chat_id in (select authz.chat_ids()));

-- chat_messages -------------------------------------------------------------
-- A user writes only their own 'user' message. Assistant rows, citations,
-- memory stamps and created_at are the server's (open_assistant_turn,
-- save_assistant_turn, the memory scheduler).
grant select on public.chat_messages to authenticated;
grant insert (id, chat_id, role, content, files, skill, playbook, author_user_id)
  on public.chat_messages to authenticated;

drop policy if exists chat_messages_select_member on public.chat_messages;

create policy chat_messages_select_member on public.chat_messages
  for select to authenticated
  using (chat_id in (select authz.chat_ids()));

drop policy if exists chat_messages_insert_editor on public.chat_messages;

create policy chat_messages_insert_editor on public.chat_messages
  for insert to authenticated
  with check (
    role = 'user'
    and author_user_id = (select authz.uid())
    and authz.role_at_least(authz.chat_role(chat_id), 'editor')
  );

-- ---------------------------------------------------------------------------
-- 5. Assistant turns: writes bound to a run the caller opened
-- ---------------------------------------------------------------------------
--
-- An assistant answer is written while the turn runs and when it ends,
-- possibly hours after the request began. The turn's row is reserved, and a
-- run opened for it, by the request that starts the turn (while its token is
-- certainly valid). Later writes of that answer are accepted only for an open
-- run the caller owns: never for another user's message, never for a message
-- whose turn has ended, and never as a direct table write.
--
-- NOTE: every call still has to come with a credential the database accepts:
-- a run does not extend a session or a token by itself.

create table if not exists public.assistant_turn_runs (
  message_id uuid primary key,
  surface text not null check (surface in ('chat', 'word')),
  chat_id uuid not null,
  user_id uuid not null references auth.users(id) on delete cascade,
  opened_at timestamptz not null default now(),
  expires_at timestamptz not null,
  closed_at timestamptz
);

create index if not exists assistant_turn_runs_user_expiry_idx
  on public.assistant_turn_runs (user_id, expires_at);

alter table public.assistant_turn_runs enable row level security;
revoke all on public.assistant_turn_runs from public, anon, authenticated;
grant select, insert, update, delete on public.assistant_turn_runs to service_role;

-- A run outlives the longest turn the backend allows
-- (STREAM_MAX_LIFETIME_MS is capped at 24 hours) by one hour. It binds a
-- turn's writes to the caller's current write access too: a turn still
-- running when that access is revoked writes nothing more.
create or replace function authz.owns_open_turn(p_message_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.assistant_turn_runs r
    where r.message_id = p_message_id
      and r.user_id = authz.uid()
      and r.closed_at is null
      and r.expires_at > now()
      and authz.can_write_conversation(r.surface, r.chat_id)
  );
$$;

-- The same, for an answer in a given assistant chat (policies cannot read
-- the closed run table themselves).
create or replace function authz.owns_open_chat_turn(p_message_id uuid, p_chat_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.assistant_turn_runs r
    where r.message_id = p_message_id
      and r.surface = 'chat'
      and r.chat_id = p_chat_id
      and r.user_id = authz.uid()
      and r.closed_at is null
      and r.expires_at > now()
      and authz.can_write_conversation('chat', p_chat_id)
  );
$$;

grant execute on function
  authz.owns_open_turn(uuid),
  authz.owns_open_chat_turn(uuid, uuid)
to authenticated, service_role;

-- Reserve the assistant row for a new turn and open its run.
create or replace function public.open_assistant_turn(
  p_surface text,
  p_chat_id uuid,
  p_message_id uuid,
  p_input_message_id uuid,
  p_author_user_id uuid
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform authz.assert_actor(p_author_user_id);
  if p_surface is null or p_surface not in ('chat', 'word')
    or p_chat_id is null or p_message_id is null or p_author_user_id is null
  then
    raise exception 'invalid assistant turn' using errcode = '22023';
  end if;

  if not authz.is_trusted_caller() then
    if not authz.can_write_conversation(p_surface, p_chat_id) then
      raise exception 'you cannot write to this chat' using errcode = '42501';
    end if;
    -- The turn answers the caller's own message in this chat, when that
    -- message exists (a turn without a stored user message has none).
    if p_input_message_id is not null and (
      exists (
        select 1 from public.chat_messages m
        where m.id = p_input_message_id
          and (p_surface <> 'chat' or m.chat_id <> p_chat_id
               or m.role <> 'user' or m.author_user_id is distinct from p_author_user_id)
      )
      or exists (
        select 1 from public.word_chat_messages m
        where m.id = p_input_message_id
          and (p_surface <> 'word' or m.chat_id <> p_chat_id
               or m.role <> 'user' or m.author_user_id is distinct from p_author_user_id)
      )
    ) then
      raise exception 'the turn must answer your own message' using errcode = '42501';
    end if;
  end if;

  if p_surface = 'chat' then
    insert into public.chat_messages (
      id, chat_id, role, content, citations, author_user_id, memory_input_message_id
    ) values (
      p_message_id, p_chat_id, 'assistant', null, null, p_author_user_id, p_input_message_id
    );
  else
    insert into public.word_chat_messages (
      id, chat_id, role, content, citations, author_user_id, memory_input_message_id
    ) values (
      p_message_id, p_chat_id, 'assistant', null, null, p_author_user_id, p_input_message_id
    );
  end if;

  -- Old runs of this user are garbage.
  delete from public.assistant_turn_runs
  where user_id = p_author_user_id and expires_at < now() - interval '1 day';

  insert into public.assistant_turn_runs (message_id, surface, chat_id, user_id, expires_at)
  values (p_message_id, p_surface, p_chat_id, p_author_user_id, now() + interval '25 hours');
end;
$$;

-- Write the answer of an open turn. Returns 'saved', or 'stale' when the row
-- no longer exists (the chat was deleted meanwhile) or the caller can no
-- longer write to the chat.
create or replace function public.save_assistant_turn(
  p_surface text,
  p_chat_id uuid,
  p_message_id uuid,
  p_content jsonb,
  p_citations jsonb
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := authz.uid();
begin
  if p_surface is null or p_surface not in ('chat', 'word') then
    raise exception 'invalid assistant turn' using errcode = '22023';
  end if;
  if (p_content is not null and jsonb_typeof(p_content) <> 'array')
    or (p_citations is not null and jsonb_typeof(p_citations) <> 'array')
  then
    raise exception 'invalid assistant content' using errcode = '22023';
  end if;

  if not authz.is_trusted_caller() then
    perform 1 from public.assistant_turn_runs r
    where r.message_id = p_message_id
      and r.surface = p_surface
      and r.chat_id = p_chat_id
      and r.user_id = v_user
      and r.closed_at is null
      and r.expires_at > now()
    for update;
    if not found then
      raise exception 'assistant turn is not open' using errcode = '42501';
    end if;
    -- Write access revoked while the turn ran: like a chat deleted meanwhile.
    if not authz.can_write_conversation(p_surface, p_chat_id) then
      return 'stale';
    end if;
  end if;

  if p_surface = 'chat' then
    update public.chat_messages
    set content = p_content, citations = p_citations
    where id = p_message_id and chat_id = p_chat_id and role = 'assistant'
      and (v_user is null or author_user_id = v_user or authz.is_trusted_caller());
  else
    update public.word_chat_messages
    set content = p_content, citations = p_citations
    where id = p_message_id and chat_id = p_chat_id and role = 'assistant'
      and (v_user is null or author_user_id = v_user or authz.is_trusted_caller());
  end if;
  if not found then return 'stale'; end if;
  return 'saved';
end;
$$;

-- End a turn: its answer can no longer be written.
create or replace function public.close_assistant_turn(p_message_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.assistant_turn_runs
  set closed_at = now()
  where message_id = p_message_id
    and closed_at is null
    and (authz.is_trusted_caller() or user_id = authz.uid());
  return found;
end;
$$;

-- Take back the user message of a request whose turn could not start (a
-- turn was already running in this chat): only the caller's own, only just
-- written, and only while no answer refers to it.
create or replace function public.discard_rejected_chat_input(
  p_chat_id uuid,
  p_message_id uuid,
  p_user_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform authz.assert_actor(p_user_id);
  delete from public.chat_messages m
  where m.id = p_message_id
    and m.chat_id = p_chat_id
    and m.role = 'user'
    and m.author_user_id = p_user_id
    and (authz.is_trusted_caller() or m.created_at > now() - interval '15 minutes')
    and not exists (
      select 1 from public.chat_messages a
      where a.chat_id = p_chat_id and a.memory_input_message_id = p_message_id
    );
  return found;
end;
$$;

revoke all on function
  public.open_assistant_turn(text, uuid, uuid, uuid, uuid),
  public.save_assistant_turn(text, uuid, uuid, jsonb, jsonb),
  public.close_assistant_turn(uuid),
  public.discard_rejected_chat_input(uuid, uuid, uuid)
from public, anon;
grant execute on function
  public.open_assistant_turn(text, uuid, uuid, uuid, uuid),
  public.save_assistant_turn(text, uuid, uuid, jsonb, jsonb),
  public.close_assistant_turn(uuid),
  public.discard_rejected_chat_input(uuid, uuid, uuid)
to authenticated, service_role;

-- Appending to a stored answer (the stop label after a save, a continued
-- ask_inputs turn, approved connector results). The author check was always
-- there; a signed-in caller must also hold an open run for that message.
create or replace function public.append_chat_assistant_events(
  p_chat_id uuid,
  p_message_id uuid,
  p_author_user_id uuid,
  p_events jsonb,
  p_citations jsonb default '[]'::jsonb
)
returns text
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  target public.chat_messages%rowtype;
begin
  perform authz.assert_actor(p_author_user_id);
  if jsonb_typeof(p_events) is distinct from 'array'
     or jsonb_typeof(p_citations) is distinct from 'array' then
    raise exception using errcode = '22023', message = 'invalid_assistant_events';
  end if;

  select * into target
  from public.chat_messages
  where id = p_message_id
    and chat_id = p_chat_id
    and role = 'assistant'
  for update;
  if not found then return 'stale'; end if;
  if target.author_user_id is distinct from p_author_user_id then
    return 'forbidden';
  end if;
  if not authz.is_trusted_caller() and not authz.owns_open_turn(p_message_id) then
    return 'forbidden';
  end if;
  if target.content is not null and jsonb_typeof(target.content) <> 'array' then
    return 'stale';
  end if;
  if target.citations is not null
     and jsonb_typeof(target.citations) <> 'array' then
    return 'stale';
  end if;

  update public.chat_messages
  set content = coalesce(target.content, '[]'::jsonb) || p_events,
      citations = case
        when jsonb_array_length(p_citations) = 0 then target.citations
        else coalesce(target.citations, '[]'::jsonb) || p_citations
      end
  where id = target.id;
  return 'appended';
end;
$$;

-- The single-use answer to an ask_inputs pause. Its success reopens the
-- paused turn's run for the continuation that follows.
create or replace function public.append_chat_ask_inputs_response(
  p_chat_id uuid,
  p_message_id uuid,
  p_author_user_id uuid,
  p_ask_event_id text,
  p_response jsonb
)
returns text
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  target public.chat_messages%rowtype;
begin
  perform authz.assert_actor(p_author_user_id);
  if coalesce(p_ask_event_id, '') = ''
     or (p_response->>'type') is distinct from 'ask_inputs_response'
     or (p_response->>'ask_event_id') is distinct from p_ask_event_id
     or (p_response->>'assistant_message_id') is distinct from p_message_id::text
     or jsonb_typeof(p_response->'responses') is distinct from 'array' then
    raise exception using errcode = '22023', message = 'invalid_ask_inputs_response';
  end if;
  if not authz.is_trusted_caller() then
    if not authz.role_at_least(authz.chat_role(p_chat_id), 'editor') then
      return 'forbidden';
    end if;
    -- The stored answer records who answered; it must be the caller.
    if (p_response->>'author_user_id') is distinct from p_author_user_id::text then
      raise exception using errcode = '22023', message = 'invalid_ask_inputs_response';
    end if;
  end if;

  select * into target
  from public.chat_messages
  where id = p_message_id
    and chat_id = p_chat_id
    and role = 'assistant'
  for update;
  if not found then return 'stale'; end if;
  if target.author_user_id is distinct from p_author_user_id then
    return 'forbidden';
  end if;
  if jsonb_typeof(target.content) <> 'array' then return 'stale'; end if;
  if not exists (
    select 1
    from jsonb_array_elements(target.content) event
    where event->>'type' = 'ask_inputs'
      and event->>'event_id' = p_ask_event_id
  ) then
    return 'stale';
  end if;
  if exists (
    select 1
    from jsonb_array_elements(target.content) event
    where event->>'type' = 'ask_inputs_response'
      and event->>'ask_event_id' = p_ask_event_id
  ) then
    return 'stale';
  end if;

  update public.chat_messages
  set content = target.content || jsonb_build_array(p_response)
  where id = target.id;

  insert into public.assistant_turn_runs (message_id, surface, chat_id, user_id, expires_at)
  values (target.id, 'chat', target.chat_id, p_author_user_id, now() + interval '25 hours')
  on conflict (message_id) do update
    set opened_at = now(),
        expires_at = excluded.expires_at,
        closed_at = null
    where public.assistant_turn_runs.user_id = excluded.user_id;
  return 'appended';
end;
$$;

revoke all on function
  public.append_chat_assistant_events(uuid, uuid, uuid, jsonb, jsonb),
  public.append_chat_ask_inputs_response(uuid, uuid, uuid, text, jsonb)
from public, anon;
grant execute on function
  public.append_chat_assistant_events(uuid, uuid, uuid, jsonb, jsonb),
  public.append_chat_ask_inputs_response(uuid, uuid, uuid, text, jsonb)
to authenticated, service_role;

-- chat_subagent_runs --------------------------------------------------------
-- A subagent's transcript is kept for its own user in their own chat. It is
-- saved at the end of the turn that ran it, into that open turn's answer.
grant select on public.chat_subagent_runs to authenticated;
grant insert (chat_id, message_id, delegation_id, user_id, status, transcript)
  on public.chat_subagent_runs to authenticated;

drop policy if exists chat_subagent_runs_select_own on public.chat_subagent_runs;

create policy chat_subagent_runs_select_own on public.chat_subagent_runs
  for select to authenticated
  using (
    user_id = (select authz.uid())
    and chat_id in (select authz.chat_ids())
  );

drop policy if exists chat_subagent_runs_insert_own_turn on public.chat_subagent_runs;

create policy chat_subagent_runs_insert_own_turn on public.chat_subagent_runs
  for insert to authenticated
  with check (
    user_id = (select authz.uid())
    and authz.owns_open_chat_turn(message_id, chat_id)
  );

-- ---------------------------------------------------------------------------
-- 6. Chat sharing: grant, revoke, leave
-- ---------------------------------------------------------------------------
--
-- The SQL twins of upsertContentGrant / deleteContentGrant (lib/contentAccess)
-- and leaveChat (modules/chat/chat.sharing.ts) for chats. Validation
-- failures raise 22023 with the message the API returns.
--
-- Seam for tabular reviews: lib/contentAccess.ts calls these by name for the
-- "chat" kind. A tabular_review twin with the same argument names
-- (p_resource_id, p_email, p_role, p_actor_id) plugs into the same seam.

create or replace function public.set_chat_access_grant(
  p_resource_id uuid,
  p_email text,
  p_role text,
  p_actor_id uuid
)
returns public.chat_access_grants
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_chat public.chats%rowtype;
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_creator_email text;
  v_recipient uuid;
  v_row public.chat_access_grants%rowtype;
begin
  perform authz.assert_actor(p_actor_id);
  if v_email = '' or position('@' in v_email) = 0 then
    raise exception 'A valid email address is required' using errcode = '22023';
  end if;
  if p_role is null or p_role not in ('owner', 'editor', 'viewer') then
    raise exception 'role must be owner, editor or viewer' using errcode = '22023';
  end if;

  select * into v_chat from public.chats c where c.id = p_resource_id;
  if not found then
    raise exception 'Chat not found' using errcode = '42501';
  end if;
  if not authz.is_trusted_caller() then
    if authz.chat_role(p_resource_id) is distinct from 'owner' then
      raise exception 'Only a chat owner can change who has access.' using errcode = '42501';
    end if;
    if authz.email() <> '' and authz.email() = v_email then
      raise exception 'You cannot share a chat with yourself.' using errcode = '22023';
    end if;
  end if;
  if v_chat.project_id is not null then
    raise exception 'Project-owned chats inherit access from their project.'
      using errcode = '23514';
  end if;

  select lower(p.email) into v_creator_email
  from public.user_profiles p where p.user_id = v_chat.user_id;
  if v_creator_email is not null and v_creator_email = v_email then
    raise exception 'The chat creator already has owner access' using errcode = '22023';
  end if;

  select p.user_id into v_recipient
  from public.user_profiles p where p.email = v_email;
  if v_recipient is null then
    raise exception '% does not belong to a Mike user.', v_email using errcode = '22023';
  end if;
  if public.org_is_team(v_chat.org_id) and not exists (
    select 1 from public.org_members m
    where m.org_id = v_chat.org_id and m.user_id = v_recipient
  ) then
    raise exception '% is not a member of this organization.', v_email using errcode = '22023';
  end if;

  insert into public.chat_access_grants (chat_id, email, role, created_by, updated_at)
  values (p_resource_id, v_email, p_role, p_actor_id, now())
  on conflict (chat_id, email) do update
    set role = excluded.role,
        created_by = excluded.created_by,
        updated_at = excluded.updated_at
  returning * into v_row;
  return v_row;
end;
$$;

create or replace function public.remove_chat_access_grant(
  p_resource_id uuid,
  p_email text,
  p_actor_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_email text := lower(btrim(coalesce(p_email, '')));
begin
  perform authz.assert_actor(p_actor_id);
  if v_email = '' then return false; end if;
  if not authz.is_trusted_caller()
    and authz.chat_role(p_resource_id) is distinct from 'owner'
  then
    raise exception 'Only a chat owner can change who has access.' using errcode = '42501';
  end if;
  delete from public.chat_access_grants g
  where g.chat_id = p_resource_id and g.email = v_email;
  return found;
end;
$$;

-- A direct recipient leaving: only their own editor or viewer grant.
create or replace function public.leave_chat(
  p_chat_id uuid,
  p_user_id uuid,
  p_user_email text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform authz.assert_actor(p_user_id, p_user_email);
  if coalesce(p_user_email, '') = '' then return false; end if;
  delete from public.chat_access_grants g
  where g.chat_id = p_chat_id
    and g.email = lower(p_user_email)
    and g.role in ('editor', 'viewer');
  return found;
end;
$$;

revoke all on function
  public.set_chat_access_grant(uuid, text, text, uuid),
  public.remove_chat_access_grant(uuid, text, uuid),
  public.leave_chat(uuid, uuid, text)
from public, anon;
grant execute on function
  public.set_chat_access_grant(uuid, text, text, uuid),
  public.remove_chat_access_grant(uuid, text, uuid),
  public.leave_chat(uuid, uuid, text)
to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 7. Word add-in: documents, chats, messages, edits
-- ---------------------------------------------------------------------------

alter table public.word_documents enable row level security;
alter table public.word_chats enable row level security;
alter table public.word_chat_messages enable row level security;
alter table public.word_document_edits enable row level security;

revoke all on public.word_documents from anon, authenticated;
revoke all on public.word_chats from anon, authenticated;
revoke all on public.word_chat_messages from anon, authenticated;
revoke all on public.word_document_edits from anon, authenticated;

-- word_documents: the caller's own rows (ensureWordDocumentRow upserts).
grant select on public.word_documents to authenticated;
grant insert (user_id, client_document_id, updated_at) on public.word_documents to authenticated;
grant update (user_id, client_document_id, updated_at) on public.word_documents to authenticated;

drop policy if exists word_documents_select_own on public.word_documents;

create policy word_documents_select_own on public.word_documents
  for select to authenticated
  using (user_id = (select authz.uid()));

drop policy if exists word_documents_insert_own on public.word_documents;

create policy word_documents_insert_own on public.word_documents
  for insert to authenticated
  with check (user_id = (select authz.uid()));

drop policy if exists word_documents_update_own on public.word_documents;

create policy word_documents_update_own on public.word_documents
  for update to authenticated
  using (user_id = (select authz.uid()))
  with check (user_id = (select authz.uid()));

-- word_chats: never shared. Its author, while they can reach its workspace.
grant select on public.word_chats to authenticated;
grant insert (word_document_id, user_id, org_id, model, reasoning_level)
  on public.word_chats to authenticated;
grant update (title, model, reasoning_level, updated_at) on public.word_chats to authenticated;
grant delete on public.word_chats to authenticated;

drop policy if exists word_chats_select_own on public.word_chats;

create policy word_chats_select_own on public.word_chats
  for select to authenticated
  using (user_id = (select authz.uid()) and authz.workspace_reachable(org_id));

drop policy if exists word_chats_insert_own on public.word_chats;

create policy word_chats_insert_own on public.word_chats
  for insert to authenticated
  with check (
    user_id = (select authz.uid())
    and authz.can_file_in_workspace(org_id)
    and exists (
      select 1 from public.word_documents d
      where d.id = word_document_id and d.user_id = (select authz.uid())
    )
  );

drop policy if exists word_chats_update_own on public.word_chats;

create policy word_chats_update_own on public.word_chats
  for update to authenticated
  using (user_id = (select authz.uid()) and authz.workspace_reachable(org_id))
  with check (user_id = (select authz.uid()) and authz.workspace_reachable(org_id));

drop policy if exists word_chats_delete_own on public.word_chats;

create policy word_chats_delete_own on public.word_chats
  for delete to authenticated
  using (user_id = (select authz.uid()) and authz.workspace_reachable(org_id));

-- word_chat_messages: as chat_messages, inside the caller's own Word chats.
grant select on public.word_chat_messages to authenticated;
grant insert (id, chat_id, role, content, files, skill, playbook, author_user_id)
  on public.word_chat_messages to authenticated;

drop policy if exists word_chat_messages_select_own on public.word_chat_messages;

create policy word_chat_messages_select_own on public.word_chat_messages
  for select to authenticated
  using (chat_id in (select authz.word_chat_ids()));

drop policy if exists word_chat_messages_insert_own on public.word_chat_messages;

create policy word_chat_messages_insert_own on public.word_chat_messages
  for insert to authenticated
  with check (
    role = 'user'
    and author_user_id = (select authz.uid())
    and chat_id in (select authz.word_chat_ids())
  );

-- word_document_edits: proposed edits of the caller's own assistant answers,
-- and their apply / accept / reject outcome. The proposal itself (text,
-- formats, apply mode) is never rewritten.
grant select on public.word_document_edits to authenticated;
grant insert (
  word_chat_message_id, block_index, original_text, replacement_text,
  formats, occurrence, reason, apply_mode
) on public.word_document_edits to authenticated;
grant update (
  apply_status, resolution_status, matched_occurrences, applied_occurrences,
  error_code, error_message, applied_at, resolved_at, updated_at
) on public.word_document_edits to authenticated;

drop policy if exists word_document_edits_select_own on public.word_document_edits;

create policy word_document_edits_select_own on public.word_document_edits
  for select to authenticated
  using (
    word_chat_message_id in (
      select m.id from public.word_chat_messages m
      where m.chat_id in (select authz.word_chat_ids())
    )
  );

drop policy if exists word_document_edits_insert_own on public.word_document_edits;

create policy word_document_edits_insert_own on public.word_document_edits
  for insert to authenticated
  with check (
    word_chat_message_id in (
      select m.id from public.word_chat_messages m
      where m.chat_id in (select authz.word_chat_ids())
        and m.role = 'assistant'
    )
  );

drop policy if exists word_document_edits_update_own on public.word_document_edits;

create policy word_document_edits_update_own on public.word_document_edits
  for update to authenticated
  using (
    word_chat_message_id in (
      select m.id from public.word_chat_messages m
      where m.chat_id in (select authz.word_chat_ids())
    )
  )
  with check (
    word_chat_message_id in (
      select m.id from public.word_chat_messages m
      where m.chat_id in (select authz.word_chat_ids())
    )
  );

-- ---------------------------------------------------------------------------
-- 8. Memory
-- ---------------------------------------------------------------------------

alter table public.memory_files enable row level security;
alter table public.memory_consolidation_states enable row level security;
alter table public.memory_conversation_activity enable row level security;
alter table public.memory_conversation_turn_leases enable row level security;
alter table public.memory_consolidation_results enable row level security;

revoke all on public.memory_files from anon, authenticated;
revoke all on public.memory_consolidation_states from anon, authenticated;
revoke all on public.memory_conversation_activity from anon, authenticated;
revoke all on public.memory_conversation_turn_leases from anon, authenticated;
revoke all on public.memory_consolidation_results from anon, authenticated;

-- memory_files: readable, never written directly (revision, epoch and status
-- fence the curator; every write goes through the functions below).
-- A person's memory is theirs alone, for a workspace they can still reach;
-- a project's memory is read by whoever can open the project.
grant select on public.memory_files to authenticated;

drop policy if exists memory_files_select_owner on public.memory_files;

create policy memory_files_select_owner on public.memory_files
  for select to authenticated
  using (
    (scope = 'user'
      and user_id = (select authz.uid())
      and authz.workspace_reachable(org_id))
    or (scope = 'project'
      and project_id in (select authz.project_ids()))
  );

-- Internal: create a person's memory file for a workspace. Also used by the
-- scheduler for every actor of a conversation, so it takes no caller check.
create or replace function public.ensure_user_memory_file_unchecked(
  p_user_id uuid,
  p_org_id uuid
)
returns setof public.memory_files
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
begin
  if p_org_id is not null and not exists (
    select 1 from public.active_org_members member
    where member.org_id = p_org_id and member.user_id = p_user_id
  ) then
    return;
  end if;
  if not exists (
    select 1 from public.memory_files file
    where file.scope = 'user'
      and file.user_id = p_user_id
      and file.org_id is not distinct from p_org_id
  ) then
    insert into public.memory_files(scope, user_id, org_id, enabled)
    values (
      'user',
      p_user_id,
      p_org_id,
      coalesce((
        select personal.enabled from public.memory_files personal
        where personal.scope = 'user'
          and personal.user_id = p_user_id
          and personal.org_id is null
      ), true)
    )
    on conflict do nothing;
  end if;
  return query
    select file.* from public.memory_files file
    where file.scope = 'user'
      and file.user_id = p_user_id
      and file.org_id is not distinct from p_org_id;
end;
$$;

revoke all on function public.ensure_user_memory_file_unchecked(uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.ensure_user_memory_file_unchecked(uuid, uuid) to service_role;

create or replace function public.ensure_user_memory_file(p_user_id uuid, p_org_id uuid)
returns setof public.memory_files
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
begin
  perform authz.assert_actor(p_user_id);
  return query select * from public.ensure_user_memory_file_unchecked(p_user_id, p_org_id);
end;
$$;

-- A project's memory file, created on first touch by anyone who can open the
-- project (resolveProjectMemoryContext checks the capability it needs).
create or replace function public.ensure_project_memory_file(p_project_id uuid)
returns setof public.memory_files
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not authz.is_trusted_caller() and authz.project_role(p_project_id) is null then
    raise exception 'project not found' using errcode = '42501';
  end if;
  if not exists (select 1 from public.projects p where p.id = p_project_id) then
    return;
  end if;
  insert into public.memory_files (scope, project_id, enabled)
  values ('project', p_project_id, true)
  on conflict do nothing;
  return query
    select f.* from public.memory_files f
    where f.scope = 'project' and f.project_id = p_project_id;
end;
$$;

-- Internal: empty one memory file. Shared by the guarded entry points below
-- and the private-memory deletion.
create or replace function public.wipe_memory_file_unchecked(
  p_memory_file_id uuid,
  p_enabled boolean,
  p_updated_by uuid default null,
  p_source text default 'wipe'
)
returns table(
  new_epoch bigint, new_revision bigint, effective_enabled boolean,
  mutation_at timestamptz, mutation_by uuid
)
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  target public.memory_files%rowtype;
  changed_at timestamptz := now();
begin
  if p_source not in ('wipe', 'settings') then
    raise exception using errcode = '22023', message = 'invalid_memory_source';
  end if;
  select * into target from public.memory_files
  where id = p_memory_file_id for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'memory_file_not_found';
  end if;

  update public.memory_files
  set enabled = coalesce(p_enabled, target.enabled),
      epoch = target.epoch + 1,
      revision = target.revision + 1,
      learning_cutoff_at = changed_at,
      content = '',
      content_sha256 = null,
      size_bytes = 0,
      status = 'idle',
      last_error_code = null,
      last_source = p_source,
      last_source_job_id = null,
      updated_by = p_updated_by,
      updated_at = changed_at
  where id = target.id;

  return query select
    target.epoch + 1,
    target.revision + 1,
    coalesce(p_enabled, target.enabled),
    changed_at,
    p_updated_by;
end;
$$;

revoke all on function public.wipe_memory_file_unchecked(uuid, boolean, uuid, text)
  from public, anon, authenticated;
grant execute on function public.wipe_memory_file_unchecked(uuid, boolean, uuid, text) to service_role;

-- The checks the API applies before a wipe or a settings change: a person's
-- own file, or a project's file for its owners (access.manage).
create or replace function authz.assert_memory_file_manager(p_memory_file_id uuid)
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if authz.is_trusted_caller() then return; end if;
  if authz.memory_file_role(p_memory_file_id) is distinct from 'owner' then
    raise exception 'you cannot manage this memory' using errcode = '42501';
  end if;
end;
$$;

grant execute on function authz.assert_memory_file_manager(uuid) to authenticated, service_role;

create or replace function public.wipe_memory_file(
  p_memory_file_id uuid,
  p_enabled boolean,
  p_updated_by uuid default null,
  p_source text default 'wipe'
)
returns table(
  new_epoch bigint, new_revision bigint, effective_enabled boolean,
  mutation_at timestamptz, mutation_by uuid
)
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
begin
  if not authz.is_trusted_caller() then
    perform authz.assert_actor(p_updated_by);
    perform authz.assert_memory_file_manager(p_memory_file_id);
  end if;
  return query
    select * from public.wipe_memory_file_unchecked(
      p_memory_file_id, p_enabled, p_updated_by, p_source
    );
end;
$$;

create or replace function public.wipe_memory_files(
  p_ids uuid[],
  p_enabled boolean,
  p_updated_by uuid default null,
  p_source text default 'wipe'
)
returns table(
  memory_file_id uuid, new_epoch bigint, new_revision bigint,
  effective_enabled boolean, mutation_at timestamptz, mutation_by uuid
)
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  file_id uuid;
begin
  if p_source is null or p_source not in ('wipe', 'settings') then
    raise exception using errcode = '22023', message = 'invalid_memory_source';
  end if;
  if not authz.is_trusted_caller() then
    perform authz.assert_actor(p_updated_by);
  end if;
  for file_id in
    select distinct requested.id from unnest(coalesce(p_ids, '{}'::uuid[])) requested(id)
    order by requested.id
  loop
    perform authz.assert_memory_file_manager(file_id);
    return query
      select file_id, wiped.new_epoch, wiped.new_revision, wiped.effective_enabled,
        wiped.mutation_at, wiped.mutation_by
      from public.wipe_memory_file_unchecked(file_id, p_enabled, p_updated_by, p_source) wiped;
  end loop;
end;
$$;

create or replace function public.delete_user_private_memories(p_user_id uuid, p_org_id uuid default null::uuid)
 returns integer
 language plpgsql
 security definer
 set search_path to 'public', 'pg_temp'
as $$
declare
  target record;
  deleted_projects integer := 0;
begin
  perform authz.assert_mfa_if_enrolled();
  perform authz.assert_actor(p_user_id);
  if p_org_id is not null then
    for target in
      select file.id
      from public.memory_files file
      where file.scope = 'user'
        and file.user_id = p_user_id
        and file.org_id = p_org_id
    loop
      perform public.wipe_memory_file_unchecked(target.id, null, p_user_id, 'wipe');
    end loop;
    return 0;
  end if;

  perform project.id from public.projects project
  where project.user_id = p_user_id and project.org_id is null
  order by project.id
  for update;

  insert into public.memory_files(scope, user_id, enabled)
  values ('user', p_user_id, true)
  on conflict do nothing;

  for target in
    select eligible.id, eligible.scope
    from (
      select file.id, file.scope
      from public.memory_files file
      where file.scope = 'user'
        and file.user_id = p_user_id
        and file.org_id is null
      union all
      select file.id, file.scope
      from public.memory_files file
      join public.projects project on project.id = file.project_id
      where file.scope = 'project'
        and project.user_id = p_user_id
        and project.org_id is null
        and not exists (
          select 1 from public.project_access_grants grant_row
          where grant_row.project_id = project.id
        )
    ) eligible
    order by eligible.id
  loop
    perform public.wipe_memory_file_unchecked(target.id, null, p_user_id, 'wipe');
    if target.scope = 'project' then
      deleted_projects := deleted_projects + 1;
    end if;
  end loop;

  return deleted_projects;
end;
$$;

create or replace function public.enable_memory_file(p_memory_file_id uuid, p_updated_by uuid)
returns table(
  effective_enabled boolean, new_epoch bigint, new_revision bigint,
  mutation_at timestamptz, mutation_by uuid
)
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  target public.memory_files%rowtype;
  changed_at timestamptz := now();
begin
  if not authz.is_trusted_caller() then
    perform authz.assert_actor(p_updated_by);
    perform authz.assert_memory_file_manager(p_memory_file_id);
  end if;
  select * into target from public.memory_files
  where id = p_memory_file_id for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'memory_file_not_found';
  end if;
  if target.enabled then
    return query select true, target.epoch, target.revision,
      target.updated_at, target.updated_by;
    return;
  end if;
  update public.memory_files memory_file
  set enabled = true,
      epoch = target.epoch + 1,
      revision = target.revision + 1,
      learning_cutoff_at = changed_at,
      content = '',
      content_sha256 = null,
      size_bytes = 0,
      last_source_job_id = null,
      status = 'idle',
      last_error_code = null,
      last_source = 'settings',
      updated_by = p_updated_by,
      updated_at = changed_at
  where memory_file.id = target.id;
  return query select true, target.epoch + 1, target.revision + 1,
    changed_at, p_updated_by;
end;
$$;

-- write_memory_file: a signed-in caller writes only by hand ('manual'), as
-- themselves, into a file they may edit (their own, or a project's as an
-- editor), with none of the curator's fencing arguments.
create or replace function public.write_memory_file(
  p_memory_file_id uuid,
  p_expected_revision bigint,
  p_expected_epoch bigint,
  p_content text,
  p_content_sha256 text,
  p_size_bytes integer,
  p_source text,
  p_updated_by uuid default null,
  p_source_surface text default null,
  p_source_chat_id uuid default null,
  p_source_job_id uuid default null,
  p_consolidation_state_id uuid default null,
  p_consolidation_generation bigint default null,
  p_conversation_generation bigint default null,
  p_source_epoch bigint default null
)
returns table(applied boolean, new_revision bigint)
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  target public.memory_files%rowtype;
  consolidation public.memory_consolidation_states%rowtype;
  activity public.memory_conversation_activity%rowtype;
begin
  if not authz.is_trusted_caller() then
    perform authz.assert_actor(p_updated_by);
    if p_source is distinct from 'manual'
      or p_source_surface is not null or p_source_chat_id is not null
      or p_source_job_id is not null or p_consolidation_state_id is not null
      or p_consolidation_generation is not null
      or p_conversation_generation is not null or p_source_epoch is not null
    then
      raise exception 'only manual memory edits are allowed' using errcode = '42501';
    end if;
    if not authz.role_at_least(authz.memory_file_role(p_memory_file_id), 'editor') then
      raise exception 'you cannot edit this memory' using errcode = '42501';
    end if;
  end if;
  if p_source not in ('manual', 'curator') then
    raise exception using errcode = '22023', message = 'invalid_memory_source';
  end if;
  if p_size_bytes < 0 or p_size_bytes > 16384 then
    raise exception using errcode = '22023', message = 'memory_content_too_large';
  end if;
  if p_source = 'curator' then
    if p_consolidation_state_id is null
      or p_consolidation_generation is null
      or p_conversation_generation is null
      or p_source_surface is null
      or p_source_chat_id is null
      or p_source_epoch is null
    then
      raise exception using errcode = '22023', message = 'memory_curator_fence_required';
    end if;
    perform locked.locked_project_id
    from public.lock_memory_conversation_source(
      p_source_surface, p_source_chat_id, p_updated_by
    ) locked;
    if not found then
      raise exception using errcode = 'P0001', message = 'memory_job_superseded';
    end if;
    select * into activity from public.memory_conversation_activity
    where surface = p_source_surface and conversation_id = p_source_chat_id
    for update;
    if not found
      or activity.deleted_at is not null
      or activity.source_epoch <> p_source_epoch
      or activity.generation <> p_conversation_generation
    then
      raise exception using errcode = 'P0001', message = 'memory_job_superseded';
    end if;
    if activity.quiet_until is null
      or activity.quiet_until > now()
      or exists (
        select 1 from public.memory_conversation_turn_leases lease
        where lease.surface = p_source_surface
          and lease.conversation_id = p_source_chat_id
          and lease.expires_at > now()
      )
    then
      raise exception using errcode = '55000', message = 'memory_conversation_not_quiet';
    end if;
    select * into consolidation from public.memory_consolidation_states
    where id = p_consolidation_state_id for update;
    if not found
      or consolidation.generation <> p_consolidation_generation
      or consolidation.conversation_generation <> p_conversation_generation
      or consolidation.surface <> p_source_surface
      or consolidation.conversation_id <> p_source_chat_id
      or consolidation.source_epoch <> p_source_epoch
      or consolidation.actor_user_id is distinct from p_updated_by
    then
      raise exception using errcode = 'P0001', message = 'memory_job_superseded';
    end if;
  end if;

  select * into target from public.memory_files
  where id = p_memory_file_id
  for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'memory_file_not_found';
  end if;

  if p_source_job_id is not null
    and target.last_source_job_id = p_source_job_id
  then
    return query select false, target.revision;
    return;
  end if;

  if p_source = 'curator' then
    if (target.scope = 'user' and target.user_id <> consolidation.actor_user_id)
      or (target.scope = 'project' and target.project_id is distinct from consolidation.project_id)
    then
      raise exception using errcode = 'P0001', message = 'memory_job_superseded';
    end if;
    if target.scope = 'user'
      and not public.memory_source_allows_app_memory(
        p_source_surface, p_source_chat_id, p_updated_by, activity.project_id
      )
    then
      raise exception using errcode = 'P0001', message = 'memory_scope_ineligible';
    end if;
    if target.scope = 'user'
      and target.org_id is distinct from
        public.memory_source_org_id(p_source_surface, p_source_chat_id)
    then
      raise exception using errcode = 'P0001', message = 'memory_scope_ineligible';
    end if;
  end if;

  if not target.enabled then
    raise exception using errcode = 'P0001', message = 'memory_disabled';
  end if;
  if target.epoch <> p_expected_epoch then
    raise exception using errcode = 'P0001', message = 'memory_epoch_conflict';
  end if;
  if target.revision <> p_expected_revision then
    raise exception using errcode = 'P0001', message = 'memory_revision_conflict';
  end if;

  if target.content_sha256 is not distinct from p_content_sha256 then
    if p_source_job_id is not null then
      update public.memory_files
      set last_source_job_id = p_source_job_id
      where id = p_memory_file_id;
      insert into public.memory_consolidation_results(
        job_id, memory_file_id, scope, outcome, revision
      ) values (
        p_source_job_id, target.id, target.scope, 'no_change', target.revision
      ) on conflict (job_id, memory_file_id) do update
        set outcome = excluded.outcome,
            revision = excluded.revision,
            created_at = now();
    end if;
    return query select false, target.revision;
    return;
  end if;

  update public.memory_files
  set content = p_content,
      content_sha256 = p_content_sha256,
      size_bytes = p_size_bytes,
      revision = target.revision + 1,
      status = case
        when p_source = 'manual' and target.status = 'failed' then 'idle'
        else target.status
      end,
      last_error_code = null,
      last_source = p_source,
      last_source_job_id = p_source_job_id,
      updated_by = p_updated_by,
      updated_at = now()
  where id = p_memory_file_id;

  if p_source_job_id is not null then
    insert into public.memory_consolidation_results(
      job_id, memory_file_id, scope, outcome, revision
    ) values (
      p_source_job_id, target.id, target.scope, 'updated', target.revision + 1
    ) on conflict (job_id, memory_file_id) do update
      set outcome = excluded.outcome,
          revision = excluded.revision,
          created_at = now();
  end if;

  return query select true, target.revision + 1;
end;
$$;

-- Conversation turn bookkeeping. The actor is the caller, the conversation
-- one the caller may write to.
create or replace function public.begin_memory_conversation_turn(
  p_surface text,
  p_conversation_id uuid,
  p_actor_user_id uuid,
  p_activity_id uuid,
  p_lease_seconds integer,
  p_quiet_seconds integer
)
returns table(conversation_generation bigint, source_epoch bigint)
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  activity public.memory_conversation_activity%rowtype;
  lease_until timestamptz;
  minimum_quiet_until timestamptz;
begin
  perform authz.assert_actor(p_actor_user_id);
  if p_surface not in ('chat', 'word', 'tabular')
    or p_activity_id is null
    or p_lease_seconds < 60 or p_lease_seconds > 14400
    or p_quiet_seconds < 1 or p_quiet_seconds > 3600
  then
    raise exception using errcode = '22023', message = 'invalid_memory_activity';
  end if;
  if not authz.is_trusted_caller()
    and not authz.can_write_conversation(p_surface, p_conversation_id)
  then
    raise exception using errcode = '42501', message = 'memory_conversation_forbidden';
  end if;
  lease_until := now() + make_interval(secs => p_lease_seconds);
  minimum_quiet_until := now() + make_interval(secs => p_quiet_seconds);

  perform locked.locked_project_id
  from public.lock_memory_conversation_source(
    p_surface, p_conversation_id, p_actor_user_id
  ) locked;
  if not found then
    raise exception using errcode = 'P0001', message = 'memory_conversation_deleted';
  end if;

  insert into public.memory_conversation_activity(
    surface, conversation_id, actor_user_id, quiet_until
  ) values (
    p_surface, p_conversation_id, p_actor_user_id, minimum_quiet_until
  ) on conflict (surface, conversation_id) do nothing;
  select * into activity from public.memory_conversation_activity
  where surface = p_surface and conversation_id = p_conversation_id for update;
  if activity.deleted_at is not null then
    raise exception using errcode = 'P0001', message = 'memory_conversation_deleted';
  end if;

  delete from public.memory_conversation_turn_leases
  where surface = p_surface and conversation_id = p_conversation_id
    and expires_at <= now() - interval '1 day';
  insert into public.memory_conversation_turn_leases(
    surface, conversation_id, activity_id, actor_user_id, expires_at
  ) values (
    p_surface, p_conversation_id, p_activity_id, p_actor_user_id, lease_until
  ) on conflict (surface, conversation_id, activity_id) do update
    set actor_user_id = excluded.actor_user_id,
        expires_at = greatest(
          public.memory_conversation_turn_leases.expires_at,
          excluded.expires_at
        )
    -- A signed-in caller cannot take over another actor's lease by reusing
    -- its activity id.
    where authz.is_trusted_caller()
      or public.memory_conversation_turn_leases.actor_user_id = excluded.actor_user_id;

  update public.memory_conversation_activity
  set quiet_until = greatest(
        coalesce(quiet_until, '-infinity'::timestamptz),
        minimum_quiet_until
      ),
      actor_user_id = p_actor_user_id,
      updated_at = now()
  where surface = p_surface and conversation_id = p_conversation_id;

  update public.db_jobs
  set run_at = greatest(
        run_at,
        least(lease_until, now() + make_interval(secs => p_quiet_seconds))
      )
  where kind = 'memory.consolidate' and status = 'pending'
    and payload->>'surface' = p_surface
    and payload->>'conversationId' = p_conversation_id::text;
  update public.memory_consolidation_states
  set run_after = greatest(
        coalesce(run_after, '-infinity'::timestamptz),
        least(lease_until, now() + make_interval(secs => p_quiet_seconds))
      ),
      updated_at = now()
  where surface = p_surface and conversation_id = p_conversation_id
    and processed_generation < generation;

  return query select activity.generation, activity.source_epoch;
end;
$$;

-- Releasing a turn: only the caller's own lease.
create or replace function public.release_memory_conversation_turn(
  p_surface text,
  p_conversation_id uuid,
  p_activity_id uuid,
  p_quiet_seconds integer
)
returns boolean
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  activity public.memory_conversation_activity%rowtype;
  next_quiet_until timestamptz;
begin
  if p_surface not in ('chat', 'word', 'tabular')
    or p_activity_id is null
    or p_quiet_seconds < 1 or p_quiet_seconds > 3600
  then
    raise exception using errcode = '22023', message = 'invalid_memory_activity';
  end if;
  if not authz.is_trusted_caller() and not exists (
    select 1 from public.memory_conversation_turn_leases lease
    where lease.surface = p_surface
      and lease.conversation_id = p_conversation_id
      and lease.activity_id = p_activity_id
      and lease.actor_user_id = authz.uid()
  ) then
    return false;
  end if;
  next_quiet_until := now() + make_interval(secs => p_quiet_seconds);
  select * into activity from public.memory_conversation_activity
  where surface = p_surface and conversation_id = p_conversation_id for update;
  if not found or activity.deleted_at is not null then return false; end if;
  delete from public.memory_conversation_turn_leases
  where surface = p_surface and conversation_id = p_conversation_id
    and activity_id = p_activity_id;
  if not found then return false; end if;

  update public.memory_conversation_activity
  set quiet_until = greatest(
        coalesce(quiet_until, '-infinity'::timestamptz),
        next_quiet_until
      ),
      updated_at = now()
  where surface = p_surface and conversation_id = p_conversation_id;
  update public.db_jobs
  set run_at = next_quiet_until
  where kind = 'memory.consolidate' and status = 'pending'
    and payload->>'surface' = p_surface
    and payload->>'conversationId' = p_conversation_id::text;
  update public.memory_consolidation_states as pending
  set run_after = greatest(
        coalesce(pending.run_after, '-infinity'::timestamptz),
        next_quiet_until
      ),
      status = case
        when pending.processed_generation < pending.generation
          then 'scheduled'
        else pending.status
      end,
      updated_at = now()
  where pending.surface = p_surface
    and pending.conversation_id = p_conversation_id;
  return true;
end;
$$;

-- Scheduling the curator after a saved turn: the caller schedules their own
-- turn, in a conversation they may write to, and names a project to curate
-- only when they may edit it.
create or replace function public.schedule_memory_consolidation(
  p_surface text,
  p_conversation_id uuid,
  p_actor_user_id uuid,
  p_project_id uuid,
  p_turn_id uuid,
  p_activity_id uuid,
  p_quiet_seconds integer
)
returns table(job_id uuid, generation bigint)
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  state public.memory_consolidation_states%rowtype;
  activity public.memory_conversation_activity%rowtype;
  queued_state public.memory_consolidation_states%rowtype;
  app_file public.memory_files%rowtype;
  project_file public.memory_files%rowtype;
  canonical_project_id uuid;
  terminal_message_at timestamptz;
  terminal_at timestamptz := now();
  next_quiet_until timestamptz;
  next_conversation_generation bigint;
  actor_generation bigint;
  actor_job_id uuid;
  queued_job_id uuid;
  cursor_advances boolean;
  actor_cursor_advances boolean;
  app_turn_eligible boolean;
  app_enabled boolean;
  project_enabled boolean;
  pending_actor_ids uuid[];
  workspace_org_id uuid;
begin
  perform authz.assert_actor(p_actor_user_id);
  if p_surface not in ('chat', 'word', 'tabular')
    or p_turn_id is null or p_activity_id is null
    or p_quiet_seconds < 1 or p_quiet_seconds > 3600
  then
    raise exception using errcode = '22023', message = 'invalid_memory_turn';
  end if;
  if not authz.is_trusted_caller() then
    if not authz.can_write_conversation(p_surface, p_conversation_id) then
      raise exception using errcode = '42501', message = 'memory_conversation_forbidden';
    end if;
    if p_project_id is not null
      and not authz.role_at_least(authz.project_role(p_project_id), 'editor')
    then
      raise exception using errcode = '42501', message = 'memory_project_forbidden';
    end if;
  end if;
  next_quiet_until := terminal_at + make_interval(secs => p_quiet_seconds);

  select locked.locked_project_id into canonical_project_id
  from public.lock_memory_conversation_source(
    p_surface, p_conversation_id, p_actor_user_id
  ) locked;
  if not found then return; end if;
  if p_surface = 'chat' then
    select message.created_at into terminal_message_at
    from public.chat_messages message
    where message.id = p_turn_id and message.chat_id = p_conversation_id
      and message.role = 'assistant' and message.content is not null
      and message.memory_input_message_id is not null
      and (
        message.author_user_id is null
        or message.author_user_id = p_actor_user_id
        or message.content @> jsonb_build_array(jsonb_build_object(
          'type', 'ask_inputs_response', 'author_user_id', p_actor_user_id
        ))
      )
    for key share;
  elsif p_surface = 'word' then
    select message.created_at into terminal_message_at
    from public.word_chat_messages message
    where message.id = p_turn_id and message.chat_id = p_conversation_id
      and message.role = 'assistant' and message.content is not null
      and message.memory_input_message_id is not null
      and (
        message.author_user_id is null
        or message.author_user_id = p_actor_user_id
        or message.content @> jsonb_build_array(jsonb_build_object(
          'type', 'ask_inputs_response', 'author_user_id', p_actor_user_id
        ))
      )
    for key share;
  else
    select message.created_at into terminal_message_at
    from public.tabular_review_chat_messages message
    where message.id = p_turn_id and message.chat_id = p_conversation_id
      and message.role = 'assistant' and message.content is not null
      and message.memory_input_message_id is not null
      and (
        message.author_user_id is null
        or message.author_user_id = p_actor_user_id
        or message.content @> jsonb_build_array(jsonb_build_object(
          'type', 'ask_inputs_response', 'author_user_id', p_actor_user_id
        ))
      )
    for key share;
  end if;
  if terminal_message_at is null then return; end if;
  if p_project_id is not null and p_project_id is distinct from canonical_project_id then
    raise exception using errcode = '22023', message = 'invalid_memory_project';
  end if;
  app_turn_eligible := public.memory_source_allows_app_memory(
    p_surface, p_conversation_id, p_actor_user_id, canonical_project_id
  );

  insert into public.memory_conversation_activity(
    surface, conversation_id, actor_user_id, quiet_until
  ) values (
    p_surface, p_conversation_id, p_actor_user_id, next_quiet_until
  ) on conflict (surface, conversation_id) do nothing;
  select * into activity from public.memory_conversation_activity current_activity
  where current_activity.surface = p_surface
    and current_activity.conversation_id = p_conversation_id
  for update;
  if not found or activity.deleted_at is not null then return; end if;

  delete from public.memory_conversation_turn_leases lease
  where lease.surface = p_surface
    and lease.conversation_id = p_conversation_id
    and lease.activity_id = p_activity_id
    and lease.actor_user_id is not distinct from p_actor_user_id;
  if not found then return; end if;
  if p_surface = 'chat' then
    update public.chat_messages message
    set memory_eligible_at = terminal_at,
        memory_app_eligible_at = case
          when app_turn_eligible then terminal_at else null end
    where message.id = p_turn_id and message.chat_id = p_conversation_id;
  elsif p_surface = 'word' then
    update public.word_chat_messages message
    set memory_eligible_at = terminal_at,
        memory_app_eligible_at = case
          when app_turn_eligible then terminal_at else null end
    where message.id = p_turn_id and message.chat_id = p_conversation_id;
  else
    update public.tabular_review_chat_messages message
    set memory_eligible_at = terminal_at,
        memory_app_eligible_at = case
          when app_turn_eligible then terminal_at else null end
    where message.id = p_turn_id and message.chat_id = p_conversation_id;
  end if;
  delete from public.memory_conversation_turn_leases lease
  where lease.surface = p_surface
    and lease.conversation_id = p_conversation_id
    and lease.expires_at <= terminal_at;

  cursor_advances := activity.latest_turn_message_at is null
    or (terminal_message_at, p_turn_id) >
       (activity.latest_turn_message_at, activity.latest_turn_id);
  next_conversation_generation := activity.generation + 1;
  update public.memory_conversation_activity current_activity
  set generation = next_conversation_generation,
      latest_turn_id = case when cursor_advances
        then p_turn_id else current_activity.latest_turn_id end,
      latest_turn_message_at = case when cursor_advances
        then terminal_message_at else current_activity.latest_turn_message_at end,
      latest_turn_completed_at = terminal_at,
      latest_turn_actor_user_id = case when cursor_advances
        then p_actor_user_id else current_activity.latest_turn_actor_user_id end,
      project_id = case
        when current_activity.project_id is distinct from canonical_project_id
          then canonical_project_id
        else current_activity.project_id
      end,
      project_curator_actor_user_id = case
        when canonical_project_id is null then null
        when p_project_id is not null then p_actor_user_id
        when current_activity.project_id is distinct from canonical_project_id then null
        else current_activity.project_curator_actor_user_id
      end,
      quiet_until = next_quiet_until,
      actor_user_id = p_actor_user_id,
      updated_at = terminal_at
  where current_activity.surface = p_surface
    and current_activity.conversation_id = p_conversation_id
  returning current_activity.* into activity;

  insert into public.memory_consolidation_states(
    surface, conversation_id, actor_user_id, project_id, source_epoch
  ) values (
    p_surface, p_conversation_id, p_actor_user_id, p_project_id,
    activity.source_epoch
  ) on conflict (surface, conversation_id, actor_user_id) do nothing;
  select * into state from public.memory_consolidation_states current_state
  where current_state.surface = p_surface
    and current_state.conversation_id = p_conversation_id
    and current_state.actor_user_id = p_actor_user_id
  for update;
  if not found then
    raise exception using errcode = 'P0001', message = 'memory_state_missing';
  end if;

  actor_cursor_advances := state.latest_terminal_message_at is null
    or (terminal_message_at, p_turn_id) >
       (state.latest_terminal_message_at, state.latest_turn_id);
  actor_generation := state.generation + 1;
  update public.memory_consolidation_states current_state
  set generation = actor_generation,
      conversation_generation = next_conversation_generation,
      source_epoch = activity.source_epoch,
      latest_turn_id = case when actor_cursor_advances
        then p_turn_id else current_state.latest_turn_id end,
      latest_terminal_message_at = case when actor_cursor_advances
        then terminal_message_at else current_state.latest_terminal_message_at end,
      latest_terminal_at = terminal_at,
      project_id = case when p_project_id is not null
        then p_project_id else current_state.project_id end,
      run_after = next_quiet_until,
      status = 'idle',
      last_error_code = null,
      updated_at = terminal_at
  where current_state.id = state.id;

  update public.memory_consolidation_states rearmed
  set generation = rearmed.generation + 1,
      conversation_generation = next_conversation_generation,
      source_epoch = activity.source_epoch,
      run_after = next_quiet_until,
      status = 'idle',
      last_error_code = null,
      updated_at = terminal_at
  where rearmed.surface = p_surface
    and rearmed.conversation_id = p_conversation_id
    and rearmed.id <> state.id
    and rearmed.latest_turn_id is not null
    and (
      rearmed.processed_generation < rearmed.generation
      or rearmed.actor_user_id = activity.project_curator_actor_user_id
    );

  workspace_org_id := public.memory_source_org_id(p_surface, p_conversation_id);
  -- Every pending actor's file, not only the caller's: the unchecked form.
  perform public.ensure_user_memory_file_unchecked(pending.actor_user_id, workspace_org_id)
  from (
    select distinct candidate.actor_user_id
    from public.memory_consolidation_states candidate
    where candidate.surface = p_surface
      and candidate.conversation_id = p_conversation_id
      and candidate.latest_turn_id is not null
      and candidate.processed_generation < candidate.generation
  ) pending;
  if activity.project_id is not null then
    insert into public.memory_files(scope, project_id, enabled)
    values ('project', activity.project_id, true)
    on conflict do nothing;
  end if;

  select coalesce(array_agg(distinct pending.actor_user_id), '{}')
  into pending_actor_ids
  from public.memory_consolidation_states pending
  where pending.surface = p_surface
    and pending.conversation_id = p_conversation_id
    and pending.latest_turn_id is not null
    and pending.processed_generation < pending.generation;
  perform memory_file.id
  from public.memory_files memory_file
  where memory_file.id in (
      select locked_user_file.id from public.memory_files locked_user_file
      where locked_user_file.scope = 'user'
        and locked_user_file.user_id = any(pending_actor_ids)
        and locked_user_file.org_id is not distinct from workspace_org_id
      union all
      select locked_project_file.id
      from public.memory_files locked_project_file
      where locked_project_file.scope = 'project'
        and locked_project_file.project_id = activity.project_id
    )
  order by memory_file.id
  for update;

  for queued_state in
    select pending.* from public.memory_consolidation_states pending
    where pending.surface = p_surface
      and pending.conversation_id = p_conversation_id
      and pending.latest_turn_id is not null
      and pending.processed_generation < pending.generation
    order by pending.actor_user_id, pending.id
    for update
  loop
    select * into app_file from public.memory_files memory_file
    where memory_file.scope = 'user'
      and memory_file.user_id = queued_state.actor_user_id
      and memory_file.org_id is not distinct from workspace_org_id;
    app_enabled := coalesce(app_file.enabled, false)
      and public.memory_source_allows_app_memory(
        p_surface, p_conversation_id, queued_state.actor_user_id,
        activity.project_id
      );
    project_enabled := false;
    if activity.project_id is not null
      and queued_state.actor_user_id = activity.project_curator_actor_user_id
      and queued_state.project_id = activity.project_id
    then
      select * into project_file from public.memory_files memory_file
      where memory_file.scope = 'project'
        and memory_file.project_id = activity.project_id;
      project_enabled := coalesce(project_file.enabled, false);
    end if;

    if not app_enabled and not project_enabled then
      update public.memory_consolidation_states finished_state
      set processed_generation = queued_state.generation,
          status = 'idle', updated_at = terminal_at
      where finished_state.id = queued_state.id;
      continue;
    end if;

    queued_job_id := gen_random_uuid();
    insert into public.db_jobs(
      id, kind, payload, max_attempts, run_at, dedupe_key
    ) values (
      queued_job_id,
      'memory.consolidate',
      jsonb_build_object(
        'stateId', queued_state.id,
        'generation', queued_state.generation,
        'surface', queued_state.surface,
        'conversationId', queued_state.conversation_id,
        'actorUserId', queued_state.actor_user_id,
        'projectId', queued_state.project_id,
        'turnId', queued_state.latest_turn_id,
        'terminalAt', queued_state.latest_terminal_at,
        'projectTurnId', activity.latest_turn_id,
        'projectTerminalAt', activity.latest_turn_completed_at,
        'conversationGeneration', next_conversation_generation,
        'sourceEpoch', queued_state.source_epoch,
        'appEpoch', case when app_enabled then app_file.epoch else null end,
        'appOrgId', case when app_enabled then app_file.org_id else null end,
        'projectEpoch', case when project_enabled then project_file.epoch else null end
      ),
      5,
      next_quiet_until,
      'memory:' || queued_state.id::text || ':' ||
        queued_state.generation::text || ':' || next_conversation_generation::text
    );
    update public.memory_consolidation_states scheduled_state
    set status = 'scheduled', updated_at = terminal_at
    where scheduled_state.id = queued_state.id;
    if app_enabled then
      update public.memory_files memory_file
      set status = case when memory_file.status = 'processing'
        then memory_file.status else 'scheduled' end
      where memory_file.id = app_file.id;
    end if;
    if project_enabled then
      update public.memory_files memory_file
      set status = case when memory_file.status = 'processing'
        then memory_file.status else 'scheduled' end
      where memory_file.id = project_file.id;
    end if;
    if queued_state.id = state.id then actor_job_id := queued_job_id; end if;
  end loop;

  if actor_job_id is not null then
    return query select actor_job_id, actor_generation;
  end if;
end;
$$;

-- Organization content purge (DELETE /orgs/:orgId/data/:kind, owner only).
-- The chats and memory files it reaches belong to other members, so a
-- signed-in owner reaches them only through these.
create or replace function public.purge_org_chats(p_org_id uuid, p_actor_id uuid)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
  v_total integer := 0;
begin
  perform authz.assert_mfa_if_enrolled();
  perform authz.assert_actor(p_actor_id);
  if not authz.is_trusted_caller() and not authz.is_org_owner(p_org_id) then
    raise exception 'only an organization owner can delete its chats' using errcode = '42501';
  end if;
  delete from public.chats c
  where c.id in (
    select c2.id from public.chats c2
    where c2.org_id = p_org_id
       or c2.project_id in (select p.id from public.projects p where p.org_id = p_org_id)
    limit 500
  );
  get diagnostics v_count = row_count;
  v_total := v_total + v_count;
  delete from public.tabular_review_chats t
  where t.id in (
    select t2.id from public.tabular_review_chats t2
    where t2.review_id in (select r.id from public.tabular_reviews r where r.org_id = p_org_id)
    limit 500
  );
  get diagnostics v_count = row_count;
  return v_total + v_count;
end;
$$;

create or replace function public.wipe_org_memories(p_org_id uuid, p_actor_id uuid)
 returns integer
 language plpgsql
 security definer
 set search_path to ''
as $$
declare
  v_file uuid;
  v_count integer := 0;
begin
  perform authz.assert_mfa_if_enrolled();
  perform authz.assert_actor(p_actor_id);
  if not authz.is_trusted_caller() and not authz.is_org_owner(p_org_id) then
    raise exception 'only an organization owner can delete its memory' using errcode = '42501';
  end if;
  for v_file in
    select f.id from public.memory_files f
    where (f.scope = 'user' and f.org_id = p_org_id)
       or (f.scope = 'project' and f.project_id in (
            select p.id from public.projects p where p.org_id = p_org_id))
    order by f.id
  loop
    perform public.wipe_memory_file_unchecked(v_file, null, null, 'wipe');
    v_count := v_count + 1;
  end loop;
  return v_count;
end;
$$;

revoke all on function
  public.ensure_user_memory_file(uuid, uuid),
  public.ensure_project_memory_file(uuid),
  public.wipe_memory_file(uuid, boolean, uuid, text),
  public.wipe_memory_files(uuid[], boolean, uuid, text),
  public.delete_user_private_memories(uuid, uuid),
  public.enable_memory_file(uuid, uuid),
  public.write_memory_file(uuid, bigint, bigint, text, text, integer, text, uuid, text, uuid, uuid, uuid, bigint, bigint, bigint),
  public.begin_memory_conversation_turn(text, uuid, uuid, uuid, integer, integer),
  public.release_memory_conversation_turn(text, uuid, uuid, integer),
  public.schedule_memory_consolidation(text, uuid, uuid, uuid, uuid, uuid, integer),
  public.purge_org_chats(uuid, uuid),
  public.wipe_org_memories(uuid, uuid)
from public, anon;
grant execute on function
  public.ensure_user_memory_file(uuid, uuid),
  public.ensure_project_memory_file(uuid),
  public.wipe_memory_file(uuid, boolean, uuid, text),
  public.wipe_memory_files(uuid[], boolean, uuid, text),
  public.delete_user_private_memories(uuid, uuid),
  public.enable_memory_file(uuid, uuid),
  public.write_memory_file(uuid, bigint, bigint, text, text, integer, text, uuid, text, uuid, uuid, uuid, bigint, bigint, bigint),
  public.begin_memory_conversation_turn(text, uuid, uuid, uuid, integer, integer),
  public.release_memory_conversation_turn(text, uuid, uuid, integer),
  public.schedule_memory_consolidation(text, uuid, uuid, uuid, uuid, uuid, integer),
  public.purge_org_chats(uuid, uuid),
  public.wipe_org_memories(uuid, uuid)
to authenticated, service_role;

-- Worker-only memory functions stay with the secret key.
revoke all on function
  public.lock_memory_conversation_source(text, uuid, uuid),
  public.memory_source_org_id(text, uuid),
  public.memory_project_is_private(uuid),
  public.memory_source_allows_app_memory(text, uuid, uuid, uuid),
  public.set_memory_consolidation_status(uuid, bigint, text, text, boolean),
  public.refresh_memory_file_status(uuid, bigint, uuid, text, text),
  public.initialize_new_user_memory(),
  public.fence_memory_conversation_delete()
from public, anon, authenticated;

-- A pure predicate other overview functions use; harmless, but never anon.
revoke all on function public.workspace_matches(text, uuid) from public, anon;
grant execute on function public.workspace_matches(text, uuid) to authenticated, service_role;

notify pgrst, 'reload schema';
