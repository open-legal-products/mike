-- Migration date: 2026-12-16

-- Projects as the signed-in user.
--
-- Opens projects and project_subfolders to the `authenticated` role under
-- row-level security, keeps the two permission tables (project_access_grants
-- and project_org_access_overrides) closed to direct writes, and makes the
-- project functions the backend calls over /rpc safe to call as the user.
--
-- The access rule is the schema's own, public.project_access_role, which
-- encodes the ladder in src/lib/permissions.ts and checkProjectAccess in
-- src/lib/access.ts:
--
--   viewer  reads the project and everything in it
--   editor  edits content and organises folders
--   owner   changes settings, sharing and visibility, and deletes it
--
-- A personal project belongs to its creator and to the addresses it is shared
-- with (project_access_grants). An organization's project is private to its
-- creator until it is opened to the organization (every member is an editor)
-- or shared with members (project_org_access_overrides, which can also deny).
-- Organization owners own what is public and what has no owner left. An
-- archived project, or one in a deleted organization, grants nothing.
--
-- Depends on 20261216_01_authz_foundation.sql and 20261216_02_authz_verdicts.sql.
-- Safe to re-run.

-- ---------------------------------------------------------------------------
-- Verdict helpers
-- ---------------------------------------------------------------------------

-- Every project the caller can open, with the role they hold. The same answer
-- as public.project_list_access(caller, caller's confirmed address) (see
-- rlsProjects.supabase.test.ts, which compares the two), computed as one
-- set-based query instead of one project_access_role call per candidate:
-- authz.project_ids() takes about 0.8 s for the owner of an organization with
-- 3,000 projects, this takes about 6 ms. Policies on tables that are listed in
-- bulk use this one.
create or replace function authz.accessible_projects()
returns table (project_id uuid, role text)
language sql
stable
security definer
set search_path = ''
as $$
  with me as materialized (
    select authz.uid() as id, authz.email() as email
  ),
  ladder as (
    -- Personal projects the caller created.
    select p.id, 'owner'::text as role
    from me
    join public.projects p on p.user_id = me.id
    where p.org_id is null and p.archived_at is null
    union all
    -- Personal projects shared with the caller's confirmed address.
    select p.id, g.role
    from me
    join public.project_access_grants g on g.email = me.email
    join public.projects p on p.id = g.project_id
    where me.email <> ''
      and p.org_id is null
      and p.archived_at is null
      and p.user_id is distinct from me.id
    union all
    -- Projects of live organizations the caller belongs to. Only rows the
    -- ladder can admit are candidates: the caller's own, public ones, any
    -- with an override for the caller, and all of them for an org owner.
    select p.id,
      case
        when p.user_id = m.user_id then 'owner'
        when m.role = 'owner' and (
          p.visibility = 'organization'
          or (
            not exists (
              select 1 from public.org_members creator
              where creator.org_id = p.org_id and creator.user_id = p.user_id
            )
            and not exists (
              select 1 from public.project_org_access_overrides oo
              where oo.project_id = p.id and oo.role = 'owner'
            )
          )
        ) then 'owner'
        when ov.role = 'deny' then null
        when ov.role in ('owner', 'editor', 'viewer') then ov.role
        when p.visibility = 'organization' then 'editor'
        else null
      end
    from me
    join public.org_members m on m.user_id = me.id
    join public.organizations o on o.id = m.org_id and o.deleted_at is null
    join public.projects p on p.org_id = m.org_id and p.archived_at is null
    left join public.project_org_access_overrides ov
      on ov.project_id = p.id and ov.org_id = p.org_id and ov.user_id = m.user_id
    where p.user_id = m.user_id
       or p.visibility = 'organization'
       or m.role = 'owner'
       or ov.role is not null
  ),
  opened as (
    -- Private work an organization administrator opened on the record.
    select p.id,
      public.org_private_access_role(p.org_id, 'project', p.id, me.id::text) as role
    from me
    join public.org_private_content_access a
      on a.user_id = me.id and a.kind = 'project'
    join public.projects p on p.id = a.item_id
  )
  select coalesce(l.id, x.id), coalesce(l.role, x.role)
  from (select * from ladder where ladder.role is not null) l
  full join opened x on x.id = l.id
  where coalesce(l.role, x.role) is not null;
$$;

-- Ids only, for policies:  using (project_id in (select authz.accessible_project_ids()))
create or replace function authz.accessible_project_ids()
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select a.project_id from authz.accessible_projects() a;
$$;

-- A folder's parent must be a folder of the same project, and never the
-- folder itself or one of its descendants (a cycle).
create or replace function authz.project_folder_parent_ok(
  p_project_id uuid,
  p_parent_id uuid,
  p_folder_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  with recursive ancestors(id, parent_id, depth) as (
    select f.id, f.parent_folder_id, 1
    from public.project_subfolders f
    where f.id = p_parent_id and f.project_id = p_project_id
    union
    select f.id, f.parent_folder_id, a.depth + 1
    from public.project_subfolders f
    join ancestors a on f.id = a.parent_id
    where a.depth < 10000
  )
  select p_parent_id is null
    or (
      exists (select 1 from ancestors where ancestors.id = p_parent_id)
      and (
        p_folder_id is null
        or not exists (select 1 from ancestors where ancestors.id = p_folder_id)
      )
    );
$$;

-- deleteProjectFolder (modules/projects/projects.folders.ts): an owner may
-- delete any folder; an editor only a subtree holding no document somebody
-- else created (a document without a creator counts as somebody else's).
create or replace function authz.project_folder_delete_allowed(p_folder_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((
    select case authz.project_role(f.project_id)
      when 'owner' then true
      when 'editor' then not exists (
        with recursive tree(id) as (
          select p_folder_id
          union
          select c.id
          from public.project_subfolders c
          join tree t on c.parent_folder_id = t.id
        )
        select 1
        from public.documents d
        join tree t on d.folder_id = t.id
        where d.user_id is distinct from authz.uid()
      )
      else false
    end
    from public.project_subfolders f
    where f.id = p_folder_id
  ), false);
$$;

revoke all on function
  authz.accessible_projects(),
  authz.accessible_project_ids(),
  authz.project_folder_parent_ok(uuid, uuid, uuid),
  authz.project_folder_delete_allowed(uuid)
from public, anon;

grant execute on function
  authz.accessible_projects(),
  authz.accessible_project_ids(),
  authz.project_folder_parent_ok(uuid, uuid, uuid),
  authz.project_folder_delete_allowed(uuid)
to authenticated, service_role;

-- The role a given user holds on a project, for the guarded write functions
-- below. Internal: callers bind p_actor_id to the caller first (a signed-in
-- user can only ask about themselves; the trusted path names the actor). The
-- address is the actor's confirmed one, read from auth.users.
create or replace function public.project_actor_role(p_project_id uuid, p_actor_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select public.project_access_role(
    p.id,
    p.user_id,
    p.org_id,
    p_actor_id::text,
    coalesce((
      select lower(u.email) from auth.users u
      where u.id = p_actor_id
        and u.email is not null
        and u.email_confirmed_at is not null
    ), '')
  )
  from public.projects p
  where p.id = p_project_id;
$$;

revoke all on function public.project_actor_role(uuid, uuid) from public, anon, authenticated;
grant execute on function public.project_actor_role(uuid, uuid) to service_role;

-- ---------------------------------------------------------------------------
-- Rule functions stay internal
-- ---------------------------------------------------------------------------
--
-- They take the user to judge as a parameter, so they are never endpoints.
-- The authz helpers and the guarded functions below call them as their owner.

revoke all on function public.project_access_role(uuid, uuid, uuid, text, text) from public, anon, authenticated;
revoke all on function public.project_is_ownerless(uuid, uuid, uuid) from public, anon, authenticated;
revoke all on function public.project_list_access(text, text, text) from public, anon, authenticated;
revoke all on function public.project_access_scope(uuid, uuid, text) from public, anon, authenticated;
grant execute on function
  public.project_access_role(uuid, uuid, uuid, text, text),
  public.project_is_ownerless(uuid, uuid, uuid),
  public.project_list_access(text, text, text),
  public.project_access_scope(uuid, uuid, text)
to service_role;

-- ---------------------------------------------------------------------------
-- Trigger functions on the project tables
-- ---------------------------------------------------------------------------
--
-- Triggers now fire as the user. Each of these reads or writes a table the
-- user has no rights on (or locks a row FOR UPDATE / KEY SHARE, which needs
-- UPDATE privilege), so each runs as its owner with a fixed search_path. None
-- takes direction from a column the user controls beyond the row being
-- written: each touches only rows keyed by that row's own id, or validates.

create or replace function public.clear_org_private_item_access()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'DELETE'
     or new.org_id is distinct from old.org_id
     or new.user_id is distinct from old.user_id
     or new.archived_at is distinct from old.archived_at then
    delete from public.org_private_content_access
    where kind = tg_argv[0] and item_id = old.id;
  end if;
  return coalesce(new, old);
end;
$$;

create or replace function public.org_archive_deleted_item()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.org_departure_archives where kind = tg_argv[0] and item_id = old.id;
  return old;
end;
$$;

create or replace function public.cleanup_inherited_direct_grants()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_table_name = 'projects' then
    if new.org_id is not null then
      delete from public.project_access_grants where project_id = new.id;
    end if;
    delete from public.project_org_access_overrides
    where project_id = new.id and org_id is distinct from new.org_id;
  elsif tg_table_name = 'chats' then
    if new.project_id is not null then
      delete from public.chat_access_grants where chat_id = new.id;
    end if;
  elsif tg_table_name = 'tabular_reviews' then
    if new.project_id is not null then
      delete from public.tabular_review_access_grants where tabular_review_id = new.id;
    end if;
  elsif tg_table_name = 'skills' then
    if new.org_id is not null then
      delete from public.skill_shares where skill_id = new.id;
    end if;
    delete from public.skill_org_access_overrides
    where skill_id = new.id and org_id is distinct from new.org_id;
  end if;
  return new;
end;
$$;

create or replace function public.require_active_organization()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and old.org_id is not null then
    perform 1 from public.organizations where id = old.org_id and deleted_at is null for key share;
    if not found then raise exception 'Organization is unavailable' using errcode = '23514'; end if;
  end if;
  if new.org_id is not null then
    perform 1 from public.organizations where id = new.org_id and deleted_at is null for key share;
    if not found then raise exception 'Organization is unavailable' using errcode = '23514'; end if;
  end if;
  return new;
end;
$$;

-- Fires on documents, chats and tabular_reviews: a child of a project takes
-- the project's organization. Reading (and key-share locking) the project
-- must not depend on the writer's own rights to the project row; the child
-- table's own policies decide whether the write is allowed at all.
create or replace function public.sync_project_child_org_id()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare parent_org_id uuid;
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

create or replace function public.validate_direct_access_scope()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare invalid_scope boolean;
begin
  case tg_table_name
    when 'project_access_grants' then
      select (p.org_id is not null or p.archived_at is not null) into invalid_scope
      from public.projects p where p.id = new.project_id for update;
    when 'chat_access_grants' then
      select (c.project_id is not null or c.archived_at is not null) into invalid_scope
      from public.chats c where c.id = new.chat_id for update;
    when 'tabular_review_access_grants' then
      select (tr.project_id is not null or tr.archived_at is not null) into invalid_scope
      from public.tabular_reviews tr where tr.id = new.tabular_review_id for update;
    when 'skill_shares' then
      select (w.org_id is not null or w.archived_at is not null) into invalid_scope
      from public.skills w where w.id = new.skill_id for update;
    else
      raise exception 'Unsupported direct access table';
  end case;
  if coalesce(invalid_scope, true) then
    raise exception 'Direct grants are not allowed for organization or inherited content'
      using errcode = '23514';
  end if;
  return new;
end;
$$;

create or replace function public.validate_org_access_override()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare resource_org_id uuid;
declare resource_creator_id uuid;
declare resource_visibility text;
declare member_role text;
declare archived timestamptz;
begin
  case tg_table_name
    when 'project_org_access_overrides' then
      select p.org_id, p.user_id, p.visibility, p.archived_at
        into resource_org_id, resource_creator_id, resource_visibility, archived
      from public.projects p where p.id = new.project_id for update;
    when 'skill_org_access_overrides' then
      select w.org_id, w.user_id, w.visibility, w.archived_at
        into resource_org_id, resource_creator_id, resource_visibility, archived
      from public.skills w where w.id = new.skill_id for update;
    when 'playbook_org_access_overrides' then
      -- Playbooks are never archived.
      select b.org_id, b.user_id, b.visibility, null::timestamptz
        into resource_org_id, resource_creator_id, resource_visibility, archived
      from public.playbooks b where b.id = new.playbook_id for update;
    else
      raise exception 'Unsupported organization override table';
  end case;

  if archived is not null then
    raise exception 'Archived work must be restored by an organization owner' using errcode = '23514';
  end if;
  if resource_org_id is null or resource_org_id is distinct from new.org_id then
    raise exception 'Organization override does not match the resource organization'
      using errcode = '23514';
  end if;
  if resource_creator_id = new.user_id then
    raise exception 'The creator is always an owner'
      using errcode = '23514';
  end if;
  select m.role into member_role
  from public.org_members m
  where m.org_id = new.org_id and m.user_id = new.user_id
  for key share;
  if not found then
    raise exception 'Organization access overrides require active membership'
      using errcode = '23514';
  end if;
  -- An organization owner owns every public item, so there is nothing to
  -- give or deny them there. A private item is not theirs unless shared, so
  -- there they are given a role like any other member.
  if member_role = 'owner' and resource_visibility = 'organization' then
    raise exception 'Organization owners always own a public item'
      using errcode = '23514';
  end if;
  return new;
end;
$$;

-- Fires on org_members: a member promoted to organization owner needs no
-- override on a public item any more.
create or replace function public.cleanup_org_admin_access_overrides()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.role = 'owner' then
    delete from public.project_org_access_overrides o
    using public.projects p
    where o.org_id = new.org_id and o.user_id = new.user_id
      and p.id = o.project_id and p.visibility = 'organization';
    delete from public.skill_org_access_overrides o
    using public.skills w
    where o.org_id = new.org_id and o.user_id = new.user_id
      and w.id = o.skill_id and w.visibility = 'organization';
    delete from public.playbook_org_access_overrides o
    using public.playbooks b
    where o.org_id = new.org_id and o.user_id = new.user_id
      and b.id = o.playbook_id and b.visibility = 'organization';
  end if;
  return new;
end;
$$;

revoke all on function
  public.clear_org_private_item_access(),
  public.org_archive_deleted_item(),
  public.cleanup_inherited_direct_grants(),
  public.require_active_organization(),
  public.sync_project_child_org_id(),
  public.validate_direct_access_scope(),
  public.validate_org_access_override(),
  public.cleanup_org_admin_access_overrides()
from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- projects: open, bounded by policies
-- ---------------------------------------------------------------------------
--
-- Read: any role. Change: owners only, and only the settings the app edits
-- (updateProject): name, cm_number, practice, visibility, updated_at. The
-- creator (user_id), the organization (org_id), the archive mark and the
-- creation time are not writable at all, so a project cannot be moved to
-- another owner or workspace, or taken out of an organization's archive, by
-- an update. Create: only through create_project_with_memory. Delete: owners.

alter table public.projects enable row level security;
revoke all on public.projects from anon, authenticated;
grant select, delete on public.projects to authenticated;
grant update (name, cm_number, practice, visibility, updated_at) on public.projects to authenticated;

drop policy if exists projects_select_member on public.projects;
create policy projects_select_member on public.projects
  for select to authenticated
  using (id in (select authz.accessible_project_ids()));

drop policy if exists projects_update_owner on public.projects;
create policy projects_update_owner on public.projects
  for update to authenticated
  using (authz.project_role(id) = 'owner')
  with check (authz.project_role(id) = 'owner');

drop policy if exists projects_delete_owner on public.projects;
create policy projects_delete_owner on public.projects
  for delete to authenticated
  using (authz.project_role(id) = 'owner');

-- ---------------------------------------------------------------------------
-- project_subfolders: open, bounded by policies
-- ---------------------------------------------------------------------------
--
-- Read: any role on the project. Create, rename and move: editors
-- (docs.organize), as themselves, under a parent in the same project and
-- never into a cycle. Delete: deleteProjectFolder's rule. A folder cannot be
-- moved to another project or re-attributed (project_id and user_id are not
-- updatable).

alter table public.project_subfolders enable row level security;
revoke all on public.project_subfolders from anon, authenticated;
grant select, delete on public.project_subfolders to authenticated;
grant insert (project_id, user_id, name, parent_folder_id) on public.project_subfolders to authenticated;
grant update (name, parent_folder_id, updated_at) on public.project_subfolders to authenticated;

drop policy if exists project_subfolders_select_member on public.project_subfolders;
create policy project_subfolders_select_member on public.project_subfolders
  for select to authenticated
  using (project_id in (select authz.accessible_project_ids()));

drop policy if exists project_subfolders_insert_editor on public.project_subfolders;
create policy project_subfolders_insert_editor on public.project_subfolders
  for insert to authenticated
  with check (
    user_id = (select authz.uid())
    and authz.role_at_least(authz.project_role(project_id), 'editor')
    and authz.project_folder_parent_ok(project_id, parent_folder_id, id)
  );

drop policy if exists project_subfolders_update_editor on public.project_subfolders;
create policy project_subfolders_update_editor on public.project_subfolders
  for update to authenticated
  using (authz.role_at_least(authz.project_role(project_id), 'editor'))
  with check (
    authz.role_at_least(authz.project_role(project_id), 'editor')
    and authz.project_folder_parent_ok(project_id, parent_folder_id, id)
  );

drop policy if exists project_subfolders_delete_editor on public.project_subfolders;
create policy project_subfolders_delete_editor on public.project_subfolders
  for delete to authenticated
  using (authz.project_folder_delete_allowed(id));

-- ---------------------------------------------------------------------------
-- project_access_grants: readable roster, closed to writes
-- ---------------------------------------------------------------------------
--
-- Everyone who can open a personal project sees who it is shared with and at
-- which role (GET /projects/:id/people serves that roster at every tier), and
-- each person sees the grants addressed to their own confirmed address. Who
-- granted it and when changed (created_by, updated_at) is the management
-- surface: owners read full rows through list_project_access_grants. Every
-- change goes through the guarded functions below.

alter table public.project_access_grants enable row level security;
revoke all on public.project_access_grants from anon, authenticated;
grant select (id, project_id, email, role, created_at) on public.project_access_grants to authenticated;

drop policy if exists project_access_grants_select_member on public.project_access_grants;
create policy project_access_grants_select_member on public.project_access_grants
  for select to authenticated
  using (
    email = (select authz.email())
    or project_id in (select authz.accessible_project_ids())
  );

-- ---------------------------------------------------------------------------
-- project_org_access_overrides: readable roster, closed to writes
-- ---------------------------------------------------------------------------
--
-- The organization roster of a project (who holds which role, and who is
-- walled off) is shown to everyone who can open it; each member also sees the
-- overrides that name them. assigned_by and updated_at are not exposed.

alter table public.project_org_access_overrides enable row level security;
revoke all on public.project_org_access_overrides from anon, authenticated;
grant select (id, project_id, org_id, user_id, role, created_at) on public.project_org_access_overrides to authenticated;

drop policy if exists project_org_access_overrides_select_member on public.project_org_access_overrides;
create policy project_org_access_overrides_select_member on public.project_org_access_overrides
  for select to authenticated
  using (
    user_id = (select authz.uid())
    or project_id in (select authz.accessible_project_ids())
  );

-- ---------------------------------------------------------------------------
-- Sharing: the only way to change grants and overrides
-- ---------------------------------------------------------------------------
--
-- Each requires the actor to be an owner of the project (`access.manage`)
-- and repeats the application's validation (src/lib/projectAccess.ts,
-- src/lib/orgAccessOverrides.ts, modules/projects/projects.access.ts).
-- Validation failures raise 22023 with the message the API returns.

create or replace function public.upsert_project_access_grant(
  p_project_id uuid,
  p_email text,
  p_role text,
  p_actor_id uuid
)
returns public.project_access_grants
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_project public.projects;
  v_actor_email text;
  v_row public.project_access_grants;
begin
  perform authz.assert_actor(p_actor_id);
  select * into v_project from public.projects p where p.id = p_project_id;
  if not found
     or public.project_actor_role(p_project_id, p_actor_id) is distinct from 'owner' then
    raise exception 'Only a project owner can change who has access.' using errcode = '42501';
  end if;
  if v_project.org_id is not null then
    raise exception 'Direct grants are not allowed for organization or inherited content'
      using errcode = '22023';
  end if;
  if v_email = '' or position('@' in v_email) = 0 then
    raise exception 'A valid email address is required' using errcode = '22023';
  end if;
  if p_role is null or p_role not in ('owner', 'editor', 'viewer') then
    raise exception 'role must be owner, editor or viewer' using errcode = '22023';
  end if;
  select lower(u.email) into v_actor_email
  from auth.users u
  where u.id = p_actor_id and u.email_confirmed_at is not null;
  if v_email = v_actor_email then
    raise exception 'You cannot share a project with yourself.' using errcode = '22023';
  end if;
  if exists (
    select 1 from public.user_profiles up
    where up.user_id = v_project.user_id and lower(btrim(up.email)) = v_email
  ) then
    raise exception 'The project creator already has owner access' using errcode = '22023';
  end if;
  if not exists (select 1 from public.user_profiles up where up.email = v_email) then
    raise exception '% does not belong to a Mike user.', v_email using errcode = '22023';
  end if;

  insert into public.project_access_grants (project_id, email, role, created_by, updated_at)
  values (p_project_id, v_email, p_role, p_actor_id, now())
  on conflict (project_id, email) do update
    set role = excluded.role,
        created_by = excluded.created_by,
        updated_at = excluded.updated_at
  returning * into v_row;
  return v_row;
end;
$$;

create or replace function public.delete_project_access_grant(
  p_project_id uuid,
  p_email text,
  p_actor_id uuid
)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare v_removed integer;
begin
  perform authz.assert_actor(p_actor_id);
  if public.project_actor_role(p_project_id, p_actor_id) is distinct from 'owner' then
    raise exception 'Only a project owner can change who has access.' using errcode = '42501';
  end if;
  delete from public.project_access_grants g
  where g.project_id = p_project_id
    and g.email = lower(btrim(coalesce(p_email, '')));
  get diagnostics v_removed = row_count;
  return v_removed > 0;
end;
$$;

-- The management view of a personal project's grants (GET /projects/:id/access):
-- full rows, owners only.
create or replace function public.list_project_access_grants(
  p_project_id uuid,
  p_actor_id uuid
)
returns setof public.project_access_grants
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform authz.assert_actor(p_actor_id);
  if public.project_actor_role(p_project_id, p_actor_id) is distinct from 'owner' then
    raise exception 'Only a project owner can change who has access.' using errcode = '42501';
  end if;
  return query
    select g.* from public.project_access_grants g
    where g.project_id = p_project_id
    order by g.created_at, g.id;
end;
$$;

-- Give organization members a role on an organization's project, or deny
-- them. One statement for the whole list: a refusal writes nothing.
create or replace function public.set_project_org_access_overrides(
  p_project_id uuid,
  p_user_ids uuid[],
  p_role text,
  p_actor_id uuid
)
returns setof public.project_org_access_overrides
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_project public.projects;
  v_target uuid;
  v_member_role text;
begin
  perform authz.assert_actor(p_actor_id);
  select * into v_project from public.projects p where p.id = p_project_id;
  if not found
     or public.project_actor_role(p_project_id, p_actor_id) is distinct from 'owner' then
    raise exception 'Only a project owner can change who has access.' using errcode = '42501';
  end if;
  if v_project.org_id is null then
    raise exception 'Organization access overrides require an organization project'
      using errcode = '22023';
  end if;
  if p_role is null or p_role not in ('owner', 'editor', 'viewer', 'deny') then
    raise exception 'role must be owner, editor, viewer or deny' using errcode = '22023';
  end if;
  foreach v_target in array coalesce(p_user_ids, array[]::uuid[]) loop
    if v_target is null then
      raise exception 'Only current organization members can be assigned a role'
        using errcode = '22023';
    end if;
    if v_target = p_actor_id then
      raise exception 'You cannot share a project with yourself.' using errcode = '22023';
    end if;
    select m.role into v_member_role
    from public.org_members m
    where m.org_id = v_project.org_id and m.user_id = v_target;
    if not found then
      raise exception 'Only current organization members can be assigned a role'
        using errcode = '22023';
    end if;
    if v_target = v_project.user_id then
      raise exception 'The creator is always an owner' using errcode = '22023';
    end if;
    if v_member_role = 'owner' and v_project.visibility = 'organization' then
      raise exception 'Organization owners always own a public item' using errcode = '22023';
    end if;
  end loop;

  return query
    insert into public.project_org_access_overrides as o
      (project_id, org_id, user_id, role, assigned_by, updated_at)
    select p_project_id, v_project.org_id, t.user_id, p_role, p_actor_id, now()
    from (select distinct u as user_id from unnest(p_user_ids) u) t
    on conflict (project_id, user_id) do update
      set role = excluded.role,
          assigned_by = excluded.assigned_by,
          updated_at = excluded.updated_at
    returning o.*;
end;
$$;

create or replace function public.delete_project_org_access_override(
  p_project_id uuid,
  p_user_id uuid,
  p_actor_id uuid
)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare v_removed integer;
begin
  perform authz.assert_actor(p_actor_id);
  if public.project_actor_role(p_project_id, p_actor_id) is distinct from 'owner' then
    raise exception 'Only a project owner can change who has access.' using errcode = '42501';
  end if;
  delete from public.project_org_access_overrides o
  where o.project_id = p_project_id and o.user_id = p_user_id;
  get diagnostics v_removed = row_count;
  return v_removed > 0;
end;
$$;

revoke all on function
  public.upsert_project_access_grant(uuid, text, text, uuid),
  public.delete_project_access_grant(uuid, text, uuid),
  public.list_project_access_grants(uuid, uuid),
  public.set_project_org_access_overrides(uuid, uuid[], text, uuid),
  public.delete_project_org_access_override(uuid, uuid, uuid)
from public, anon;
grant execute on function
  public.upsert_project_access_grant(uuid, text, text, uuid),
  public.delete_project_access_grant(uuid, text, uuid),
  public.list_project_access_grants(uuid, uuid),
  public.set_project_org_access_overrides(uuid, uuid[], text, uuid),
  public.delete_project_org_access_override(uuid, uuid, uuid)
to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Creating a project
-- ---------------------------------------------------------------------------
--
-- The only way a user creates a project (createProject). It inserts the
-- project and its memory setting in one transaction. A signed-in user creates
-- only as themselves, with a non-blank name, and only in a live team
-- organization they belong to (or personally, with no organization). The row
-- is always created private; createProject opens it afterwards as its owner.

create or replace function public.create_project_with_memory(
  p_user_id uuid,
  p_name text,
  p_cm_number text,
  p_practice text,
  p_org_id uuid,
  p_memory_enabled boolean
)
returns public.projects
language plpgsql
security definer
set search_path = ''
as $$
declare
  created public.projects%rowtype;
begin
  perform authz.assert_actor(p_user_id);
  if not authz.is_trusted_caller() then
    if p_name is null or btrim(p_name) = '' then
      raise exception 'name is required' using errcode = '22023';
    end if;
    if p_org_id is not null and not exists (
      select 1
      from public.org_members m
      join public.organizations o on o.id = m.org_id
      where m.org_id = p_org_id
        and m.user_id = p_user_id
        and o.deleted_at is null
        and o.kind = 'team'
    ) then
      raise exception 'You are not a member of that organization.' using errcode = '42501';
    end if;
  end if;
  insert into public.projects(user_id, name, cm_number, practice, org_id)
  values (p_user_id, p_name, p_cm_number, p_practice, p_org_id)
  returning * into created;
  insert into public.memory_files(scope, project_id, enabled)
  values ('project', created.id, p_memory_enabled);
  return created;
end;
$$;

revoke all on function public.create_project_with_memory(uuid, text, text, text, uuid, boolean) from public, anon;
grant execute on function public.create_project_with_memory(uuid, text, text, text, uuid, boolean) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Folder paths (folder uploads)
-- ---------------------------------------------------------------------------
--
-- Runs as the caller: every folder it reads or creates passes the
-- project_subfolders policies. It creates folders only as the caller, and
-- only for an editor of the project.

create or replace function public.resolve_project_folder_path(
  target_project_id uuid,
  target_user_id uuid,
  base_folder_id uuid,
  path_segments text[],
  conflict_resolution text default 'error'
)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  current_parent_id uuid := base_folder_id;
  folder_row public.project_subfolders%rowtype;
  resolved_folders jsonb := '[]'::jsonb;
  segment text;
  resolved_name text;
  first_resolved_name text;
  candidate_name text;
  suffix integer;
  segment_index integer;
begin
  perform authz.assert_actor(target_user_id);
  if not authz.is_trusted_caller()
     and not authz.role_at_least(authz.project_role(target_project_id), 'editor') then
    raise exception 'You do not have permission to organize documents in this project.'
      using errcode = '42501';
  end if;
  if conflict_resolution not in ('error', 'reuse', 'rename') then
    raise exception 'Invalid folder conflict resolution';
  end if;
  if coalesce(array_length(path_segments, 1), 0) = 0
     or array_length(path_segments, 1) > 100 then
    raise exception 'Folder path must contain between 1 and 100 segments';
  end if;
  if base_folder_id is not null and not exists (
    select 1 from public.project_subfolders
    where id = base_folder_id and project_id = target_project_id
  ) then
    raise exception 'Parent folder not found';
  end if;

  perform pg_advisory_xact_lock(
    hashtextextended('project-folder-path:' || target_project_id::text, 0)
  );

  for segment_index in 1..array_length(path_segments, 1) loop
    segment := btrim(path_segments[segment_index]);
    if segment = '' or length(segment) > 255 then
      raise exception 'Folder names must contain between 1 and 255 characters';
    end if;
    resolved_name := segment;

    select * into folder_row
    from public.project_subfolders
    where project_id = target_project_id
      and parent_folder_id is not distinct from current_parent_id
      and lower(btrim(name)) = lower(segment)
    order by created_at, id
    limit 1;

    if folder_row.id is not null and segment_index = 1 then
      suffix := 2;
      loop
        candidate_name := segment || ' (' || suffix || ')';
        exit when not exists (
          select 1 from public.project_subfolders
          where project_id = target_project_id
            and parent_folder_id is not distinct from current_parent_id
            and lower(btrim(name)) = lower(candidate_name)
        );
        suffix := suffix + 1;
      end loop;

      if conflict_resolution = 'error' then
        return jsonb_build_object(
          'conflict', true,
          'folder_name', folder_row.name,
          'existing_folder_id', folder_row.id,
          'suggested_name', candidate_name
        );
      elsif conflict_resolution = 'rename' then
        folder_row := null;
        resolved_name := candidate_name;
      end if;
    end if;

    if folder_row.id is null then
      insert into public.project_subfolders (
        project_id, user_id, name, parent_folder_id
      ) values (
        target_project_id, target_user_id, resolved_name, current_parent_id
      ) returning * into folder_row;
    end if;

    if segment_index = 1 then
      first_resolved_name := folder_row.name;
    end if;
    current_parent_id := folder_row.id;
    resolved_folders := resolved_folders || jsonb_build_array(to_jsonb(folder_row));
    folder_row := null;
  end loop;

  return jsonb_build_object(
    'conflict', false,
    'folder_id', current_parent_id,
    'resolved_name', first_resolved_name,
    'folders', resolved_folders
  );
end;
$$;

revoke all on function public.resolve_project_folder_path(uuid, uuid, uuid, text[], text) from public, anon;
grant execute on function public.resolve_project_folder_path(uuid, uuid, uuid, text[], text) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Ownerless organization items
-- ---------------------------------------------------------------------------
--
-- checkProjectAccess, the accessible-project list and the organization's
-- resource list ask these only for organizations the caller owns. A
-- signed-in caller gets an answer only there: elsewhere false / nothing.

create or replace function public.org_item_is_ownerless(p_kind text, p_item_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select case p_kind
    when 'project' then coalesce((
      select public.project_is_ownerless(p.id, p.user_id, p.org_id)
      from public.projects p
      where p.id = p_item_id
        and (authz.is_trusted_caller() or authz.is_org_owner(p.org_id))
    ), false)
    when 'skill' then coalesce((
      select public.skill_is_ownerless(w.id, w.user_id, w.org_id)
      from public.skills w
      where w.id = p_item_id
        and (authz.is_trusted_caller() or authz.is_org_owner(w.org_id))
    ), false)
    else false
  end;
$$;

create or replace function public.ownerless_org_item_ids(p_org_ids uuid[])
returns table(kind text, item_id uuid)
language sql
stable
security definer
set search_path = ''
as $$
  -- project_is_ownerless / skill_is_ownerless, written as anti-joins so
  -- the planner evaluates them for the whole set at once instead of calling
  -- a function (three subqueries) per private item. Keep the conditions in
  -- step with those functions: not archived, creator no longer a member of
  -- the item's organization, and no 'owner' override.
  with orgs as materialized (
    select distinct requested.id
    from unnest(p_org_ids) as requested(id)
    where authz.is_trusted_caller() or authz.is_org_owner(requested.id)
  )
  select 'project'::text, p.id
  from public.projects p
  where p.org_id in (select orgs.id from orgs)
    and p.visibility <> 'organization'
    and p.archived_at is null
    and not exists (
      select 1 from public.org_members creator
      where creator.org_id = p.org_id and creator.user_id = p.user_id
    )
    and not exists (
      select 1 from public.project_org_access_overrides o
      where o.project_id = p.id and o.role = 'owner'
    )
  union all
  select 'skill'::text, w.id
  from public.skills w
  where w.org_id in (select orgs.id from orgs)
    and w.visibility <> 'organization'
    and w.archived_at is null
    and not exists (
      select 1 from public.org_members creator
      where creator.org_id = w.org_id and creator.user_id = w.user_id
    )
    and not exists (
      select 1 from public.skill_org_access_overrides o
      where o.skill_id = w.id and o.role = 'owner'
    );
$$;

revoke all on function public.org_item_is_ownerless(text, uuid) from public, anon;
revoke all on function public.ownerless_org_item_ids(uuid[]) from public, anon;
grant execute on function public.org_item_is_ownerless(text, uuid) to authenticated, service_role;
grant execute on function public.ownerless_org_item_ids(uuid[]) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Project lists
-- ---------------------------------------------------------------------------
--
-- The overview, id, summary, filter and directory-search lists. Each was an
-- invoker function trusting p_user_id / p_user_email, reading membership,
-- grant and override tables the caller cannot read in full. Each now runs as
-- its owner, is bound to the caller first (42501 otherwise), and returns
-- exactly what it returned before for the same user.

create or replace function public.get_projects_overview(
  p_user_id text,
  p_user_email text,
  p_scope text,
  p_limit integer,
  p_offset integer,
  p_search_term text,
  p_sort_key text,
  p_sort_direction text,
  p_practice text,
  p_owner_user_id text,
  p_workspace text default null,
  p_participating_only boolean default false
)
returns table(id uuid, user_id text, org_id uuid, access_scope text, organization_name text, name text, cm_number text, practice text, created_at timestamp with time zone, updated_at timestamp with time zone, is_owner boolean, owner_display_name text, owner_email text, access_role text, document_count integer, chat_count integer, review_count integer)
language plpgsql
stable
security definer
set search_path = ''
as $$
#variable_conflict use_column
begin
  perform authz.assert_actor(p_user_id, p_user_email);
  return query
  with visible_projects as (
    select p.*, access.role as list_access_role
    from public.project_list_access(p_user_id,p_user_email,p_workspace) access
    join public.projects p on p.id=access.project_id
    where (
        p_participating_only is not true
        or p.user_id = (case when p_user_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then p_user_id::uuid end)
        or (p.org_id is null and exists (
          select 1 from public.project_access_grants participation
          where participation.project_id=p.id and participation.email=lower(trim(p_user_email))
        ))
        or (p.org_id is not null and exists (
          select 1 from public.project_org_access_overrides participation
          where participation.project_id=p.id
            and participation.user_id=(case when p_user_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then p_user_id::uuid end)
            and participation.role in ('owner','editor','viewer')
        ))
      )
      and public.workspace_matches(p_workspace, p.org_id)
      and (
        coalesce(p_scope, 'all') = 'all'
        or (p_scope = 'mine' and p.user_id = (case when p_user_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then p_user_id::uuid end))
        or (p_scope = 'shared' and (p.user_id is null or p.user_id::text <> p_user_id))
        or (
          p_scope = 'collaborative'
          and (
            p.user_id is null
            or p.user_id::text <> p_user_id
            or public.project_access_scope(p.id, p.org_id, p.visibility) <> 'private'
          )
        )
        or (
          p_scope = 'private'
          and p.user_id = (case when p_user_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then p_user_id::uuid end)
          and public.project_access_scope(p.id, p.org_id, p.visibility) = 'private'
        )
        -- The Public and Private tabs: public is open to the whole
        -- organization; everything else, shared with individuals or not, is
        -- private.
        or (
          p_scope = 'public'
          and public.project_access_scope(p.id, p.org_id, p.visibility) = 'organization'
        )
        or (
          p_scope = 'nonpublic'
          and public.project_access_scope(p.id, p.org_id, p.visibility) <> 'organization'
        )
      )
      and (
        p_search_term is null
        or p_search_term = ''
        or lower(coalesce(p.name, '')) like
          '%' || replace(replace(replace(lower(p_search_term), '\', '\\'), '%', '\%'), '_', '\_') || '%'
          escape '\'
        or lower(coalesce(p.cm_number, '')) like
          '%' || replace(replace(replace(lower(p_search_term), '\', '\\'), '%', '\%'), '_', '\_') || '%'
          escape '\'
        or lower(coalesce(p.practice, '')) like
          '%' || replace(replace(replace(lower(p_search_term), '\', '\\'), '%', '\%'), '_', '\_') || '%'
          escape '\'
      )
      and (p_practice is null or p.practice = p_practice)
      and (p_owner_user_id is null or p.user_id = (case when p_owner_user_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then p_owner_user_id::uuid end))
  ),
  -- Page first. Counts are computed for every visible project only when the
  -- caller sorts by one (it orders the whole list); otherwise only for the
  -- page's rows. CASE evaluates a count subquery only when its key is chosen.
  page as materialized (
    select * from (
      select vp.*,
        case when p_sort_key = 'files' then (select count(*)::integer from public.documents d where d.project_id = vp.id) end as sort_document_count,
        case when p_sort_key = 'chats' then (select count(*)::integer from public.chats c where c.project_id = vp.id) end as sort_chat_count,
        case when p_sort_key = 'reviews' then (select count(*)::integer from public.tabular_reviews tr where tr.project_id = vp.id) end as sort_review_count
      from visible_projects vp
    ) vp
    order by
    case when p_sort_key = 'name' and p_sort_direction = 'asc' then lower(coalesce(vp.name, '')) else null end asc,
    case when p_sort_key = 'name' and p_sort_direction = 'desc' then lower(coalesce(vp.name, '')) else null end desc,
    case when p_sort_key = 'cm' and p_sort_direction = 'asc' then lower(coalesce(vp.cm_number, '')) else null end asc,
    case when p_sort_key = 'cm' and p_sort_direction = 'desc' then lower(coalesce(vp.cm_number, '')) else null end desc,
    case when p_sort_key = 'files' and p_sort_direction = 'asc' then vp.sort_document_count else null end asc,
    case when p_sort_key = 'files' and p_sort_direction = 'desc' then vp.sort_document_count else null end desc,
    case when p_sort_key = 'chats' and p_sort_direction = 'asc' then vp.sort_chat_count else null end asc,
    case when p_sort_key = 'chats' and p_sort_direction = 'desc' then vp.sort_chat_count else null end desc,
    case when p_sort_key = 'reviews' and p_sort_direction = 'asc' then vp.sort_review_count else null end asc,
    case when p_sort_key = 'reviews' and p_sort_direction = 'desc' then vp.sort_review_count else null end desc,
    case when p_sort_key = 'created' and p_sort_direction = 'asc' then vp.created_at else null end asc,
    case when p_sort_key = 'created' and p_sort_direction = 'desc' then vp.created_at else null end desc,
    case when p_sort_key = 'updated' and p_sort_direction = 'asc' then vp.updated_at else null end asc,
    case when p_sort_key = 'updated' and p_sort_direction = 'desc' then vp.updated_at else null end desc,
    vp.created_at desc,
    vp.id asc
    limit greatest(coalesce(p_limit, 20), 1)
    offset greatest(coalesce(p_offset, 0), 0)
  )
  select
    vp.id,
    vp.user_id::text as user_id,
    vp.org_id,
    public.project_access_scope(vp.id, vp.org_id, vp.visibility) as access_scope,
    (
      select nullif(trim(o.name), '')
      from public.organizations o
      where o.id = vp.org_id
    ) as organization_name,
    vp.name,
    vp.cm_number,
    vp.practice,
    vp.created_at,
    vp.updated_at,
    coalesce(vp.user_id = (case when p_user_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then p_user_id::uuid end), false) as is_owner,
    nullif(trim(up.display_name), '') as owner_display_name,
    up.email as owner_email,
    vp.list_access_role as access_role,
    coalesce(vp.sort_document_count, (select count(*)::integer from public.documents d where d.project_id = vp.id)) as document_count,
    coalesce(vp.sort_chat_count, (select count(*)::integer from public.chats c where c.project_id = vp.id)) as chat_count,
    coalesce(vp.sort_review_count, (select count(*)::integer from public.tabular_reviews tr where tr.project_id = vp.id)) as review_count
  from page vp
  left join public.user_profiles up
    on up.user_id = vp.user_id
  order by
    case when p_sort_key = 'name' and p_sort_direction = 'asc' then lower(coalesce(vp.name, '')) else null end asc,
    case when p_sort_key = 'name' and p_sort_direction = 'desc' then lower(coalesce(vp.name, '')) else null end desc,
    case when p_sort_key = 'cm' and p_sort_direction = 'asc' then lower(coalesce(vp.cm_number, '')) else null end asc,
    case when p_sort_key = 'cm' and p_sort_direction = 'desc' then lower(coalesce(vp.cm_number, '')) else null end desc,
    case when p_sort_key = 'files' and p_sort_direction = 'asc' then vp.sort_document_count else null end asc,
    case when p_sort_key = 'files' and p_sort_direction = 'desc' then vp.sort_document_count else null end desc,
    case when p_sort_key = 'chats' and p_sort_direction = 'asc' then vp.sort_chat_count else null end asc,
    case when p_sort_key = 'chats' and p_sort_direction = 'desc' then vp.sort_chat_count else null end desc,
    case when p_sort_key = 'reviews' and p_sort_direction = 'asc' then vp.sort_review_count else null end asc,
    case when p_sort_key = 'reviews' and p_sort_direction = 'desc' then vp.sort_review_count else null end desc,
    case when p_sort_key = 'created' and p_sort_direction = 'asc' then vp.created_at else null end asc,
    case when p_sort_key = 'created' and p_sort_direction = 'desc' then vp.created_at else null end desc,
    case when p_sort_key = 'updated' and p_sort_direction = 'asc' then vp.updated_at else null end asc,
    case when p_sort_key = 'updated' and p_sort_direction = 'desc' then vp.updated_at else null end desc,
    vp.created_at desc,
    vp.id asc;
end;
$$;

-- The unpaginated list (sidebar and legacy pickers).
create or replace function public.get_projects_overview(p_user_id text, p_user_email text default null)
returns table(id uuid, user_id text, org_id uuid, access_scope text, organization_name text, name text, cm_number text, practice text, created_at timestamp with time zone, updated_at timestamp with time zone, is_owner boolean, owner_display_name text, owner_email text, access_role text, document_count integer, chat_count integer, review_count integer)
language plpgsql
stable
security definer
set search_path = ''
as $$
#variable_conflict use_column
begin
  perform authz.assert_actor(p_user_id, p_user_email);
  return query
  with visible_projects as (
    select p.*, access.role as list_access_role
    from public.project_list_access(p_user_id,p_user_email,null) access
    join public.projects p on p.id=access.project_id
  ),
  document_counts as (
    select d.project_id, count(*)::integer as document_count
    from public.documents d
    where d.project_id in (select vp.id from visible_projects vp)
    group by d.project_id
  ),
  chat_counts as (
    select c.project_id, count(*)::integer as chat_count
    from public.chats c
    where c.project_id in (select vp.id from visible_projects vp)
    group by c.project_id
  ),
  review_counts as (
    select tr.project_id, count(*)::integer as review_count
    from public.tabular_reviews tr
    where tr.project_id in (select vp.id from visible_projects vp)
    group by tr.project_id
  )
  select
    vp.id,
    vp.user_id::text as user_id,
    vp.org_id,
    public.project_access_scope(vp.id, vp.org_id, vp.visibility) as access_scope,
    (
      select nullif(trim(o.name), '')
      from public.organizations o
      where o.id = vp.org_id
    ) as organization_name,
    vp.name,
    vp.cm_number,
    vp.practice,
    vp.created_at,
    vp.updated_at,
    coalesce(vp.user_id = (case when p_user_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then p_user_id::uuid end), false) as is_owner,
    nullif(trim(up.display_name), '') as owner_display_name,
    up.email as owner_email,
    vp.list_access_role as access_role,
    coalesce(dc.document_count, 0) as document_count,
    coalesce(cc.chat_count, 0) as chat_count,
    coalesce(rc.review_count, 0) as review_count
  from visible_projects vp
  left join public.user_profiles up
    on up.user_id = vp.user_id
  left join document_counts dc
    on dc.project_id = vp.id
  left join chat_counts cc
    on cc.project_id = vp.id
  left join review_counts rc
    on rc.project_id = vp.id
  order by vp.created_at desc;
end;
$$;

create or replace function public.get_project_ids_overview(
  p_user_id text,
  p_user_email text,
  p_scope text,
  p_search_term text,
  p_practice text,
  p_owner_user_id text,
  p_limit integer,
  p_offset integer,
  p_workspace text default null
)
returns table(id uuid, user_id text)
language plpgsql
stable
security definer
set search_path = ''
as $$
#variable_conflict use_column
begin
  perform authz.assert_actor(p_user_id, p_user_email);
  return query
  select p.id, p.user_id::text as user_id
  from public.project_list_access(p_user_id,p_user_email,p_workspace) access
    join public.projects p on p.id=access.project_id
  where true
    and public.workspace_matches(p_workspace, p.org_id)
    and (
      coalesce(p_scope, 'all') = 'all'
      or (p_scope = 'mine' and p.user_id = (case when p_user_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then p_user_id::uuid end))
      or (p_scope = 'shared' and (p.user_id is null or p.user_id::text <> p_user_id))
      or (
        p_scope = 'collaborative'
        and (
          p.user_id is null
          or p.user_id::text <> p_user_id
          or public.project_access_scope(p.id, p.org_id, p.visibility) <> 'private'
        )
      )
      or (
        p_scope = 'private'
        and p.user_id = (case when p_user_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then p_user_id::uuid end)
        and public.project_access_scope(p.id, p.org_id, p.visibility) = 'private'
      )
      or (
        p_scope = 'public'
        and public.project_access_scope(p.id, p.org_id, p.visibility) = 'organization'
      )
      or (
        p_scope = 'nonpublic'
        and public.project_access_scope(p.id, p.org_id, p.visibility) <> 'organization'
      )
    )
    and (
      p_search_term is null
      or p_search_term = ''
      or lower(coalesce(p.name, '')) like
        '%' || replace(replace(replace(lower(p_search_term), '\', '\\'), '%', '\%'), '_', '\_') || '%'
        escape '\'
      or lower(coalesce(p.cm_number, '')) like
        '%' || replace(replace(replace(lower(p_search_term), '\', '\\'), '%', '\%'), '_', '\_') || '%'
        escape '\'
      or lower(coalesce(p.practice, '')) like
        '%' || replace(replace(replace(lower(p_search_term), '\', '\\'), '%', '\%'), '_', '\_') || '%'
        escape '\'
    )
    and (p_practice is null or p.practice = p_practice)
    and (p_owner_user_id is null or p.user_id = (case when p_owner_user_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then p_owner_user_id::uuid end))
  order by p.created_at desc, p.id asc
  limit greatest(coalesce(p_limit, 1000), 1)
  offset greatest(coalesce(p_offset, 0), 0);
end;
$$;

create or replace function public.get_project_summaries(
  p_user_id text,
  p_user_email text,
  p_limit integer,
  p_offset integer,
  p_workspace text default null
)
returns table(id uuid, user_id text, name text, created_at timestamp with time zone, updated_at timestamp with time zone, is_owner boolean)
language plpgsql
stable
security definer
set search_path = ''
as $$
#variable_conflict use_column
begin
  perform authz.assert_actor(p_user_id, p_user_email);
  return query
  select
    p.id,
    p.user_id::text as user_id,
    p.name,
    p.created_at,
    p.updated_at,
    coalesce(p.user_id = (case when p_user_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then p_user_id::uuid end), false) as is_owner
  from public.project_list_access(p_user_id,p_user_email,p_workspace) access
    join public.projects p on p.id=access.project_id
  where true
    and public.workspace_matches(p_workspace, p.org_id)
  order by p.updated_at desc, p.created_at desc, p.id asc
  limit greatest(coalesce(p_limit, 11), 1)
  offset greatest(coalesce(p_offset, 0), 0);
end;
$$;

create or replace function public.get_project_filter_options(
  p_user_id text,
  p_user_email text default null,
  p_workspace text default null
)
returns table(practices text[], owners jsonb)
language plpgsql
stable
security definer
set search_path = ''
as $$
#variable_conflict use_column
begin
  perform authz.assert_actor(p_user_id, p_user_email);
  return query
  with visible_projects as (
    select p.user_id, nullif(trim(p.practice), '') as practice
    from public.project_list_access(p_user_id,p_user_email,p_workspace) access
    join public.projects p on p.id=access.project_id
    where true
      and public.workspace_matches(p_workspace, p.org_id)
  ),
  distinct_owners as (
    -- NULL is not an owner (a creator whose account was deleted).
    select distinct vp.user_id
    from visible_projects vp
    where vp.user_id is not null
  ),
  owner_options as (
    select
      o.user_id,
      case
        when o.user_id = (case when p_user_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then p_user_id::uuid end) then 'Me'
        else coalesce(
          nullif(trim(up.display_name), ''),
          nullif(trim(up.email), ''),
          'Shared'
        )
      end as label
    from distinct_owners o
    left join public.user_profiles up
      on up.user_id = o.user_id
  )
  select
    coalesce(
      (select array_agg(distinct vp.practice order by vp.practice)
       from visible_projects vp
       where vp.practice is not null),
      array[]::text[]
    ) as practices,
    coalesce(
      (select jsonb_agg(
          jsonb_build_object('value', oo.user_id, 'label', oo.label)
          order by oo.label, oo.user_id
       ) from owner_options oo),
      '[]'::jsonb
    ) as owners;
end;
$$;

create or replace function public.search_project_directory(
  p_user_id text,
  p_user_email text,
  p_search_term text,
  p_limit integer,
  p_offset integer,
  p_workspace text default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform authz.assert_actor(p_user_id, p_user_email);
  return (
  with search as materialized (
    select lower(coalesce(p_search_term,'')) term,
      '%'||replace(replace(replace(coalesce(p_search_term,''),'\','\\'),'%','\%'),'_','\_')||'%' pattern
  ), reachable as materialized (
    select p.* from public.project_list_access(p_user_id,p_user_email,p_workspace) access
    join public.projects p on p.id=access.project_id
  ), page as materialized (
    select p.* from reachable p cross join search s
    where strpos(lower(coalesce(p.name,'')),s.term)>0 or strpos(lower(coalesce(p.cm_number,'')),s.term)>0
      or exists(select 1 from public.documents d join public.document_versions v on v.id=d.current_version_id and v.deleted_at is null
        where d.project_id=p.id and v.filename ilike s.pattern escape '\')
    order by p.updated_at desc nulls last,p.id
    limit greatest(coalesce(p_limit,20),1)+1 offset greatest(coalesce(p_offset,0),0)
  ), page_documents as materialized (
    select d.* from page p cross join search s
    cross join lateral (
      select item.* from public.documents item
      join public.document_versions v on v.id=item.current_version_id and v.deleted_at is null
      where item.project_id=p.id and v.filename ilike s.pattern escape '\'
      offset 0
    ) d
  ), grouped_documents as (
    select d.project_id,jsonb_agg(to_jsonb(d) order by d.id) documents from page_documents d group by d.project_id
  )
  select coalesce(jsonb_agg(to_jsonb(p)||jsonb_build_object(
    'is_owner',coalesce(p.user_id::text=p_user_id,false),'documents',coalesce(d.documents,'[]'::jsonb),'folders','[]'::jsonb
  ) order by p.updated_at desc nulls last,p.id),'[]'::jsonb)
  from page p left join grouped_documents d on d.project_id=p.id
  );
end;
$$;

revoke all on function
  public.get_projects_overview(text, text, text, integer, integer, text, text, text, text, text, text, boolean),
  public.get_projects_overview(text, text),
  public.get_project_ids_overview(text, text, text, text, text, text, integer, integer, text),
  public.get_project_summaries(text, text, integer, integer, text),
  public.get_project_filter_options(text, text, text),
  public.search_project_directory(text, text, text, integer, integer, text)
from public, anon;
grant execute on function
  public.get_projects_overview(text, text, text, integer, integer, text, text, text, text, text, text, boolean),
  public.get_projects_overview(text, text),
  public.get_project_ids_overview(text, text, text, text, text, text, integer, integer, text),
  public.get_project_summaries(text, text, integer, integer, text),
  public.get_project_filter_options(text, text, text),
  public.search_project_directory(text, text, text, integer, integer, text)
to authenticated, service_role;

notify pgrst, 'reload schema';
