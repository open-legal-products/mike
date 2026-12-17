-- Migration date: 2026-12-16

-- Access verdicts for the signed-in user.
--
-- Row-level security policies and guarded functions ask one question: what
-- may the caller do with this organization, project, skill, chat, review or
-- document? These helpers answer it with the schema's existing rules
-- (public.project_access_role and its siblings), bound to the caller's own id
-- and confirmed address so no parameter can name somebody else.
--
-- Each is security definer: the rules read membership, grant and override
-- tables the caller cannot read directly. Each returns only a verdict about
-- the caller, never another user's data.
--
-- Depends on 20261216_01_authz_foundation.sql. Safe to re-run.

-- ---------------------------------------------------------------------------
-- Organizations
-- ---------------------------------------------------------------------------

-- The caller's role in an organization that has not been deleted, or null.
create or replace function authz.org_role(p_org_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select m.role
  from public.org_members m
  join public.organizations o on o.id = m.org_id
  where m.org_id = p_org_id
    and m.user_id = authz.uid()
    and o.deleted_at is null;
$$;

-- Every live organization the caller belongs to.
create or replace function authz.org_ids()
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select m.org_id
  from public.org_members m
  join public.organizations o on o.id = m.org_id
  where m.user_id = authz.uid()
    and o.deleted_at is null;
$$;

-- Owners and admins administer an organization.
create or replace function authz.is_org_admin(p_org_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(authz.org_role(p_org_id) in ('owner', 'admin'), false);
$$;

create or replace function authz.is_org_owner(p_org_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(authz.org_role(p_org_id) = 'owner', false);
$$;

-- ---------------------------------------------------------------------------
-- Projects
-- ---------------------------------------------------------------------------

-- 'owner', 'editor', 'viewer' or null.
create or replace function authz.project_role(p_project_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select public.project_access_role(
    p.id, p.user_id, p.org_id, authz.uid()::text, authz.email()
  )
  from public.projects p
  where p.id = p_project_id;
$$;

-- Every project the caller can open, for set-based policies:
--   using (project_id in (select authz.project_ids()))
create or replace function authz.project_ids()
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select a.project_id
  from public.project_list_access(authz.uid()::text, authz.email(), null) a;
$$;

-- ---------------------------------------------------------------------------
-- Skills
-- ---------------------------------------------------------------------------

create or replace function authz.skill_role(p_skill_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select public.skill_access_role(
    w.id, w.user_id, w.org_id, authz.uid()::text, authz.email()
  )
  from public.skills w
  where w.id = p_skill_id;
$$;

create or replace function authz.skill_ids()
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select a.skill_id
  from public.skill_list_access(authz.uid()::text, authz.email(), null) a;
$$;

-- ---------------------------------------------------------------------------
-- Chats and tabular reviews
-- ---------------------------------------------------------------------------

create or replace function authz.chat_role(p_chat_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select public.chat_access_role(
    c.id, c.user_id, c.project_id, c.org_id, authz.uid()::text, authz.email()
  )
  from public.chats c
  where c.id = p_chat_id;
$$;

create or replace function authz.review_role(p_review_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select public.review_access_role(
    r.id, r.user_id, r.project_id, r.org_id, authz.uid()::text, authz.email()
  )
  from public.tabular_reviews r
  where r.id = p_review_id;
$$;

create or replace function authz.review_ids()
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select a.review_id
  from public.review_list_access(authz.uid()::text, authz.email(), null, null) a;
$$;

-- ---------------------------------------------------------------------------
-- Documents
-- ---------------------------------------------------------------------------

-- The SQL twin of ensureDocAccess (src/lib/access.ts). A document in a
-- project or skill takes that container's role. A document in neither is its
-- uploader's alone (who must still belong to a team organization it sits in),
-- or readable through an opened private-content grant.
create or replace function authz.document_role(p_document_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when not public.org_is_active(d.org_id) then null
    when d.project_id is not null then (
      select public.project_access_role(
        p.id, p.user_id, p.org_id, authz.uid()::text, authz.email()
      )
      from public.projects p
      where p.id = d.project_id
    )
    when d.skill_id is not null then (
      select case
        -- A published skill runs in other members' assistants: only its
        -- creator and the organization's admins may change its files.
        when w.visibility = 'organization'
          and w.user_id is distinct from authz.uid()
          and not authz.is_org_admin(w.org_id)
          and public.skill_access_role(
            w.id, w.user_id, w.org_id, authz.uid()::text, authz.email()
          ) is not null
        then 'viewer'
        else public.skill_access_role(
          w.id, w.user_id, w.org_id, authz.uid()::text, authz.email()
        )
      end
      from public.skills w
      where w.id = d.skill_id
    )
    when d.user_id = authz.uid() and (
      not public.org_is_team(d.org_id)
      or authz.org_role(d.org_id) is not null
    ) then 'owner'
    when public.org_private_document_access(d.org_id, d.id, authz.uid()::text)
    then 'viewer'
    else null
  end
  from public.documents d
  where d.id = p_document_id;
$$;

grant execute on function
  authz.org_role(uuid),
  authz.org_ids(),
  authz.is_org_admin(uuid),
  authz.is_org_owner(uuid),
  authz.project_role(uuid),
  authz.project_ids(),
  authz.skill_role(uuid),
  authz.skill_ids(),
  authz.chat_role(uuid),
  authz.review_role(uuid),
  authz.review_ids(),
  authz.document_role(uuid)
to authenticated, service_role;
