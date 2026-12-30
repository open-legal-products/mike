-- Migration date: 2026-12-29

-- Skills: row-level security for user requests.
--
-- In DB_ACCESS_MODE=user a request reaches Postgres as the signed-in user.
-- This file decides what such a request may do with the skills tables and
-- functions. The rules are the application's own (lib/access.ts
-- checkSkillAccess / skillContentRole, modules/skills/*):
--
--   skills                          open: read what the caller can open;
--                                   create their own; editors edit content;
--                                   owners delete. A guard trigger enforces
--                                   the published-skill rule and keeps the
--                                   server-owned columns server-owned.
--   skill_shares                    read-only (the people who can open the
--                                   skill); written by share_skill /
--                                   unshare_skill.
--   skill_org_access_overrides      read-only (the caller's own rows, and the
--                                   rows of skills the caller can open);
--                                   written by share_skill / unshare_skill.
--   default_skill_installations     own rows, read-only; written by
--                                   install_missing_default_skills.
--   skill_open_source_submissions   own rows, read-only summary columns;
--                                   written by submit_skill_open_source.
--   mike_skills                     the built-in catalog: read-only.
--   mike_skill_assets               read-only for active add-ons, without
--                                   storage_path; get_skill_addon_asset_files
--                                   hands the key to the backend.
--   hidden_skills, skill_addons     closed: no request path uses them.
--
-- Depends on 20261229_11_authz_request_identity.sql. Safe to re-run.

-- ---------------------------------------------------------------------------
-- Verdict helpers
-- ---------------------------------------------------------------------------

-- Whether the caller may file a new skill under p_org_id: a member of a live
-- team organization (POST /skills: getOrgRole and not isPersonalOrg).
create or replace function authz.skill_org_assignable(p_org_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.org_members m
    join public.organizations o on o.id = m.org_id
    where m.org_id = p_org_id
      and m.user_id = authz.uid()
      and o.deleted_at is null
      and o.kind <> 'personal'
  );
$$;

-- Small per-caller sets for the skills read policy. A policy that asks
-- authz.skill_role() of every row costs ~0.3-0.5 ms a row (2.5 s for 8,000
-- rows); one that builds authz.skill_ids() costs the full list (~150 ms)
-- even for a read by id. These sets are each a short index read, computed
-- once per statement, so a read by id and a read of a whole organization are
-- both cheap. Together with the row's own columns they restate
-- skill_access_role exactly; rlsSkills.supabase.test.ts checks the policy
-- against skill_list_access for every kind of caller.

-- Personal skills shared with the caller's confirmed address.
create or replace function authz.skill_shared_ids()
returns setof uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  return query
    select s.skill_id
    from public.skill_shares s
    where authz.email() <> ''
      and lower(s.shared_with_email) = authz.email();
end;
$$;

-- Skills the caller holds an Owner, Editor or Viewer override on.
create or replace function authz.skill_override_ids()
returns setof uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  return query
    select o.skill_id
    from public.skill_org_access_overrides o
    where o.user_id = authz.uid()
      and o.role in ('owner', 'editor', 'viewer');
end;
$$;

-- Skills the caller is walled off from.
create or replace function authz.skill_denied_ids()
returns setof uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  return query
    select o.skill_id
    from public.skill_org_access_overrides o
    where o.user_id = authz.uid()
      and o.role = 'deny';
end;
$$;

-- Live organizations the caller owns.
create or replace function authz.owned_org_ids()
returns setof uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  return query
    select m.org_id
    from public.org_members m
    join public.organizations o on o.id = m.org_id
    where m.user_id = authz.uid()
      and m.role = 'owner'
      and o.deleted_at is null;
end;
$$;

-- Private skills opened to the caller through the audited private-content
-- path (public.org_private_access_role).
create or replace function authz.skill_private_access_ids()
returns setof uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  return query
    select a.item_id
    from public.org_private_content_access a
    join public.skills w
      on w.id = a.item_id
     and w.org_id = a.org_id
     and w.archived_at is null
     and w.visibility = 'private'
    where a.user_id = authz.uid()
      and a.kind = 'skill'
      and public.can_access_org_private_content(a.org_id, a.user_id);
end;
$$;

-- skill_is_ownerless for one skill, readable from a policy.
create or replace function authz.skill_is_ownerless(p_skill_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((
    select public.skill_is_ownerless(w.id, w.user_id, w.org_id)
    from public.skills w
    where w.id = p_skill_id
  ), false);
$$;

revoke all on function authz.skill_org_assignable(uuid) from public, anon;
revoke all on function authz.skill_shared_ids() from public, anon;
revoke all on function authz.skill_override_ids() from public, anon;
revoke all on function authz.skill_denied_ids() from public, anon;
revoke all on function authz.owned_org_ids() from public, anon;
revoke all on function authz.skill_private_access_ids() from public, anon;
revoke all on function authz.skill_is_ownerless(uuid) from public, anon;
grant execute on function
  authz.skill_org_assignable(uuid),
  authz.skill_shared_ids(),
  authz.skill_override_ids(),
  authz.skill_denied_ids(),
  authz.owned_org_ids(),
  authz.skill_private_access_ids(),
  authz.skill_is_ownerless(uuid)
to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Triggers on skills
-- ---------------------------------------------------------------------------
--
-- The shared trigger functions on skills (clear_org_private_item_access,
-- org_archive_deleted_item, require_active_organization,
-- cleanup_inherited_direct_grants) run with the caller's rights. A user's
-- write would then fail on, or silently skip, tables the user cannot touch.
-- skills gets its own security-definer copies. Each acts only on rows keyed
-- by the id of the skill row being written, which the user's policies have
-- already admitted, so no column value can steer it elsewhere.

create or replace function public.skills_clear_org_private_item_access()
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
    where kind = 'skill' and item_id = old.id;
  end if;
  return coalesce(new, old);
end;
$$;

create or replace function public.skills_org_archive_cleanup()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.org_departure_archives
  where kind = 'skill' and item_id = old.id;
  return old;
end;
$$;

create or replace function public.skills_require_active_organization()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and old.org_id is not null then
    perform 1 from public.organizations
    where id = old.org_id and deleted_at is null
    for key share;
    if not found then
      raise exception 'Organization is unavailable' using errcode = '23514';
    end if;
  end if;
  if new.org_id is not null then
    perform 1 from public.organizations
    where id = new.org_id and deleted_at is null
    for key share;
    if not found then
      raise exception 'Organization is unavailable' using errcode = '23514';
    end if;
  end if;
  return new;
end;
$$;

create or replace function public.skills_cleanup_inherited_direct_grants()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.org_id is not null then
    delete from public.skill_shares where skill_id = new.id;
  end if;
  delete from public.skill_org_access_overrides
  where skill_id = new.id and org_id is distinct from new.org_id;
  return new;
end;
$$;

-- What a signed-in user's own UPDATE statement may change (updateSkill in
-- modules/skills/skills.crud.ts). Runs only for statements executed with the
-- user's own rights (current_user 'authenticated'): the worker, migrations
-- and the schema's security-definer functions (member departure, archive
-- recovery, account deletion) run as another role and are not limited here.
--
--   * the caller must be at least Editor on the skill (also the policy);
--   * the owner, organization, archive state, type, id and creation time
--     never change;
--   * nobody re-establishes creator authorship (creator_authored false ->
--     true); a collaborator changing the instructions clears it;
--   * visibility (publish / unpublish) only by an Owner who is the creator
--     or an organization admin;
--   * title, instructions and columns of an organization-wide skill only by
--     its creator or an organization admin.
create or replace function public.skills_guard_user_update()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_role text;
  v_creator boolean;
  v_publisher boolean;
  v_model_changed boolean;
begin
  if current_user::text not in ('authenticated', 'anon') then
    return new;
  end if;

  v_role := authz.skill_role(old.id);
  if not authz.role_at_least(v_role, 'editor') then
    raise exception 'You cannot edit this skill' using errcode = '42501';
  end if;

  if new.id is distinct from old.id
    or new.user_id is distinct from old.user_id
    or new.org_id is distinct from old.org_id
    or new.archived_at is distinct from old.archived_at
    or new.type is distinct from old.type
    or new.created_at is distinct from old.created_at
  then
    raise exception 'This skill field cannot be changed' using errcode = '42501';
  end if;

  if new.creator_authored and not old.creator_authored then
    raise exception 'Authorship cannot be re-established' using errcode = '42501';
  end if;

  v_creator := old.user_id is not null and old.user_id = authz.uid();
  v_publisher := v_creator
    or (old.org_id is not null and authz.is_org_admin(old.org_id));

  if new.visibility is distinct from old.visibility
    and not (v_role = 'owner' and old.org_id is not null and v_publisher)
  then
    raise exception 'Only the creator or an organization admin can publish or unpublish this skill.'
      using errcode = '42501';
  end if;

  v_model_changed := new.title is distinct from old.title
    or new.prompt_md is distinct from old.prompt_md
    or new.columns_config is distinct from old.columns_config;

  if v_model_changed then
    if old.visibility = 'organization' and not v_publisher then
      raise exception 'Only the creator or an organization admin can edit a published skill''s instructions, title or columns.'
        using errcode = '42501';
    end if;
    if not v_creator then
      new.creator_authored := false;
    end if;
  end if;

  return new;
end;
$$;

revoke all on function public.skills_clear_org_private_item_access() from public, anon, authenticated;
revoke all on function public.skills_org_archive_cleanup() from public, anon, authenticated;
revoke all on function public.skills_require_active_organization() from public, anon, authenticated;
revoke all on function public.skills_cleanup_inherited_direct_grants() from public, anon, authenticated;
revoke all on function public.skills_guard_user_update() from public, anon, authenticated;

drop trigger if exists clear_org_private_item_access on public.skills;

create trigger clear_org_private_item_access
  after delete or update on public.skills
  for each row execute function public.skills_clear_org_private_item_access();

drop trigger if exists org_archive_cleanup on public.skills;

create trigger org_archive_cleanup
  after delete on public.skills
  for each row execute function public.skills_org_archive_cleanup();

drop trigger if exists require_active_organization on public.skills;

create trigger require_active_organization
  before insert or update of org_id on public.skills
  for each row execute function public.skills_require_active_organization();

drop trigger if exists skills_cleanup_direct_grants on public.skills;

create trigger skills_cleanup_direct_grants
  after insert or update of org_id on public.skills
  for each row execute function public.skills_cleanup_inherited_direct_grants();

drop trigger if exists skills_guard_user_update on public.skills;

create trigger skills_guard_user_update
  before update on public.skills
  for each row execute function public.skills_guard_user_update();

-- ---------------------------------------------------------------------------
-- Grants and policies
-- ---------------------------------------------------------------------------

alter table public.skills enable row level security;
alter table public.hidden_skills enable row level security;
alter table public.skill_shares enable row level security;
alter table public.skill_org_access_overrides enable row level security;
alter table public.default_skill_installations enable row level security;
alter table public.mike_skills enable row level security;
alter table public.mike_skill_assets enable row level security;
alter table public.skill_addons enable row level security;
alter table public.skill_open_source_submissions enable row level security;

-- Start from nothing for the user roles, then grant exactly what is needed.
revoke all on public.skills from anon, authenticated;
revoke all on public.hidden_skills from anon, authenticated;
revoke all on public.skill_shares from anon, authenticated;
revoke all on public.skill_org_access_overrides from anon, authenticated;
revoke all on public.default_skill_installations from anon, authenticated;
revoke all on public.mike_skills from anon, authenticated;
revoke all on public.mike_skill_assets from anon, authenticated;
revoke all on public.skill_addons from anon, authenticated;
revoke all on public.skill_open_source_submissions from anon, authenticated;

-- skills ---------------------------------------------------------------------

grant select on public.skills to authenticated;
grant insert (
  user_id, title, type, prompt_md, columns_config, language, practice,
  jurisdictions, org_id, visibility, creator_authored
) on public.skills to authenticated;
grant update (
  title, prompt_md, columns_config, language, practice, jurisdictions,
  visibility, creator_authored
) on public.skills to authenticated;
grant delete on public.skills to authenticated;

-- Every skill the caller can open: skill_access_role is not null, stated
-- over the row's columns and the caller's sets above.
--
--   not archived, and either
--   personal:      the creator, or shared with the caller's confirmed address;
--   organization:  in a live organization the caller belongs to, and
--                  the creator; or an organization owner, when it is public
--                  or has no Owner left; or an Owner/Editor/Viewer override;
--                  or public and not denied to the caller; or opened through
--                  audited private-content access.
drop policy if exists skills_select_accessible on public.skills;

create policy skills_select_accessible on public.skills
  for select to authenticated
  using (
    archived_at is null
    and (
      (
        org_id is null
        and (
          user_id = (select authz.uid())
          or id in (select authz.skill_shared_ids())
        )
      )
      or (
        org_id in (select authz.org_ids())
        and (
          user_id = (select authz.uid())
          or id in (select authz.skill_override_ids())
          or (
            visibility = 'organization'
            and not (id in (select authz.skill_denied_ids()))
          )
          or (
            org_id in (select authz.owned_org_ids())
            and (visibility = 'organization' or authz.skill_is_ownerless(id))
          )
          or id in (select authz.skill_private_access_ids())
        )
      )
    )
  );

-- A new skill is the caller's own, personal or filed under a team
-- organization they belong to, an assistant or tabular skill with a title
-- (POST /skills; the table itself does not constrain type). It may claim
-- creator authorship only when it starts blank (createSkill).
drop policy if exists skills_insert_own on public.skills;

create policy skills_insert_own on public.skills
  for insert to authenticated
  with check (
    user_id = (select authz.uid())
    and archived_at is null
    and type in ('assistant', 'tabular')
    and btrim(title) <> ''
    and (org_id is null or authz.skill_org_assignable(org_id))
    and (
      not creator_authored
      or (prompt_md is null and columns_config is null)
    )
  );

-- Editors edit (content.edit). The guard trigger applies the finer rules.
drop policy if exists skills_update_editor on public.skills;

create policy skills_update_editor on public.skills
  for update to authenticated
  using (authz.role_at_least(authz.skill_role(id), 'editor'))
  with check (authz.role_at_least(authz.skill_role(id), 'editor'));

-- Owners delete (container.delete).
drop policy if exists skills_delete_owner on public.skills;

create policy skills_delete_owner on public.skills
  for delete to authenticated
  using (authz.skill_role(id) = 'owner');

-- skill_shares ---------------------------------------------------------------
--
-- A personal skill's roster is readable by everyone who can open the skill
-- (GET /skills/:id/people); its recipient's own row is how checkSkillAccess
-- resolves their role. "Can open" is the skills read policy itself, through
-- the subquery. Writes go through share_skill / unshare_skill.

grant select on public.skill_shares to authenticated;

drop policy if exists skill_shares_select_accessible on public.skill_shares;

create policy skill_shares_select_accessible on public.skill_shares
  for select to authenticated
  using (exists (select 1 from public.skills w where w.id = skill_id));

-- skill_org_access_overrides --------------------------------------------------
--
-- The caller's own rows (checkSkillAccess, the organization resource list)
-- and the rows of skills they can open (the people roster). Writes go
-- through share_skill / unshare_skill.

grant select on public.skill_org_access_overrides to authenticated;

drop policy if exists skill_org_access_overrides_select_visible on public.skill_org_access_overrides;

create policy skill_org_access_overrides_select_visible on public.skill_org_access_overrides
  for select to authenticated
  using (
    user_id = (select authz.uid())
    or exists (select 1 from public.skills w where w.id = skill_id)
  );

-- default_skill_installations ------------------------------------------------

grant select on public.default_skill_installations to authenticated;

drop policy if exists default_skill_installations_select_own on public.default_skill_installations;

create policy default_skill_installations_select_own on public.default_skill_installations
  for select to authenticated
  using (user_id = (select authz.uid()));

-- skill_open_source_submissions ----------------------------------------------
--
-- The submitter sees the status of their own submissions, which is all the
-- application shows. The snapshot, the contact details and the reviewers'
-- notes stay server-side. Submitting goes through submit_skill_open_source.

grant select (
  id, skill_id, submitted_by_user_id, status, submitted_at, updated_at,
  reviewed_at
) on public.skill_open_source_submissions to authenticated;

drop policy if exists skill_open_source_submissions_select_own on public.skill_open_source_submissions;

create policy skill_open_source_submissions_select_own on public.skill_open_source_submissions
  for select to authenticated
  using (submitted_by_user_id = (select authz.uid()));

-- mike_skills ----------------------------------------------------------------
--
-- The built-in catalog is the same for everyone. /skills/builtin-<key> reads
-- inactive versions too, so every row is readable. Only the skill-sync job
-- (replace_mike_skills, secret key) writes it.

grant select on public.mike_skills to authenticated;

drop policy if exists mike_skills_select_all on public.mike_skills;

create policy mike_skills_select_all on public.mike_skills
  for select to authenticated
  using (true);

-- mike_skill_assets ----------------------------------------------------------
--
-- The asset lists of active add-ons, as /skill-addons shows them. storage_path
-- is a storage key and is not granted.

grant select (
  id, mike_skill_id, filename, file_type, size_bytes, content_hash, created_at
) on public.mike_skill_assets to authenticated;

drop policy if exists mike_skill_assets_select_active_addon on public.mike_skill_assets;

create policy mike_skill_assets_select_active_addon on public.mike_skill_assets
  for select to authenticated
  using (
    exists (
      select 1 from public.mike_skills s
      where s.id = mike_skill_id
        and s.active
        and s.distribution = 'addon'
    )
  );

-- ---------------------------------------------------------------------------
-- Listing functions: guarded, security definer
-- ---------------------------------------------------------------------------
--
-- They take the acting user as p_user_id / p_user_email. Each now binds those
-- to the caller (the worker and the secret key pass unchanged) and runs as
-- the definer, so it reads the grant and membership tables it needs without
-- the caller holding any right on them. Bodies are the live definitions,
-- unchanged apart from the guard.

create or replace function public.get_skills_overview(
  p_user_id text,
  p_user_email text default null::text,
  p_type text default null::text
)
returns table(
  id uuid, user_id text, org_id uuid, access_scope text,
  organization_name text, title text, type text, prompt_md text,
  columns_config jsonb, language text, practice text, jurisdictions text[],
  is_system boolean, created_at timestamp with time zone, allow_edit boolean,
  is_owner boolean, shared_by_name text
)
language plpgsql
stable
security definer
set search_path = ''
as $$
#variable_conflict use_column
begin
  perform authz.assert_actor(p_user_id, p_user_email);
  return query
  with accessible as materialized (
    select w.*,access.role as list_role
    from public.skill_list_access(p_user_id,p_user_email,null) access
    join public.skills w on w.id=access.skill_id
  ), owned as (
    select
      w.id,
      w.user_id::text as user_id,
      w.org_id,
      public.skill_access_scope(w.id, w.org_id, w.visibility) as access_scope,
      (
        select nullif(trim(o.name), '')
        from public.organizations o
        where o.id = w.org_id
      ) as organization_name,
      w.title,
      w.type,
      w.prompt_md,
      w.columns_config,
      w.language,
      w.practice,
      w.jurisdictions,
      false as is_system,
      w.created_at,
      true as allow_edit,
      true as is_owner,
      null::text as shared_by_name,
      0 as sort_bucket
    from accessible w
    where w.user_id::text = p_user_id
      and w.list_role is not null
      and (p_type is null or w.type = p_type)
  ),
  shared as (
    select
      w.id,
      w.user_id::text as user_id,
      w.org_id,
      'shared'::text as access_scope,
      null::text as organization_name,
      w.title,
      w.type,
      w.prompt_md,
      w.columns_config,
      w.language,
      w.practice,
      w.jurisdictions,
      false as is_system,
      w.created_at,
      (ws.role in ('owner', 'editor')) as allow_edit,
      (ws.role = 'owner') as is_owner,
      nullif(trim(up.display_name), '') as shared_by_name,
      1 as sort_bucket
    from public.skill_shares ws
    join accessible w
      on w.id = ws.skill_id
    left join public.user_profiles up
      on up.user_id = ws.shared_by_user_id
    where lower(ws.shared_with_email) = lower(coalesce(p_user_email, ''))
      and w.org_id is null
      and (p_type is null or w.type = p_type)
  ),
  org_shared as (
    select
      w.id,
      w.user_id::text as user_id,
      w.org_id,
      public.skill_access_scope(w.id, w.org_id, w.visibility) as access_scope,
      (
        select nullif(trim(o.name), '')
        from public.organizations o
        where o.id = w.org_id
      ) as organization_name,
      w.title,
      w.type,
      w.prompt_md,
      w.columns_config,
      w.language,
      w.practice,
      w.jurisdictions,
      false as is_system,
      w.created_at,
      (w.list_role in ('owner', 'editor')) as allow_edit,
      (w.list_role = 'owner') as is_owner,
      nullif(trim(up.display_name), '') as shared_by_name,
      2 as sort_bucket
    from accessible w
    left join public.user_profiles up
      on up.user_id = w.user_id
    where w.org_id is not null
      and (w.user_id is null or w.user_id::text <> p_user_id)
      and (p_type is null or w.type = p_type)
      and w.list_role is not null
  ),
  visible_skills as (
    select * from owned
    union all
    select * from shared
    union all
    select * from org_shared
  )
  select
    vw.id,
    vw.user_id,
    vw.org_id,
    vw.access_scope,
    vw.organization_name,
    vw.title,
    vw.type,
    vw.prompt_md,
    vw.columns_config,
    vw.language,
    vw.practice,
    vw.jurisdictions,
    vw.is_system,
    vw.created_at,
    vw.allow_edit,
    vw.is_owner,
    vw.shared_by_name
  from visible_skills vw
  order by vw.sort_bucket asc, vw.created_at desc;
end;
$$;

create or replace function public.get_skills_overview(
  p_user_id text,
  p_user_email text,
  p_type text,
  p_scope text,
  p_limit integer,
  p_offset integer,
  p_search_term text,
  p_sort_key text,
  p_sort_direction text,
  p_practice text,
  p_language text,
  p_jurisdiction text,
  p_workspace text default null::text
)
returns table(
  id uuid, user_id text, org_id uuid, access_scope text,
  organization_name text, title text, type text, prompt_md text,
  columns_config jsonb, language text, practice text, jurisdictions text[],
  is_system boolean, created_at timestamp with time zone, allow_edit boolean,
  is_owner boolean, shared_by_name text
)
language plpgsql
stable
security definer
set search_path = ''
as $$
#variable_conflict use_column
begin
  perform authz.assert_actor(p_user_id, p_user_email);
  return query
  with accessible as materialized (
    select w.*,access.role as list_role
    from public.skill_list_access(p_user_id,p_user_email,p_workspace) access
    join public.skills w on w.id=access.skill_id
  ), owned as (
    select
      w.id, w.user_id::text as user_id, w.org_id,
      public.skill_access_scope(w.id, w.org_id, w.visibility) as access_scope,
      (
        select nullif(trim(o.name), '')
        from public.organizations o
        where o.id = w.org_id
      ) as organization_name,
      w.title, w.type, w.prompt_md,
      w.columns_config, w.language, w.practice, w.jurisdictions,
      false as is_system, w.created_at,
      true as allow_edit, true as is_owner, null::text as shared_by_name,
      0 as sort_bucket
    from accessible w
    where w.user_id::text = p_user_id
      and w.list_role is not null
      and (p_type is null or w.type = p_type)
      and public.workspace_matches(p_workspace, w.org_id)
  ),
  shared as (
    select
      w.id, w.user_id::text as user_id, w.org_id,
      'shared'::text as access_scope, null::text as organization_name,
      w.title, w.type, w.prompt_md,
      w.columns_config, w.language, w.practice, w.jurisdictions,
      false as is_system, w.created_at,
      (ws.role in ('owner', 'editor')) as allow_edit,
      (ws.role = 'owner') as is_owner,
      nullif(trim(up.display_name), '') as shared_by_name,
      1 as sort_bucket
    from public.skill_shares ws
    join accessible w
      on w.id = ws.skill_id
    left join public.user_profiles up
      on up.user_id = ws.shared_by_user_id
    where lower(ws.shared_with_email) = lower(coalesce(p_user_email, ''))
      and w.org_id is null
      and (p_type is null or w.type = p_type)
      and public.workspace_matches(p_workspace, w.org_id)
  ),
  org_shared as (
    select
      w.id, w.user_id::text as user_id, w.org_id,
      public.skill_access_scope(w.id, w.org_id, w.visibility) as access_scope,
      (
        select nullif(trim(o.name), '')
        from public.organizations o
        where o.id = w.org_id
      ) as organization_name,
      w.title, w.type, w.prompt_md,
      w.columns_config, w.language, w.practice, w.jurisdictions,
      false as is_system, w.created_at,
      (w.list_role in ('owner', 'editor')) as allow_edit,
      (w.list_role = 'owner') as is_owner,
      nullif(trim(up.display_name), '') as shared_by_name,
      2 as sort_bucket
    from accessible w
    left join public.user_profiles up
      on up.user_id = w.user_id
    where w.org_id is not null
      and (w.user_id is null or w.user_id::text <> p_user_id)
      and (p_type is null or w.type = p_type)
      and public.workspace_matches(p_workspace, w.org_id)
      and w.list_role is not null
  ),
  visible_skills as (
    select * from owned
    union all
    select * from shared
    union all
    select * from org_shared
  )
  select
    vw.id, vw.user_id, vw.org_id, vw.access_scope, vw.organization_name,
    vw.title, vw.type, vw.prompt_md, vw.columns_config,
    vw.language, vw.practice, vw.jurisdictions, vw.is_system, vw.created_at,
    vw.allow_edit, vw.is_owner, vw.shared_by_name
  from visible_skills vw
  where (
      coalesce(p_scope, 'all') = 'all'
      or (p_scope = 'owned' and vw.sort_bucket = 0)
      or (p_scope = 'shared' and vw.sort_bucket in (1, 2))
      or (p_scope = 'private' and vw.access_scope = 'private')
      or (
        p_scope = 'collaborative'
        and vw.access_scope in ('shared', 'organization')
      )
      or (p_scope = 'public' and vw.access_scope = 'organization')
      or (p_scope = 'nonpublic' and vw.access_scope <> 'organization')
    )
    and (
      p_search_term is null
      or p_search_term = ''
      or lower(vw.title) like
        '%' || replace(replace(replace(lower(p_search_term), '\', '\\'), '%', '\%'), '_', '\_') || '%'
        escape '\'
    )
    and (p_practice is null or vw.practice = p_practice)
    and (p_language is null or vw.language = p_language)
    and (p_jurisdiction is null or vw.jurisdictions @> array[p_jurisdiction])
  order by
    case when p_sort_key = 'name' and p_sort_direction = 'asc' then lower(coalesce(vw.title, '')) else null end asc,
    case when p_sort_key = 'name' and p_sort_direction = 'desc' then lower(coalesce(vw.title, '')) else null end desc,
    case when p_sort_key = 'type' and p_sort_direction = 'asc' then vw.type else null end asc,
    case when p_sort_key = 'type' and p_sort_direction = 'desc' then vw.type else null end desc,
    case when p_sort_key = 'created' and p_sort_direction = 'asc' then vw.created_at else null end asc,
    case when p_sort_key = 'created' and p_sort_direction = 'desc' then vw.created_at else null end desc,
    vw.sort_bucket asc,
    vw.created_at desc,
    vw.id asc
  limit greatest(coalesce(p_limit, 20), 1)
  offset greatest(coalesce(p_offset, 0), 0);
end;
$$;

create or replace function public.get_skill_ids_overview(
  p_user_id text,
  p_user_email text,
  p_type text,
  p_scope text,
  p_search_term text,
  p_practice text,
  p_language text,
  p_jurisdiction text,
  p_limit integer,
  p_offset integer,
  p_workspace text default null::text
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
  with accessible as materialized (
    select w.*,access.role as list_role
    from public.skill_list_access(p_user_id,p_user_email,p_workspace) access
    join public.skills w on w.id=access.skill_id
  ), owned as (
    select
      w.id, w.user_id::text as user_id,
      public.skill_access_scope(w.id, w.org_id, w.visibility) as access_scope,
      w.title, w.practice, w.language, w.jurisdictions,
      w.created_at, 0 as sort_bucket
    from accessible w
    where w.user_id::text = p_user_id
      and w.list_role is not null
      and (p_type is null or w.type = p_type)
      and public.workspace_matches(p_workspace, w.org_id)
  ),
  shared as (
    select
      w.id, w.user_id::text as user_id, 'shared'::text as access_scope,
      w.title, w.practice, w.language, w.jurisdictions,
      w.created_at, 1 as sort_bucket
    from public.skill_shares ws
    join accessible w
      on w.id = ws.skill_id
    where lower(ws.shared_with_email) = lower(coalesce(p_user_email, ''))
      and w.org_id is null
      and (p_type is null or w.type = p_type)
      and public.workspace_matches(p_workspace, w.org_id)
  ),
  org_shared as (
    select
      w.id, w.user_id::text as user_id, public.skill_access_scope(w.id, w.org_id, w.visibility) as access_scope,
      w.title, w.practice, w.language, w.jurisdictions,
      w.created_at, 2 as sort_bucket
    from accessible w
    where w.org_id is not null
      and (w.user_id is null or w.user_id::text <> p_user_id)
      and (p_type is null or w.type = p_type)
      and public.workspace_matches(p_workspace, w.org_id)
      and w.list_role is not null
  ),
  visible_skills as (
    select * from owned
    union all
    select * from shared
    union all
    select * from org_shared
  )
  select vw.id, vw.user_id
  from visible_skills vw
  where (
      coalesce(p_scope, 'all') = 'all'
      or (p_scope = 'owned' and vw.sort_bucket = 0)
      or (p_scope = 'shared' and vw.sort_bucket in (1, 2))
      or (p_scope = 'private' and vw.access_scope = 'private')
      or (
        p_scope = 'collaborative'
        and vw.access_scope in ('shared', 'organization')
      )
      or (p_scope = 'public' and vw.access_scope = 'organization')
      or (p_scope = 'nonpublic' and vw.access_scope <> 'organization')
    )
    and (
      p_search_term is null
      or p_search_term = ''
      or lower(vw.title) like
        '%' || replace(replace(replace(lower(p_search_term), '\', '\\'), '%', '\%'), '_', '\_') || '%'
        escape '\'
    )
    and (p_practice is null or vw.practice = p_practice)
    and (p_language is null or vw.language = p_language)
    and (p_jurisdiction is null or vw.jurisdictions @> array[p_jurisdiction])
  order by vw.sort_bucket asc, vw.created_at desc, vw.id asc
  limit greatest(coalesce(p_limit, 1000), 1)
  offset greatest(coalesce(p_offset, 0), 0);
end;
$$;

create or replace function public.get_skill_filter_options(
  p_user_id text,
  p_user_email text default null::text,
  p_type text default null::text,
  p_scope text default 'all'::text,
  p_workspace text default null::text
)
returns table(practices text[], languages text[], jurisdictions text[])
language plpgsql
stable
security definer
set search_path = ''
as $$
#variable_conflict use_column
begin
  perform authz.assert_actor(p_user_id, p_user_email);
  return query
  with accessible as materialized (
    select w.*,access.role as list_role
    from public.skill_list_access(p_user_id,p_user_email,p_workspace) access
    join public.skills w on w.id=access.skill_id
  ), owned as (
    select w.practice, w.language, w.jurisdictions, 'owned'::text as source
    from accessible w
    where w.user_id::text = p_user_id
      and w.list_role is not null
      and (p_type is null or w.type = p_type)
      and public.workspace_matches(p_workspace, w.org_id)
  ),
  shared as (
    select w.practice, w.language, w.jurisdictions, 'shared'::text as source
    from public.skill_shares ws
    join accessible w on w.id = ws.skill_id
    where lower(ws.shared_with_email) = lower(coalesce(p_user_email, ''))
      and w.org_id is null
      and (p_type is null or w.type = p_type)
      and public.workspace_matches(p_workspace, w.org_id)
  ),
  org_shared as (
    select w.practice, w.language, w.jurisdictions, 'shared'::text as source
    from accessible w
    where w.org_id is not null
      and (w.user_id is null or w.user_id::text <> p_user_id)
      and (p_type is null or w.type = p_type)
      and public.workspace_matches(p_workspace, w.org_id)
      and w.list_role is not null
  ),
  visible as (
    select * from owned
    union all
    select * from shared
    union all
    select * from org_shared
  ),
  scoped as (
    select * from visible
    where coalesce(p_scope, 'all') = 'all' or source = p_scope
  )
  select
    coalesce(
      array_agg(distinct nullif(trim(practice), '') order by nullif(trim(practice), ''))
        filter (where nullif(trim(practice), '') is not null),
      array[]::text[]
    ) as practices,
    coalesce(
      array_agg(distinct nullif(trim(language), '') order by nullif(trim(language), ''))
        filter (where nullif(trim(language), '') is not null),
      array[]::text[]
    ) as languages,
    coalesce(
      (select array_agg(distinct jurisdiction order by jurisdiction)
       from scoped s
       cross join lateral unnest(coalesce(s.jurisdictions, array[]::text[])) jurisdiction
       where nullif(trim(jurisdiction), '') is not null),
      array[]::text[]
    ) as jurisdictions
  from scoped;
end;
$$;

revoke all on function public.get_skills_overview(text, text, text) from public, anon;
revoke all on function public.get_skills_overview(text, text, text, text, integer, integer, text, text, text, text, text, text, text) from public, anon;
revoke all on function public.get_skill_ids_overview(text, text, text, text, text, text, text, text, integer, integer, text) from public, anon;
revoke all on function public.get_skill_filter_options(text, text, text, text, text) from public, anon;
grant execute on function
  public.get_skills_overview(text, text, text),
  public.get_skills_overview(text, text, text, text, integer, integer, text, text, text, text, text, text, text),
  public.get_skill_ids_overview(text, text, text, text, text, text, text, text, integer, integer, text),
  public.get_skill_filter_options(text, text, text, text, text)
to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Default skills
-- ---------------------------------------------------------------------------

-- Installs the default catalog skills a user does not have yet (GET /skills
-- and friends). The live body, bound to the caller.
create or replace function public.install_missing_default_skills(p_user_id text)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  catalog_item public.mike_skills%rowtype;
  skill_uuid uuid;
  installed_count integer := 0;
begin
  perform authz.assert_actor(p_user_id);

  perform pg_advisory_xact_lock(hashtextextended(p_user_id, 0));

  for catalog_item in
    select catalog.*
    from public.mike_skills catalog
    where catalog.active
      and catalog.distribution = 'default'
    order by catalog.default_sort_order nulls last, catalog.skill_key
  loop
    if exists (
      select 1
      from public.default_skill_installations installation
      where installation.user_id::text = p_user_id
        and installation.default_key = catalog_item.skill_key
    ) then
      continue;
    end if;

    insert into public.skills (
      user_id, title, type, prompt_md, columns_config,
      language, practice, jurisdictions
    ) values (
      p_user_id::uuid,
      catalog_item.title,
      catalog_item.type,
      catalog_item.prompt_md,
      catalog_item.columns_config,
      coalesce(nullif(catalog_item.language, ''), 'English'),
      coalesce(nullif(catalog_item.practice, ''), 'General Transactions'),
      coalesce(catalog_item.jurisdictions, array['General']::text[])
    )
    returning id into skill_uuid;

    insert into public.default_skill_installations (
      user_id, default_key, skill_id
    ) values (
      p_user_id::uuid, catalog_item.skill_key, skill_uuid
    );

    if catalog_item.type = 'assistant'
       and catalog_item.quick_action_name is not null then
      insert into public.quick_actions (
        user_id, skill_id, name, prompt, document_upload,
        enabled, sort_order, surface
      ) values (
        p_user_id::uuid,
        skill_uuid,
        catalog_item.quick_action_name,
        coalesce(catalog_item.quick_action_prompt, ''),
        catalog_item.document_upload,
        true,
        coalesce(catalog_item.default_sort_order, installed_count),
        'app'
      );

      if catalog_item.word_quick_action then
        insert into public.quick_actions (
          user_id, skill_id, name, prompt, document_upload,
          enabled, sort_order, surface
        ) values (
          p_user_id::uuid,
          skill_uuid,
          catalog_item.quick_action_name,
          coalesce(
            catalog_item.word_quick_action_prompt,
            'Execute this skill on this Word document.'
          ),
          false,
          true,
          coalesce(catalog_item.default_sort_order, installed_count),
          'word'
        );
      end if;
    end if;

    installed_count := installed_count + 1;
  end loop;

  return installed_count;
end;
$$;

revoke all on function public.install_missing_default_skills(text) from public, anon;
grant execute on function public.install_missing_default_skills(text) to authenticated, service_role;

-- The payload overload installs arbitrary content as a user's default
-- skills. Nothing in the backend calls it; it stays with the secret key.
revoke all on function public.install_missing_default_skills(text, jsonb) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Internal rule functions: not endpoints
-- ---------------------------------------------------------------------------
--
-- Called from the definer functions and the authz verdicts above. Several
-- take a user id and would answer for anybody, so none is user-callable.
revoke all on function public.skill_access_scope(uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.skill_access_role(uuid, uuid, uuid, text, text) from public, anon, authenticated;
revoke all on function public.skill_list_access(text, text, text) from public, anon, authenticated;
revoke all on function public.skill_is_ownerless(uuid, uuid, uuid) from public, anon, authenticated;
revoke all on function public.replace_mike_skills(text, jsonb) from public, anon, authenticated;
grant execute on function public.skill_access_scope(uuid, uuid, text) to service_role;

-- ---------------------------------------------------------------------------
-- Sharing (skill_shares, skill_org_access_overrides)
-- ---------------------------------------------------------------------------
--
-- POST /skills/:id/share (shareSkill in modules/skills/skills.sharing.ts),
-- with the same checks in the same order and the same messages:
--
--   * the addresses are trimmed, lowercased and de-duplicated; none may be
--     the caller's own;
--   * the caller must be an Owner of the skill (else P0002, "not found");
--   * organization skill: role owner/editor/viewer/deny; every address must
--     belong to a current member who is not the creator, and not an
--     organization owner of a public skill; then one upsert of overrides;
--   * personal skill: role owner/editor/viewer; every address must belong to
--     a Mike user; then one upsert of shares keyed by address.
--
-- Validation failures raise 22023 with the message the API returns.
create or replace function public.share_skill(
  p_skill_id uuid,
  p_user_id uuid,
  p_user_email text,
  p_emails text[],
  p_role text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caller_email text := lower(trim(coalesce(p_user_email, '')));
  v_emails text[];
  v_skill record;
  v_email text;
  v_target uuid;
  v_target_role text;
  v_targets uuid[] := array[]::uuid[];
  v_missing text;
begin
  perform authz.assert_actor(p_user_id, p_user_email);

  select coalesce(array_agg(e.email order by e.first_seen), array[]::text[])
    into v_emails
  from (
    select lower(trim(x)) as email, min(ord) as first_seen
    from unnest(coalesce(p_emails, array[]::text[])) with ordinality as u(x, ord)
    where x is not null and trim(x) <> ''
    group by lower(trim(x))
  ) e;
  if cardinality(v_emails) = 0 then
    raise exception 'emails is required' using errcode = '22023';
  end if;
  if v_caller_email <> '' and v_caller_email = any(v_emails) then
    raise exception 'You cannot share a skill with yourself.' using errcode = '22023';
  end if;

  select w.id, w.user_id, w.org_id, w.visibility
    into v_skill
  from public.skills w
  where w.id = p_skill_id
  for update;
  if not found or public.skill_access_role(
    v_skill.id, v_skill.user_id, v_skill.org_id, p_user_id::text, v_caller_email
  ) is distinct from 'owner' then
    raise exception 'Skill not found or not editable' using errcode = 'P0002';
  end if;

  if v_skill.org_id is not null then
    if p_role is null or p_role not in ('owner', 'editor', 'viewer', 'deny') then
      raise exception 'role must be owner, editor, viewer or deny' using errcode = '22023';
    end if;
    foreach v_email in array v_emails loop
      v_target := null;
      v_target_role := null;
      select p.user_id, m.role
        into v_target, v_target_role
      from public.user_profiles p
      join public.org_members m
        on m.user_id = p.user_id and m.org_id = v_skill.org_id
      where p.email = v_email
      limit 1;
      if v_target is null then
        raise exception 'Only current organization members can be assigned a role'
          using errcode = '22023';
      end if;
      if v_target = v_skill.user_id then
        raise exception 'The creator is always an owner' using errcode = '22023';
      end if;
      if v_target_role = 'owner' and v_skill.visibility = 'organization' then
        raise exception 'Organization owners always own a public item'
          using errcode = '22023';
      end if;
      -- Anybody can be walled off; access is given to a confirmed address only.
      if p_role <> 'deny' and not authz.org_member_confirmed(v_skill.org_id, v_target) then
        raise exception 'This member hasn''t confirmed their email address yet, so they can''t be given access'
          using errcode = '22023';
      end if;
      v_targets := v_targets || v_target;
    end loop;

    insert into public.skill_org_access_overrides (
      skill_id, org_id, user_id, role, assigned_by, updated_at
    )
    select v_skill.id, v_skill.org_id, t.user_id, p_role, p_user_id, now()
    from (select distinct unnest(v_targets) as user_id) t
    on conflict (skill_id, user_id) do update set
      org_id = excluded.org_id,
      role = excluded.role,
      assigned_by = excluded.assigned_by,
      updated_at = excluded.updated_at;
    return;
  end if;

  if p_role is null or p_role not in ('owner', 'editor', 'viewer') then
    raise exception 'role must be owner, editor or viewer' using errcode = '22023';
  end if;
  select e.email into v_missing
  from unnest(v_emails) with ordinality as e(email, ord)
  where not exists (
    select 1 from public.user_profiles p where p.email = e.email
  )
  order by e.ord
  limit 1;
  if v_missing is not null then
    raise exception '% does not belong to a Mike user.', v_missing
      using errcode = '22023';
  end if;

  insert into public.skill_shares (
    skill_id, shared_by_user_id, shared_with_email, role
  )
  select v_skill.id, p_user_id, e.email, p_role
  from unnest(v_emails) as e(email)
  on conflict (skill_id, shared_with_email) do update set
    shared_by_user_id = excluded.shared_by_user_id,
    role = excluded.role;
end;
$$;

-- DELETE /skills/:id/shares/:shareId (deleteSkillShare). The caller must be
-- an Owner. For an organization skill p_share_id is the member's user id
-- (their override is removed); for a personal skill it is the share's id.
-- Returns whether a row was removed.
create or replace function public.unshare_skill(
  p_skill_id uuid,
  p_user_id uuid,
  p_user_email text,
  p_share_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_skill record;
  v_role text;
  v_removed integer;
begin
  perform authz.assert_actor(p_user_id, p_user_email);

  select w.id, w.user_id, w.org_id, w.visibility
    into v_skill
  from public.skills w
  where w.id = p_skill_id
  for update;
  if not found or public.skill_access_role(
    v_skill.id, v_skill.user_id, v_skill.org_id, p_user_id::text,
    lower(trim(coalesce(p_user_email, '')))
  ) is distinct from 'owner' then
    raise exception 'Skill not found or not editable' using errcode = 'P0002';
  end if;

  if v_skill.org_id is not null then
    select o.role into v_role
    from public.skill_org_access_overrides o
    where o.skill_id = v_skill.id and o.user_id = p_share_id;
    if v_role is null then
      return false;
    end if;
    -- Lifting a wall on a public skill gives the member what every member
    -- has, so it takes a confirmed address like any other way of giving it.
    if v_skill.visibility = 'organization' and v_role in ('deny', 'viewer')
       and not authz.org_member_confirmed(v_skill.org_id, p_share_id) then
      raise exception 'This member hasn''t confirmed their email address yet, so they can''t be given access'
        using errcode = '22023';
    end if;
    delete from public.skill_org_access_overrides
    where skill_id = v_skill.id and user_id = p_share_id and role = v_role;
  else
    delete from public.skill_shares
    where skill_id = v_skill.id and id = p_share_id;
  end if;
  get diagnostics v_removed = row_count;
  return v_removed > 0;
end;
$$;

revoke all on function public.share_skill(uuid, uuid, text, text[], text) from public, anon;
revoke all on function public.unshare_skill(uuid, uuid, text, uuid) from public, anon;
grant execute on function
  public.share_skill(uuid, uuid, text, text[], text),
  public.unshare_skill(uuid, uuid, text, uuid)
to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Open-source submissions
-- ---------------------------------------------------------------------------
--
-- POST /skills/:id/open-source (submitOpenSourceSkill). Only the skill's
-- creator submits. Reviewers act on the snapshot, so its content is taken
-- from the skill row here, never from the caller: the skill id, the
-- instructions, the columns, the type, title, language, practice,
-- jurisdictions and creation time. What the caller supplies is only what the
-- application lets them choose: the contributor credit and the skill name
-- shown with it. Status is always pending; the submitter is the caller.
create or replace function public.submit_skill_open_source(
  p_skill_id uuid,
  p_user_id uuid,
  p_user_email text,
  p_contributor_mode text,
  p_snapshot jsonb
)
returns table(
  id uuid,
  status text,
  submitted_at timestamp with time zone,
  updated_at timestamp with time zone,
  reviewed_at timestamp with time zone,
  mode text
)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_skill public.skills%rowtype;
  v_mode text := case when p_contributor_mode = 'named' then 'named' else 'anonymous' end;
  v_snapshot jsonb;
  v_name text;
  v_pending uuid;
  v_row public.skill_open_source_submissions%rowtype;
begin
  perform authz.assert_actor(p_user_id, p_user_email);

  select * into v_skill
  from public.skills w
  where w.id = p_skill_id and w.user_id = p_user_id;
  if not found then
    raise exception 'Skill not found or not open-sourceable' using errcode = 'P0002';
  end if;

  if v_skill.type = 'assistant' then
    if v_skill.prompt_md is null or trim(v_skill.prompt_md) = '' then
      raise exception 'Assistant skills need instructions before they can be opened source.'
        using errcode = '22023';
    end if;
  elsif v_skill.type = 'tabular' then
    if jsonb_typeof(v_skill.columns_config) is distinct from 'array'
      or jsonb_array_length(v_skill.columns_config) = 0 then
      raise exception 'Tabular skills need at least one column before they can be opened source.'
        using errcode = '22023';
    end if;
  else
    raise exception 'Skill type must be ''assistant'' or ''tabular''.' using errcode = '22023';
  end if;

  if jsonb_typeof(p_snapshot) is distinct from 'object' then
    raise exception 'snapshot must be an object' using errcode = '22023';
  end if;
  v_snapshot := p_snapshot || jsonb_build_object(
    'skill_id', v_skill.id,
    'skill_md', v_skill.prompt_md,
    'columns_config', v_skill.columns_config,
    'contributor_mode', v_mode,
    'created_at', v_skill.created_at,
    'metadata',
      (case when jsonb_typeof(p_snapshot->'metadata') = 'object'
        then p_snapshot->'metadata' else '{}'::jsonb end)
      || jsonb_build_object(
        'title', coalesce(v_skill.title, ''),
        'type', v_skill.type,
        'language', coalesce(v_skill.language, 'English'),
        'practice', coalesce(v_skill.practice, 'General Transactions'),
        'jurisdictions', to_jsonb(coalesce(v_skill.jurisdictions, array['General']::text[]))
      )
  );

  if v_mode = 'named' then
    select nullif(trim(p.display_name), '') into v_name
    from public.user_profiles p
    where p.user_id = p_user_id;
  end if;

  select s.id into v_pending
  from public.skill_open_source_submissions s
  where s.skill_id = v_skill.id
    and s.submitted_by_user_id = p_user_id
    and s.status = 'pending'
  for update;

  if v_pending is not null then
    update public.skill_open_source_submissions s set
      (submitter_email, submitter_name, contributor_mode, snapshot, updated_at)
        = (p_user_email, v_name, v_mode, v_snapshot, now())
    where s.id = v_pending
    returning s.* into v_row;
    return query select v_row.id, v_row.status, v_row.submitted_at,
      v_row.updated_at, v_row.reviewed_at, 'updated'::text;
    return;
  end if;

  insert into public.skill_open_source_submissions (
    skill_id, submitted_by_user_id, submitter_email, submitter_name,
    contributor_mode, status, snapshot, submitted_at, updated_at
  ) values (
    v_skill.id, p_user_id, p_user_email, v_name,
    v_mode, 'pending', v_snapshot, now(), now()
  )
  returning * into v_row;
  return query select v_row.id, v_row.status, v_row.submitted_at,
    v_row.updated_at, v_row.reviewed_at, 'created'::text;
end;
$$;

revoke all on function public.submit_skill_open_source(uuid, uuid, text, text, jsonb) from public, anon;
grant execute on function public.submit_skill_open_source(uuid, uuid, text, text, jsonb)
  to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Add-on asset files
-- ---------------------------------------------------------------------------
--
-- The files of one active assistant add-on, with their storage keys, for the
-- backend to stream (GET /skill-addons/:id/assets/:assetId/display) or copy
-- (POST /skill-addons/:id/import). The catalog is the same for every user, so
-- the caller needs no right beyond being signed in. Never takes a key.
create or replace function public.get_skill_addon_asset_files(
  p_addon_id uuid,
  p_asset_id uuid default null
)
returns table(
  id uuid,
  filename text,
  file_type text,
  storage_path text,
  size_bytes integer
)
language sql
stable
security definer
set search_path = ''
as $$
  select a.id, a.filename, a.file_type, a.storage_path, a.size_bytes
  from public.mike_skill_assets a
  join public.mike_skills s on s.id = a.mike_skill_id
  where s.id = p_addon_id
    and s.distribution = 'addon'
    and s.active
    and s.type = 'assistant'
    and (p_asset_id is null or a.id = p_asset_id)
  order by a.created_at, a.id;
$$;

revoke all on function public.get_skill_addon_asset_files(uuid, uuid) from public, anon;
grant execute on function public.get_skill_addon_asset_files(uuid, uuid)
  to authenticated, service_role;

notify pgrst, 'reload schema';
