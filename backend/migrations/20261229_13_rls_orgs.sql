-- Migration date: 2026-12-29

-- Organizations and audit, as the signed-in user.
--
-- In DB_ACCESS_MODE=user a request reaches Postgres as the signed-in user.
-- This file decides what that user may do with the organization tables and
-- the audit ledger, following the rules the backend already applies
-- (src/lib/orgs.ts, src/lib/access.ts, src/modules/orgs, src/lib/audit.ts):
--
--   organizations              open: members read their live organizations,
--                              owners also their deleted ones; owners and
--                              admins of a team organization change its name
--                              and preferences (column grants). Creation,
--                              deletion, restore and the member data policy
--                              go through functions.
--   org_members                read-only: the caller's own memberships and the
--                              rosters of their live organizations. Roles and
--                              the private-content permission are permissions,
--                              so every change goes through a function.
--   active_org_members         the view over the two above (security invoker).
--   org_logos                  open: members read, team owners/admins write.
--   org_router_models          read-only for members; written by
--                              replace_org_router_models (owners/admins).
--   org_departure_archives     read-only for owners of the live organization.
--   org_invitations            closed: invitations carry a role and an address
--                              used for authorization. Admins and invitees use
--                              the *_org_invitation functions.
--   org_api_keys               closed: encrypted provider keys. Narrow
--                              functions read them for members and write them
--                              for owners/admins.
--   org_departure_events       closed (ledger written by departure functions).
--   org_private_content_access closed (written by the private-content
--                              functions, read through verdict functions).
--   audit_events               a ledger: the caller reads their own events;
--                              nobody writes or deletes directly. New events
--                              go through record_audit_event, which stamps the
--                              caller as the actor; organization logs are read
--                              through organization_audit_events_page.
--
-- Every function that request paths call is security definer with an empty
-- search_path, binds its acting-user parameter to the caller
-- (authz.assert_actor) and authorizes every object it names for that caller.
-- The trusted path (secret key: the worker, and the backend in service mode)
-- passes the guards unchanged, so DB_ACCESS_MODE=service behaves as before.
--
-- Depends on 20261229_11_authz_request_identity.sql.
-- Safe to re-run.

-- ===========================================================================
-- Verdict helpers (about the caller only)
-- ===========================================================================

-- The caller is an owner or admin of a live TEAM organization. A person's own
-- organization has no settings, roster, invitations, keys or logo to manage
-- (src/modules/orgs/orgs.routes.ts refusePersonalOrg), so nothing is
-- administered there.
create or replace function authz.is_team_org_admin(p_org_id uuid)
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
      and m.role in ('owner', 'admin')
      and o.kind = 'team'
      and o.deleted_at is null
  );
$$;

-- Deleted organizations the caller owns, still within their recovery period
-- or not: what the recovery list (listDeletedOrganizations) reads.
create or replace function authz.deleted_owned_org_ids()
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
      and o.deleted_at is not null;
end;
$$;

revoke all on function authz.is_team_org_admin(uuid), authz.deleted_owned_org_ids()
  from public, anon;
grant execute on function authz.is_team_org_admin(uuid), authz.deleted_owned_org_ids()
  to authenticated, service_role;

-- ===========================================================================
-- Tables: row-level security, grants and policies
-- ===========================================================================

alter table public.organizations enable row level security;
alter table public.org_members enable row level security;
alter table public.org_invitations enable row level security;
alter table public.org_logos enable row level security;
alter table public.org_api_keys enable row level security;
alter table public.org_router_models enable row level security;
alter table public.org_departure_archives enable row level security;
alter table public.org_departure_events enable row level security;
alter table public.org_private_content_access enable row level security;
alter table public.audit_events enable row level security;

-- Start every table from nothing for the API roles, then grant exactly what
-- each one needs. service_role keeps what it had. Every policy on these
-- tables is dropped and the intended ones are created below, so a re-run
-- also removes any policy added by hand since.

do $$
declare
  r record;
begin
  for r in
    select schemaname, tablename, policyname
    from pg_policies
    where schemaname = 'public'
      and tablename in (
        'organizations', 'org_members', 'org_invitations', 'org_logos',
        'org_api_keys', 'org_router_models', 'org_departure_archives',
        'org_departure_events', 'org_private_content_access', 'audit_events'
      )
  loop
    execute format('drop policy if exists %I on %I.%I', r.policyname, r.schemaname, r.tablename);
  end loop;
end;
$$;

revoke all on table
  public.organizations,
  public.org_members,
  public.org_invitations,
  public.org_logos,
  public.org_api_keys,
  public.org_router_models,
  public.org_departure_archives,
  public.org_departure_events,
  public.org_private_content_access,
  public.audit_events,
  public.active_org_members
from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- organizations
-- ---------------------------------------------------------------------------
-- Read: any member of a live organization (getOrg, listMyOrgs, preferences,
-- the data policy); an owner also reads the organizations they deleted
-- (listDeletedOrganizations). Write: owners and admins rename a team
-- organization and change its preferences (updateOrg, updateOrgPreferences).
-- Only owners change the member data policy (setOrgMemberDataPolicy): those
-- two columns are granted too, and a trigger refuses the change from anyone
-- else. Everything else (kind, personal owner, the deletion window, the logo
-- timestamp, creation, deletion) is server-owned.

grant select on public.organizations to authenticated;
grant update (
  name,
  title_model,
  tabular_model,
  memory_curator_model,
  subagent_model,
  subagent_reasoning,
  quick_actions_visible,
  response_details_visible,
  web_search,
  allow_member_exports,
  allow_member_deletes,
  updated_at
) on public.organizations to authenticated;

-- Row-level security cannot tell one column from another, so the owner-only
-- columns are guarded here: a signed-in caller changes them only as an owner
-- of the organization. The trusted path is unaffected.
create or replace function public.organizations_guard_owner_columns()
 returns trigger
 language plpgsql
 security definer
 set search_path to ''
as $$
begin
  perform authz.assert_mfa_if_enrolled();
  if (new.allow_member_exports is distinct from old.allow_member_exports
      or new.allow_member_deletes is distinct from old.allow_member_deletes)
     and not authz.is_trusted_caller()
     and not authz.is_org_owner(old.id) then
    raise exception 'Only organization owners can change this' using errcode = '42501';
  end if;
  return new;
end;
$$;

drop trigger if exists organizations_guard_owner_columns on public.organizations;

create trigger organizations_guard_owner_columns
  before update of allow_member_exports, allow_member_deletes on public.organizations
  for each row execute function public.organizations_guard_owner_columns();

drop policy if exists organizations_select_member on public.organizations;

create policy organizations_select_member on public.organizations
  for select to authenticated
  using (
    -- An array of ids computed once per statement lets the planner use the
    -- primary key, where `id in (select ...)` scans the whole table.
    id = any (array(
      select authz.org_ids()
      union all
      select authz.deleted_owned_org_ids()
    ))
  );

drop policy if exists organizations_update_admin on public.organizations;

create policy organizations_update_admin on public.organizations
  for update to authenticated
  using (authz.is_team_org_admin(id))
  with check (authz.is_team_org_admin(id) and btrim(name) <> '');

-- ---------------------------------------------------------------------------
-- org_members (and the active_org_members view)
-- ---------------------------------------------------------------------------
-- Read: the caller's own memberships (any organization, so a deleted one can
-- still be listed for recovery) and the roster of every live organization
-- they belong to (listMembers: any member). No writes.

grant select on public.org_members to authenticated;
grant select on public.active_org_members to authenticated;

drop policy if exists org_members_select_member on public.org_members;

create policy org_members_select_member on public.org_members
  for select to authenticated
  using (
    user_id = (select authz.uid())
    or org_id = any (array(select authz.org_ids()))
  );

-- ---------------------------------------------------------------------------
-- org_logos
-- ---------------------------------------------------------------------------
-- Read: any member (getOrgLogo). Write: owners and admins of a team
-- organization (saveOrgLogo upserts, removeOrgLogo deletes), recorded as
-- themselves.

grant select, delete on public.org_logos to authenticated;
grant insert (org_id, content_type, data_base64, updated_by, updated_at)
  on public.org_logos to authenticated;

-- An upsert sets every column it sends, org_id included.
grant update (org_id, content_type, data_base64, updated_by, updated_at)
  on public.org_logos to authenticated;

drop policy if exists org_logos_select_member on public.org_logos;

create policy org_logos_select_member on public.org_logos
  for select to authenticated
  using (org_id = any (array(select authz.org_ids())));

drop policy if exists org_logos_insert_admin on public.org_logos;

create policy org_logos_insert_admin on public.org_logos
  for insert to authenticated
  with check (
    authz.is_team_org_admin(org_id)
    and updated_by = (select authz.uid())
  );

drop policy if exists org_logos_update_admin on public.org_logos;

create policy org_logos_update_admin on public.org_logos
  for update to authenticated
  using (authz.is_team_org_admin(org_id))
  with check (
    authz.is_team_org_admin(org_id)
    and updated_by = (select authz.uid())
  );

drop policy if exists org_logos_delete_admin on public.org_logos;

create policy org_logos_delete_admin on public.org_logos
  for delete to authenticated
  using (authz.is_team_org_admin(org_id));

-- ---------------------------------------------------------------------------
-- org_router_models
-- ---------------------------------------------------------------------------
-- Read: any member (getAllOrgRouterModels behind the API key settings, and
-- getEffectiveRouterModels for a member's work). Written only by
-- replace_org_router_models.

grant select on public.org_router_models to authenticated;

drop policy if exists org_router_models_select_member on public.org_router_models;

create policy org_router_models_select_member on public.org_router_models
  for select to authenticated
  using (org_id = any (array(select authz.org_ids())));

-- ---------------------------------------------------------------------------
-- org_departure_archives
-- ---------------------------------------------------------------------------
-- Read: owners of the live organization (orgs.retention.ts requireOwner).
-- Changed only by the departure functions.

grant select on public.org_departure_archives to authenticated;

drop policy if exists org_departure_archives_select_owner on public.org_departure_archives;

create policy org_departure_archives_select_owner on public.org_departure_archives
  for select to authenticated
  using (authz.is_org_owner(org_id));

-- ---------------------------------------------------------------------------
-- audit_events
-- ---------------------------------------------------------------------------
-- A ledger. Read: the caller's own events (the personal activity view,
-- queryEvents without an organization). Organization logs are read through
-- organization_audit_events_page. Never inserted, updated or deleted directly
-- by a user: record_audit_event below is the only way in.

grant select on public.audit_events to authenticated;

drop policy if exists audit_events_select_own on public.audit_events;

create policy audit_events_select_own on public.audit_events
  for select to authenticated
  using (user_id = (select authz.uid()));

-- Keeps organizations.logo_updated_at, which admins cannot write directly.
alter function public.sync_org_logo_updated_at() security definer;
alter function public.sync_org_logo_updated_at() set search_path = '';

-- ===========================================================================
-- Internal helper
-- ===========================================================================

-- The role `p_user_id` holds in a live organization, or null. Used inside the
-- functions below after authz.assert_actor has bound p_user_id to the caller
-- (or the caller is trusted). Not callable by users.
create or replace function public.org_live_member_role(p_org_id uuid, p_user_id uuid)
returns text
language sql
stable
set search_path = ''
as $$
  select m.role
  from public.org_members m
  join public.organizations o on o.id = m.org_id
  where m.org_id = p_org_id
    and m.user_id = p_user_id
    and o.deleted_at is null;
$$;

-- canManageOrgRole (src/lib/access.ts): an owner manages every role; anyone
-- else only roles below their own.
create or replace function public.org_can_manage_role(p_actor_role text, p_role text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select case
    when p_actor_role is null then false
    when p_actor_role = 'owner' then true
    else (case p_actor_role when 'admin' then 2 when 'member' then 1 else 0 end)
       > (case p_role when 'owner' then 3 when 'admin' then 2 when 'member' then 1 else 0 end)
  end;
$$;

revoke all on function public.org_live_member_role(uuid, uuid) from public, anon, authenticated;
revoke all on function public.org_can_manage_role(text, text) from public, anon, authenticated;
grant execute on function public.org_live_member_role(uuid, uuid) to service_role;
grant execute on function public.org_can_manage_role(text, text) to service_role;

-- ===========================================================================
-- Organizations: create, rename is direct, delete, restore, data policy
-- ===========================================================================

-- createOrg: the organization and its creator's ownership, in one transaction
-- (the creator is the only member who joins without an invitation).
create or replace function public.create_organization(p_name text, p_actor_id uuid)
returns setof public.organizations
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_name text := btrim(coalesce(p_name, ''));
  v_org public.organizations;
begin
  perform authz.assert_actor(p_actor_id);
  if p_actor_id is null then
    raise exception 'An acting user is required' using errcode = '22023';
  end if;
  if v_name = '' then
    raise exception 'name is required' using errcode = '22023';
  end if;
  insert into public.organizations (name, created_by)
  values (v_name, p_actor_id)
  returning * into v_org;
  insert into public.org_members (org_id, user_id, role)
  values (v_org.id, p_actor_id, 'owner');
  return next v_org;
end;
$$;

-- Owner-only soft deletion (live definition, guarded).
create or replace function public.soft_delete_organization(p_org_id uuid, p_actor_id uuid)
 returns void
 language plpgsql
 security definer
 set search_path to ''
as $$
declare org public.organizations; actor_role text;
begin
  perform authz.assert_mfa_if_enrolled();
  perform authz.assert_actor(p_actor_id);
  select * into org from public.organizations where id=p_org_id and kind='team' for update;
  if not found then raise exception 'Organization not found' using errcode='P0002'; end if;
  select role into actor_role from public.org_members where org_id=p_org_id and user_id=p_actor_id;
  if actor_role is null then raise exception 'Organization not found' using errcode='P0002'; end if;
  if actor_role <> 'owner' then raise exception 'Only owners can delete organizations' using errcode='42501'; end if;
  if org.deleted_at is not null then return; end if;
  update public.organizations set deleted_at=now(),purge_after=now()+interval '30 days',updated_at=now() where id=p_org_id;
  insert into public.audit_events(user_id,user_email,org_id,action,title,surface,detail)
    values(p_actor_id,(select email from public.user_profiles where user_id=p_actor_id),p_org_id,'org.deleted',org.name,'organization',jsonb_build_object('purge_after',now()+interval '30 days'));
end;
$$;

-- Owner-only restore within the recovery period (live definition, guarded).
create or replace function public.restore_organization(p_org_id uuid, p_actor_id uuid)
 returns void
 language plpgsql
 security definer
 set search_path to ''
as $$
declare org public.organizations; actor_role text;
begin
  perform authz.assert_mfa_if_enrolled();
  perform authz.assert_actor(p_actor_id);
  select * into org from public.organizations where id=p_org_id and kind='team' for update;
  if not found then raise exception 'Organization not found' using errcode='P0002'; end if;
  select role into actor_role from public.org_members where org_id=p_org_id and user_id=p_actor_id;
  if actor_role is null then raise exception 'Organization not found' using errcode='P0002'; end if;
  if actor_role <> 'owner' then raise exception 'Only owners can restore organizations' using errcode='42501'; end if;
  if org.deleted_at is null then return; end if;
  if org.purge_after <= now() then raise exception 'Recovery period has ended' using errcode='23514'; end if;
  update public.organizations set deleted_at=null,purge_after=null,updated_at=now() where id=p_org_id;
  insert into public.audit_events(user_id,user_email,org_id,action,title,surface)
    values(p_actor_id,(select email from public.user_profiles where user_id=p_actor_id),p_org_id,'org.restored',org.name,'organization');
end;
$$;

-- Which of these organizations are somebody's personal organization. Answers
-- isPersonalOrg / teamOrgIdsAmong for any id, as the backend does today: a
-- document shared from another person's Personal workspace must still be
-- recognised as personal. It tells nothing beyond that.
create or replace function public.personal_org_ids_among(p_org_ids uuid[])
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select o.id
  from public.organizations o
  where o.id = any(p_org_ids[1:1000])
    and o.kind = 'personal';
$$;

-- ===========================================================================
-- Membership: role changes, departures
-- ===========================================================================

-- updateMember: an owner or admin changes another member's role, checked at
-- both ends (canManageOrgRole on the current and the new role). The last-owner
-- trigger still has the final say.
create or replace function public.set_org_member_role(
  p_org_id uuid,
  p_actor_id uuid,
  p_target_user_id uuid,
  p_role text
)
returns setof public.org_members
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_actor_role text;
  v_target_role text;
begin
  perform authz.assert_actor(p_actor_id);
  if p_role is null or p_role not in ('owner', 'admin', 'member') then
    raise exception 'invalid role' using errcode = '22023';
  end if;
  perform 1 from public.organizations
    where id = p_org_id and kind = 'team' and deleted_at is null for update;
  if not found then raise exception 'Organization not found' using errcode = 'P0002'; end if;
  v_actor_role := public.org_live_member_role(p_org_id, p_actor_id);
  if v_actor_role is null then raise exception 'Organization not found' using errcode = 'P0002'; end if;
  if v_actor_role not in ('owner', 'admin') then
    raise exception 'Only an organization admin can do that' using errcode = '42501';
  end if;
  select role into v_target_role from public.org_members
    where org_id = p_org_id and user_id = p_target_user_id for update;
  if v_target_role is null then raise exception 'Member not found' using errcode = 'P0002'; end if;
  if not public.org_can_manage_role(v_actor_role, v_target_role)
     or not public.org_can_manage_role(v_actor_role, p_role) then
    raise exception 'Only an organization owner can do that' using errcode = '42501';
  end if;
  return query
    update public.org_members
    set role = p_role, updated_at = now()
    where org_id = p_org_id and user_id = p_target_user_id
    returning *;
end;
$$;

-- removeMember (live definition, guarded). Callers other than the trusted
-- path must also hold a role in the LIVE organization, as getOrgRole requires.
create or replace function public.remove_org_member(p_org_id uuid, p_user_id uuid, p_actor_id uuid, p_successor_id uuid DEFAULT NULL::uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare actor_role text; target_role text;
begin
  perform authz.assert_actor(p_actor_id);
  if not authz.is_trusted_caller() and public.org_live_member_role(p_org_id, p_actor_id) is null then
    raise exception 'Organization not found' using errcode='P0002';
  end if;
  perform 1 from public.organizations where id=p_org_id and kind='team' for update;
  if not found then raise exception 'Organization not found' using errcode='P0002'; end if;
  select role into actor_role from public.org_members where org_id=p_org_id and user_id=p_actor_id;
  select role into target_role from public.org_members where org_id=p_org_id and user_id=p_user_id;
  if actor_role is null or target_role is null then raise exception 'Member not found' using errcode='P0002'; end if;
  if p_actor_id<>p_user_id and not (actor_role='owner' or (actor_role='admin' and target_role='member')) then
    raise exception 'Cannot remove this member' using errcode='42501'; end if;
  if target_role='owner' and not exists(select 1 from public.org_members where org_id=p_org_id and role='owner' and user_id<>p_user_id) then
    raise exception 'An organization must keep at least one owner' using errcode='23514'; end if;
  if p_successor_id is not null and (p_successor_id=p_user_id or not exists (
    select 1 from public.org_members where org_id=p_org_id and user_id=p_successor_id
  )) then raise exception 'Choose another current organization member' using errcode='23514'; end if;
  perform set_config('mike.departure_successor',coalesce(p_successor_id::text,''),true);
  perform set_config('mike.departure_actor',p_actor_id::text,true);
  delete from public.org_members where org_id=p_org_id and user_id=p_user_id;
  perform set_config('mike.departure_successor','',true);
  perform set_config('mike.departure_actor','',true);
end;
$$;

-- What removing these members would hand over and archive (getMemberHandover,
-- and removeMember before it removes). The guarded entry point over the
-- internal org_members_departure_items, which the departure trigger calls for
-- any member. Answered only to somebody who could go on to remove each of
-- them: themselves, or an admin who outranks them (authorizeRemovals).
create or replace function public.org_member_departure_preview(
  p_org_id uuid,
  p_user_ids uuid[],
  p_actor_id uuid
)
returns table(kind text, item_id uuid, title text, disposition text)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_actor_role text;
  v_target uuid;
  v_target_role text;
begin
  perform authz.assert_actor(p_actor_id);
  if not authz.is_trusted_caller() then
    if coalesce(cardinality(p_user_ids), 0) = 0 or cardinality(p_user_ids) > 101 then
      raise exception 'Choose between 1 and 101 members' using errcode = '22023';
    end if;
    v_actor_role := public.org_live_member_role(p_org_id, p_actor_id);
    if v_actor_role is null then
      raise exception 'Organization not found' using errcode = '42501';
    end if;
    foreach v_target in array p_user_ids loop
      v_target_role := public.org_live_member_role(p_org_id, v_target);
      if v_target_role is null then
        raise exception 'Member not found' using errcode = '42501';
      end if;
      if v_target is distinct from p_actor_id and not (
        v_actor_role in ('owner', 'admin')
        and public.org_can_manage_role(v_actor_role, v_target_role)
      ) then
        raise exception 'Cannot remove this member' using errcode = '42501';
      end if;
    end loop;
  end if;
  return query
    select i.kind, i.item_id, i.title, i.disposition
    from public.org_members_departure_items(p_org_id, p_user_ids) i;
end;
$$;

-- ===========================================================================
-- Invitations (closed table; these functions are the only way in)
-- ===========================================================================

-- The invitation columns the backend returns, plus the inviter's address.
create or replace function public.org_invitation_json(p_invitation public.org_invitations)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select to_jsonb(p_invitation) || jsonb_build_object(
    'invited_by_email',
    (select p.email from public.user_profiles p where p.user_id = p_invitation.invited_by)
  );
$$;

revoke all on function public.org_invitation_json(public.org_invitations) from public, anon, authenticated;
grant execute on function public.org_invitation_json(public.org_invitations) to service_role;

-- createInvitation after the backend's validation: an owner or admin invites
-- an address at a role they may appoint. Outcomes:
--   created | refreshed (an expired pending invitation, renewed in place)
--   member_exists | pending_exists | not_found | forbidden | owner_required
create or replace function public.create_org_invitation(
  p_org_id uuid,
  p_actor_id uuid,
  p_email text,
  p_role text
)
returns table(outcome text, invitation jsonb)
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_actor_role text;
  v_row public.org_invitations;
begin
  perform authz.assert_actor(p_actor_id);
  if v_email = '' or position('@' in v_email) = 0 then
    raise exception 'A valid email address is required' using errcode = '22023';
  end if;
  if p_role is null or p_role not in ('admin', 'member') then
    raise exception 'Role must be admin or member' using errcode = '22023';
  end if;
  perform 1 from public.organizations
    where id = p_org_id and kind = 'team' and deleted_at is null for update;
  if not found then return query select 'not_found'::text, null::jsonb; return; end if;
  v_actor_role := public.org_live_member_role(p_org_id, p_actor_id);
  if v_actor_role is null then return query select 'not_found'::text, null::jsonb; return; end if;
  if v_actor_role not in ('owner', 'admin') then return query select 'forbidden'::text, null::jsonb; return; end if;
  if not public.org_can_manage_role(v_actor_role, p_role) then
    return query select 'owner_required'::text, null::jsonb; return;
  end if;
  if exists (
    select 1 from public.user_profiles p
    join public.org_members m on m.user_id = p.user_id and m.org_id = p_org_id
    where p.email = v_email
  ) then
    return query select 'member_exists'::text, null::jsonb; return;
  end if;
  select * into v_row from public.org_invitations
    where org_id = p_org_id and email = v_email and status = 'pending' for update;
  if found then
    if v_row.expires_at > now() then
      return query select 'pending_exists'::text, null::jsonb; return;
    end if;
    update public.org_invitations
      set role = p_role, invited_by = p_actor_id, expires_at = now() + interval '14 days'
      where id = v_row.id
      returning * into v_row;
    return query select 'refreshed'::text, public.org_invitation_json(v_row); return;
  end if;
  begin
    insert into public.org_invitations (org_id, email, role, invited_by, status, expires_at)
    values (p_org_id, v_email, p_role, p_actor_id, 'pending', now() + interval '14 days')
    returning * into v_row;
  exception when unique_violation then
    return query select 'pending_exists'::text, null::jsonb; return;
  end;
  return query select 'created'::text, public.org_invitation_json(v_row);
end;
$$;

-- listInvitations: owners and admins of the live organization, newest first.
create or replace function public.list_org_invitations(p_org_id uuid, p_actor_id uuid)
returns setof jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform authz.assert_actor(p_actor_id);
  if coalesce(public.org_live_member_role(p_org_id, p_actor_id), '') not in ('owner', 'admin') then
    raise exception 'Only an organization admin can do that' using errcode = '42501';
  end if;
  return query
    select public.org_invitation_json(i)
    from public.org_invitations i
    where i.org_id = p_org_id
    order by i.created_at desc, i.id;
end;
$$;

-- cancelInvitation / resendInvitation. Outcomes:
--   cancelled | resent | not_found | forbidden | owner_required | answered
create or replace function public.change_org_invitation(
  p_org_id uuid,
  p_actor_id uuid,
  p_invitation_id uuid,
  p_action text
)
returns table(outcome text, invitation jsonb)
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_actor_role text;
  v_row public.org_invitations;
begin
  perform authz.assert_actor(p_actor_id);
  if p_action is null or p_action not in ('cancel', 'resend') then
    raise exception 'Unknown invitation action' using errcode = '22023';
  end if;
  v_actor_role := public.org_live_member_role(p_org_id, p_actor_id);
  if v_actor_role is null then return query select 'not_found'::text, null::jsonb; return; end if;
  if v_actor_role not in ('owner', 'admin') then return query select 'forbidden'::text, null::jsonb; return; end if;
  select * into v_row from public.org_invitations
    where id = p_invitation_id and org_id = p_org_id for update;
  if not found then return query select 'not_found'::text, null::jsonb; return; end if;
  if not public.org_can_manage_role(v_actor_role, v_row.role) then
    return query select 'owner_required'::text, null::jsonb; return;
  end if;
  if v_row.status = 'cancelled' then return query select 'not_found'::text, null::jsonb; return; end if;
  if v_row.status <> 'pending' then return query select 'answered'::text, null::jsonb; return; end if;
  if p_action = 'cancel' then
    update public.org_invitations
      set status = 'cancelled', cancelled_at = now()
      where id = v_row.id
      returning * into v_row;
    return query select 'cancelled'::text, public.org_invitation_json(v_row);
  else
    update public.org_invitations
      set expires_at = now() + interval '14 days'
      where id = v_row.id
      returning * into v_row;
    return query select 'resent'::text, public.org_invitation_json(v_row);
  end if;
end;
$$;

-- listMyInvitations: the pending, unexpired invitations addressed to the
-- caller's CONFIRMED address, in live organizations, with the organization's
-- name. The invitee is not a member yet, so this is how they see them.
create or replace function public.list_my_org_invitations(p_user_email text)
returns setof jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_email text := lower(btrim(coalesce(p_user_email, '')));
begin
  if not authz.actor_email_is(p_user_email) then
    raise exception 'caller is not the acting user' using errcode = '42501';
  end if;
  if v_email = '' then return; end if;
  return query
    select public.org_invitation_json(i) || jsonb_build_object('org_name', o.name)
    from public.org_invitations i
    join public.organizations o on o.id = i.org_id and o.deleted_at is null
    where i.email = v_email
      and i.status = 'pending'
      and i.expires_at > now()
    order by i.created_at desc, i.id;
end;
$$;

-- acceptInvitation / declineInvitation for the invitee. Outcomes:
--   accepted | declined | not_found | answered | expired
-- On accept, `role` is the role now in force: an invitation is a floor, never
-- a demotion (strongerOrgRole).
create or replace function public.answer_org_invitation(
  p_invitation_id uuid,
  p_user_id uuid,
  p_user_email text,
  p_accept boolean
)
returns table(outcome text, org_id uuid, role text, invited_role text, email text)
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_email text := lower(btrim(coalesce(p_user_email, '')));
  v_row public.org_invitations;
  v_existing text;
  v_effective text;
begin
  perform authz.assert_actor(p_user_id, p_user_email);
  if p_accept is null then raise exception 'Choose accept or decline' using errcode = '22023'; end if;
  select i.* into v_row
    from public.org_invitations i
    join public.organizations o on o.id = i.org_id and o.deleted_at is null
    where i.id = p_invitation_id
    for update of i;
  -- Another address's invitation reads as missing, never as forbidden.
  if not found or v_email = '' or v_row.email <> v_email then
    return query select 'not_found'::text, null::uuid, null::text, null::text, null::text; return;
  end if;
  if v_row.status = 'cancelled' then
    return query select 'not_found'::text, null::uuid, null::text, null::text, null::text; return;
  end if;
  if v_row.status <> 'pending' then
    return query select 'answered'::text, v_row.org_id, null::text, v_row.role, v_row.email; return;
  end if;
  if v_row.expires_at <= now() then
    return query select 'expired'::text, v_row.org_id, null::text, v_row.role, v_row.email; return;
  end if;
  if not p_accept then
    update public.org_invitations set status = 'declined', declined_at = now() where id = v_row.id;
    return query select 'declined'::text, v_row.org_id, null::text, v_row.role, v_row.email; return;
  end if;
  select m.role into v_existing from public.org_members m
    where m.org_id = v_row.org_id and m.user_id = p_user_id for update;
  v_effective := case
    when v_existing is null then v_row.role
    when (case v_existing when 'owner' then 3 when 'admin' then 2 else 1 end)
       >= (case v_row.role when 'owner' then 3 when 'admin' then 2 else 1 end) then v_existing
    else v_row.role
  end;
  if v_existing is null then
    insert into public.org_members (org_id, user_id, role)
    values (v_row.org_id, p_user_id, v_effective)
    on conflict on constraint org_members_org_id_user_id_key do nothing;
  elsif v_effective <> v_existing then
    -- Qualified: org_id and role are also this function's output columns.
    update public.org_members m set role = v_effective, updated_at = now()
      where m.org_id = v_row.org_id and m.user_id = p_user_id;
  end if;
  update public.org_invitations set status = 'accepted', accepted_at = now() where id = v_row.id;
  return query select 'accepted'::text, v_row.org_id, v_effective, v_row.role, v_row.email;
end;
$$;

-- ===========================================================================
-- Organization provider keys (closed table)
-- ===========================================================================
--
-- Who may use an organization's key (src/lib/providerCredentials/store.ts):
-- every member of the live organization (getEffectiveApiKeys checks
-- isOrgMember; getOrgApiKeySettings shows the status to any member). Who may
-- change it: its owners and admins (orgs.apiKeys.ts), never in a Personal
-- organization.

-- Provider, settings and switch: no secret.
create or replace function public.org_api_key_status(p_org_id uuid)
returns table(provider text, settings jsonb, enabled boolean)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not authz.is_trusted_caller() and authz.org_role(p_org_id) is null then
    return;
  end if;
  return query
    select k.provider, k.settings, k.enabled
    from public.org_api_keys k
    where k.org_id = p_org_id
    order by k.provider;
end;
$$;

-- The encrypted values, for running a member's work on the organization's
-- keys. Decryption needs the backend's own secret.
create or replace function public.org_api_key_secrets(p_org_id uuid)
returns table(id uuid, provider text, encrypted_key text, iv text, auth_tag text, settings jsonb, enabled boolean)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not authz.is_trusted_caller() and authz.org_role(p_org_id) is null then
    return;
  end if;
  return query
    select k.id, k.provider, k.encrypted_key, k.iv, k.auth_tag, k.settings, k.enabled
    from public.org_api_keys k
    where k.org_id = p_org_id
    order by k.provider;
end;
$$;

-- The owner/admin check shared by the key writers.
create or replace function public.org_api_key_assert_manager(p_org_id uuid)
 returns void
 language plpgsql
 stable
 set search_path to ''
as $$
begin
  perform authz.assert_mfa_if_enrolled();
  if not authz.is_trusted_caller() and not authz.is_team_org_admin(p_org_id) then
    raise exception 'Only an organization owner or admin can change its keys' using errcode = '42501';
  end if;
end;
$$;

revoke all on function public.org_api_key_assert_manager(uuid) from public, anon, authenticated;
grant execute on function public.org_api_key_assert_manager(uuid) to service_role;

-- saveApiKeyFor(orgKeyOwner): save or replace, and switch it on.
create or replace function public.save_org_api_key(
  p_org_id uuid,
  p_provider text,
  p_encrypted_key text,
  p_iv text,
  p_auth_tag text,
  p_settings jsonb default null,
  p_saved_by uuid default null
)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if p_saved_by is not null then
    perform authz.assert_actor(p_saved_by);
  end if;
  perform public.org_api_key_assert_manager(p_org_id);
  if coalesce(p_encrypted_key, '') = '' or coalesce(p_iv, '') = '' or coalesce(p_auth_tag, '') = '' then
    raise exception 'An encrypted key is required' using errcode = '22023';
  end if;
  insert into public.org_api_keys (org_id, provider, encrypted_key, iv, auth_tag, settings, enabled, updated_by, updated_at)
  values (
    p_org_id, p_provider, p_encrypted_key, p_iv, p_auth_tag, p_settings, true,
    case when authz.is_trusted_caller() then p_saved_by else authz.uid() end,
    now()
  )
  on conflict (org_id, provider) do update set
    encrypted_key = excluded.encrypted_key,
    iv = excluded.iv,
    auth_tag = excluded.auth_tag,
    settings = excluded.settings,
    enabled = true,
    updated_by = coalesce(excluded.updated_by, public.org_api_keys.updated_by),
    updated_at = now();
end;
$$;

-- saveApiKeyFor with an empty value: remove the key. True when one was removed.
create or replace function public.delete_org_api_key(p_org_id uuid, p_provider text)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  perform public.org_api_key_assert_manager(p_org_id);
  delete from public.org_api_keys where org_id = p_org_id and provider = p_provider;
  return found;
end;
$$;

-- setApiKeyEnabledFor: 'updated', 'removed' (turning on a key whose secret
-- the idle cleanup erased removes the row) or 'not_found'.
create or replace function public.set_org_api_key_enabled(p_org_id uuid, p_provider text, p_enabled boolean)
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  perform public.org_api_key_assert_manager(p_org_id);
  if p_enabled is null then raise exception 'enabled is required' using errcode = '22023'; end if;
  update public.org_api_keys
    set enabled = p_enabled, updated_at = now()
    where org_id = p_org_id and provider = p_provider
      and (not p_enabled or encrypted_key is not null);
  if found then return 'updated'; end if;
  if p_enabled then
    delete from public.org_api_keys
      where org_id = p_org_id and provider = p_provider and encrypted_key is null;
    if found then return 'removed'; end if;
  end if;
  return 'not_found';
end;
$$;

-- updateApiKeySettings: change the setting saved with an existing key.
create or replace function public.update_org_api_key_settings(p_org_id uuid, p_provider text, p_settings jsonb)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  perform public.org_api_key_assert_manager(p_org_id);
  update public.org_api_keys
    set settings = p_settings, updated_at = now()
    where org_id = p_org_id and provider = p_provider;
  return found;
end;
$$;

-- recordStoredCredentialUse for an organization's key: a member whose work
-- used it marks it used (at most once per p_stale_before window).
create or replace function public.touch_org_api_key(p_key_id uuid, p_stale_before timestamptz)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  update public.org_api_keys k
    set last_used_at = now()
    where k.id = p_key_id
      and (k.last_used_at is null or k.last_used_at < p_stale_before)
      and (authz.is_trusted_caller() or authz.org_role(k.org_id) is not null);
end;
$$;

-- ===========================================================================
-- Router model lists
-- ===========================================================================

-- replace_org_router_models (live definition, guarded): owners and admins of
-- a live team organization.
create or replace function public.replace_org_router_models(target_org_id uuid, target_router text, target_model_ids text[])
 returns void
 language plpgsql
 security definer
 set search_path to ''
as $$
begin
  perform authz.assert_mfa_if_enrolled();
  if not authz.is_trusted_caller() and not authz.is_team_org_admin(target_org_id) then
    raise exception 'Only an organization owner or admin can change its models' using errcode = '42501';
  end if;

  if target_router !~ '^[a-z0-9][a-z0-9_-]{0,63}$' then
    raise exception 'Invalid router slug';
  end if;

  if coalesce(array_length(target_model_ids, 1), 0) > 50 then
    raise exception 'A router can have at most 50 selected models';
  end if;

  perform pg_advisory_xact_lock(
    hashtextextended('org:' || target_org_id::text || ':' || target_router, 0)
  );

  delete from public.org_router_models
  where org_id = target_org_id and router = target_router;

  insert into public.org_router_models (
    org_id,
    router,
    model_id,
    sort_order
  )
  select
    target_org_id,
    target_router,
    model_id,
    ordinality - 1
  from unnest(coalesce(target_model_ids, '{}'::text[]))
    with ordinality as selected(model_id, ordinality);
end;
$$;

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

-- ===========================================================================
-- Departure archives
-- ===========================================================================

create or replace function public.list_org_departure_archives(p_org_id uuid, p_actor_id uuid, p_limit integer DEFAULT 51, p_offset integer DEFAULT 0)
returns setof public.org_departure_archives
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform authz.assert_actor(p_actor_id);
  if not authz.is_trusted_caller() and coalesce(public.org_live_member_role(p_org_id, p_actor_id), '') <> 'owner' then
    raise exception 'Only organization owners can manage archived work' using errcode='42501';
  end if;
  return query
  select a.* from public.org_departure_archives a
  where a.org_id=p_org_id and a.expires_at>now()
    and exists(select 1 from public.org_members m where m.org_id=p_org_id and m.user_id=p_actor_id and m.role='owner')
  order by a.archived_at,a.id limit greatest(1,least(p_limit,101)) offset greatest(0,p_offset);
end;
$$;

create or replace function public.list_org_departure_work(p_org_id uuid, p_actor_id uuid, p_limit integer DEFAULT 2001)
returns table(id uuid, kind text, item_id uuid, title text, archived_at timestamp with time zone, expires_at timestamp with time zone, former_user_id uuid, former_display_name text, former_email text, documents integer, chats integer, tabular_reviews integer)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform authz.assert_actor(p_actor_id);
  if not authz.is_trusted_caller() and coalesce(public.org_live_member_role(p_org_id, p_actor_id), '') <> 'owner' then
    raise exception 'Only organization owners can manage archived work' using errcode='42501';
  end if;
  return query
  select a.id,a.kind,a.item_id,a.title,a.archived_at,a.expires_at,a.former_user_id,p.display_name,p.email,
    case a.kind when 'project' then (select count(*)::integer from public.documents d where d.project_id=a.item_id)
      when 'skill' then (select count(*)::integer from public.documents d where d.skill_id=a.item_id) end,
    case when a.kind='project' then (select count(*)::integer from public.chats c where c.project_id=a.item_id) end,
    case when a.kind='project' then (select count(*)::integer from public.tabular_reviews r where r.project_id=a.item_id) end
  from public.org_departure_archives a
  left join public.user_profiles p on p.user_id=a.former_user_id
  where a.org_id=p_org_id and a.expires_at>now()
    and exists(select 1 from public.org_members m where m.org_id=p_org_id and m.user_id=p_actor_id and m.role='owner')
  order by a.expires_at,a.archived_at,a.id limit greatest(1,least(p_limit,5001));
end;
$$;

create or replace function public.resolve_org_departure_archive(p_org_id uuid, p_archive_id uuid, p_actor_id uuid, p_successor_id uuid default null::uuid, p_delete boolean default false)
 returns void
 language plpgsql
 security definer
 set search_path to ''
as $$
declare archived public.org_departure_archives; item_table text; dependent record;
begin
  if p_delete then
    perform authz.assert_mfa_if_enrolled();
  end if;
  perform authz.assert_actor(p_actor_id);
  if not authz.is_trusted_caller() and coalesce(public.org_live_member_role(p_org_id, p_actor_id), '') <> 'owner' then
    raise exception 'Only organization owners can manage archived work' using errcode='42501';
  end if;
  perform 1 from public.organizations where id=p_org_id for update;
  if not exists(select 1 from public.org_members where org_id=p_org_id and user_id=p_actor_id and role='owner') then
    raise exception 'Only organization owners can manage archived work' using errcode='42501'; end if;
  select * into archived from public.org_departure_archives where id=p_archive_id and org_id=p_org_id for update;
  if not found then raise exception 'Archived item not found' using errcode='P0002'; end if;
  if not p_delete and archived.expires_at<=now() then raise exception 'The recovery period has ended' using errcode='23514'; end if;
  item_table:=case archived.kind when 'project' then 'projects' when 'skill' then 'skills' when 'chat' then 'chats'
    when 'tabular_review' then 'tabular_reviews' else 'documents' end;
  if p_delete then
    execute format('delete from public.%I where id=$1 and org_id=$2',item_table) using archived.item_id,p_org_id;
  else
    if p_successor_id is null or not exists(select 1 from public.org_members where org_id=p_org_id and user_id=p_successor_id) then
      raise exception 'Choose a current organization member' using errcode='23514'; end if;
    -- Restore library dependencies alongside their conversation/review.
    for dependent in select a.id from public.org_departure_archives a
      join public.org_item_document_ids(archived.kind,archived.item_id) d on d.document_id=a.item_id
      where a.org_id=p_org_id and a.kind='document' and a.expires_at>now() loop
      perform public.resolve_org_departure_archive(p_org_id,dependent.id,p_actor_id,p_successor_id,false);
    end loop;
    execute format('update public.%I set archived_at=null where id=$1 and org_id=$2',item_table) using archived.item_id,p_org_id;
    perform public.assign_org_departure_item(p_org_id,archived.kind,archived.item_id,p_successor_id,p_actor_id);
  end if;
  delete from public.org_departure_archives where id=archived.id;
  insert into public.org_departure_events(org_id,actor_id,action,detail) values(p_org_id,p_actor_id,
    case when p_delete then 'item.deleted' else 'item.recovered' end,
    jsonb_build_object('kind',archived.kind,'item_id',archived.item_id,'assigned_to',p_successor_id));
end;
$$;

-- ===========================================================================
-- Private content (owners and permitted admins opening a member's item)
-- ===========================================================================

create or replace function public.list_org_private_content(p_org_id uuid, p_actor_id uuid, p_limit integer DEFAULT 50, p_offset integer DEFAULT 0, p_search text DEFAULT ''::text)
returns table(kind text, item_id uuid, title text, user_id uuid, display_name text, email text, has_access boolean)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare page_end bigint := greatest(0,p_offset)::bigint+greatest(1,least(p_limit,101));
begin
  perform authz.assert_actor(p_actor_id);
  if not public.can_access_org_private_content(p_org_id,p_actor_id) then
    raise exception 'Private content permission required' using errcode='42501';
  end if;
  -- The catalogue of org_private_content_items, one arm per kind. The page
  -- is ordered by (lower(title), kind, item_id) and kind is constant within
  -- an arm, so the page can only contain each arm's first offset+limit rows
  -- in (lower(title), id) order: each arm stops there (index order for
  -- projects, skills, chats and reviews) and only those are sorted.
  return query select item.kind,item.item_id,item.title,item.user_id,profile.display_name,profile.email,
    exists(select 1 from public.org_private_content_access a where a.org_id=p_org_id and a.user_id=p_actor_id and a.kind=item.kind and a.item_id=item.item_id)
    from (
      select * from (select 'project'::text kind,p.id item_id,p.name title,p.user_id
        from public.projects p
        where p.org_id=p_org_id and p.archived_at is null and p.visibility='private' and p.user_id is distinct from p_actor_id
          and (p_search='' or position(lower(p_search) in lower(coalesce(p.name,'')))>0)
        order by lower(p.name) nulls last,p.id limit page_end) project_page
      union all
      select * from (select 'skill'::text kind,w.id item_id,w.title title,w.user_id
        from public.skills w
        where w.org_id=p_org_id and w.archived_at is null and w.visibility='private' and w.user_id is distinct from p_actor_id
          and (p_search='' or position(lower(p_search) in lower(coalesce(w.title,'')))>0)
        order by lower(w.title) nulls last,w.id limit page_end) skill_page
      union all
      select * from (select 'chat'::text kind,c.id item_id,c.title title,c.user_id
        from public.chats c
        where c.org_id=p_org_id and c.archived_at is null and c.project_id is null and c.user_id is distinct from p_actor_id
          and (p_search='' or position(lower(p_search) in lower(coalesce(c.title,'')))>0)
        order by lower(c.title) nulls last,c.id limit page_end) chat_page
      union all
      select * from (select 'tabular_review'::text kind,r.id item_id,r.title title,r.user_id
        from public.tabular_reviews r
        where r.org_id=p_org_id and r.archived_at is null and r.project_id is null and r.user_id is distinct from p_actor_id
          and (p_search='' or position(lower(p_search) in lower(coalesce(r.title,'')))>0)
        order by lower(r.title) nulls last,r.id limit page_end) tabular_review_page
      union all
      select * from (select 'document'::text kind,d.id item_id,coalesce(v.filename,'Untitled document') title,d.user_id
        from public.documents d left join public.document_versions v on v.id=d.current_version_id and v.deleted_at is null
        where d.org_id=p_org_id and d.archived_at is null and d.project_id is null and d.skill_id is null and d.user_id is distinct from p_actor_id
          and (p_search='' or position(lower(p_search) in lower(coalesce(coalesce(v.filename,'Untitled document'),'')))>0)
        order by lower(coalesce(v.filename,'Untitled document')) nulls last,d.id limit page_end) document_page
    ) item left join public.user_profiles profile on profile.user_id=item.user_id
    order by lower(item.title) nulls last,item.kind,item.item_id
    limit greatest(1,least(p_limit,101)) offset greatest(0,p_offset);
end;
$$;

create or replace function public.set_org_private_content_permission(p_org_id uuid, p_actor_id uuid, p_target_id uuid, p_enabled boolean)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare target_email text;
begin
  perform authz.assert_actor(p_actor_id);
  perform 1 from public.organizations where id=p_org_id and kind='team' and deleted_at is null for update;
  if not found then raise exception 'Organization not found' using errcode='P0002'; end if;
  perform 1 from public.org_members where org_id=p_org_id and user_id=p_actor_id and role='owner' for update;
  if not found then raise exception 'Owner required' using errcode='42501'; end if;
  perform 1 from public.org_members where org_id=p_org_id and user_id=p_target_id and role='admin' for update;
  if not found then raise exception 'Choose an organization admin' using errcode='23514'; end if;
  if p_enabled is null then raise exception 'Choose a permission' using errcode='23514'; end if;
  update public.org_members set can_access_private_content=p_enabled,updated_at=now()
    where org_id=p_org_id and user_id=p_target_id;
  select email into target_email from public.user_profiles where user_id=p_target_id;
  insert into public.audit_events(org_id,user_id,action,title,surface,detail)
    values(p_org_id,p_actor_id,'org.private_content.permission_changed',target_email,'organization',
      jsonb_build_object('target_user_id',p_target_id,'enabled',p_enabled));
end;
$$;

create or replace function public.open_org_private_content(p_org_id uuid, p_actor_id uuid, p_kind text, p_item_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare item_title text;
begin
  perform authz.assert_actor(p_actor_id);
  perform 1 from public.organizations where id=p_org_id and kind='team' and deleted_at is null for update;
  if not found then raise exception 'Organization not found' using errcode='P0002'; end if;
  perform 1 from public.org_members where org_id=p_org_id and user_id=p_actor_id for update;
  if not public.can_access_org_private_content(p_org_id,p_actor_id) then
    raise exception 'Private content permission required' using errcode='42501';
  end if;
  select title into item_title from public.org_private_content_items(p_org_id) where kind=p_kind and item_id=p_item_id;
  if not found then raise exception 'Item not found' using errcode='P0002'; end if;
  insert into public.org_private_content_access(org_id,user_id,kind,item_id) values(p_org_id,p_actor_id,p_kind,p_item_id)
    on conflict(org_id,user_id,kind,item_id) do update set opened_at=now();
  -- Grant and audit entry commit together. An audit failure denies access.
  insert into public.audit_events(org_id,user_id,action,title,surface,detail)
    values(p_org_id,p_actor_id,'org.private_content.opened',left(item_title,300),'organization',
      jsonb_build_object('kind',p_kind,'item_id',p_item_id,'access','viewer'));
end;
$$;

create or replace function public.close_org_private_content(p_org_id uuid, p_actor_id uuid, p_kind text, p_item_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform authz.assert_actor(p_actor_id);
  delete from public.org_private_content_access where org_id=p_org_id and user_id=p_actor_id and kind=p_kind and item_id=p_item_id;
  if found then
    insert into public.audit_events(org_id,user_id,action,surface,detail)
      values(p_org_id,p_actor_id,'org.private_content.closed','organization',jsonb_build_object('kind',p_kind,'item_id',p_item_id));
  end if;
end;
$$;

-- listOrgPrivateContentAccess: the items the caller has opened (live verdict).
create or replace function public.list_org_private_content_access(p_org_ids uuid[], p_user_id text, p_offset integer DEFAULT 0)
returns table(kind text, item_id uuid)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform authz.assert_actor(p_user_id);
  return query
  select a.kind,a.item_id from public.org_private_content_access a
    join lateral public.org_private_content_item(a.org_id,a.kind,a.item_id) item on item.kind=a.kind and item.item_id=a.item_id
    where a.org_id=any(p_org_ids) and a.user_id=(case when p_user_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then p_user_id::uuid end)
      and public.can_access_org_private_content(a.org_id,a.user_id)
    order by a.org_id,a.kind,a.item_id limit 500 offset greatest(0,p_offset);
end;
$$;

-- hasOrgPrivateContentAccess: the guarded entry point over the internal
-- verdicts org_private_access_role / org_private_document_access, which the
-- schema's role functions call for any user and so stay unguarded and closed.
create or replace function public.check_org_private_content_access(
  p_org_id uuid,
  p_kind text,
  p_item_id uuid,
  p_user_id text
)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform authz.assert_actor(p_user_id);
  if p_org_id is null or p_item_id is null then return false; end if;
  if p_kind = 'document' then
    return coalesce(public.org_private_document_access(p_org_id, p_item_id, p_user_id), false);
  end if;
  return public.org_private_access_role(p_org_id, p_kind, p_item_id, p_user_id) is not null;
end;
$$;

-- ===========================================================================
-- Audit
-- ===========================================================================

-- organization_audit_events_page (live definition, guarded). The caller's
-- address must be their confirmed one or empty: it decides which grants the
-- page's access verdicts honour.
create or replace function public.organization_audit_events_page(p_org_id uuid, p_actor_id uuid, p_actor_email text, p_filter jsonb DEFAULT '{}'::jsonb, p_sort_by text DEFAULT 'created_at'::text, p_sort_direction text DEFAULT 'desc'::text, p_offset integer DEFAULT 0, p_limit integer DEFAULT 50)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare candidates text; filtered text; result jsonb; ordering text;
begin
  perform authz.assert_actor(p_actor_id, p_actor_email);
  if not exists(select 1 from public.active_org_members m
    where m.org_id=p_org_id and m.user_id=p_actor_id and m.role in ('owner','admin')) then
    return jsonb_build_object('events','[]'::jsonb,'total',0);
  end if;
  if p_sort_by is null or p_sort_by not in ('created_at','user_email','title','model')
    or p_sort_direction is null or p_sort_direction not in ('asc','desc') then
    raise exception 'Invalid audit sort' using errcode='22023';
  end if;
  p_limit:=greatest(1,least(coalesce(p_limit,50),2000));
  p_offset:=greatest(0,least(coalesce(p_offset,0),200000000));
  ordering:=format('%I %s nulls last, id asc',p_sort_by,p_sort_direction);
  -- Only allowlisted sort identifiers are interpolated. All filter values
  -- remain bound parameters, including arrays, search patterns and dates.
  candidates:=$query$
    select a.* from public.audit_events a where a.org_id=$1
      -- Profile matches are resolved once per call: the organization's
      -- distinct actors (an index seek per actor, as organization_audit_actors
      -- does), each profile read by its key, instead of a profile probe per
      -- event or a pass over every profile on the platform.
      and ($4->>'username_pattern' is null or a.user_email ilike $4->>'username_pattern'
        or a.user_id = any(array(
          with recursive actors as (
            (select e.user_id from public.audit_events e
              where e.org_id=$1 and e.user_id is not null order by e.user_id limit 1)
            union all
            select next_actor.user_id from actors previous cross join lateral (
              select e.user_id from public.audit_events e
              where e.org_id=$1 and e.user_id>previous.user_id order by e.user_id limit 1
            ) next_actor
          )
          select profile.user_id from actors cross join lateral (
            select p.user_id,p.display_name,p.email from public.user_profiles p where p.user_id=actors.user_id offset 0
          ) profile
          where profile.display_name ilike $4->>'username_pattern' or profile.email ilike $4->>'username_pattern')))
      and ($4->>'action' is null or a.action=$4->>'action')
      and ($4->>'status' is null or a.status=$4->>'status')
      and ($4->>'surface' is null or a.surface=$4->>'surface')
      and ($4->>'actor_user_id' is null or a.user_id=($4->>'actor_user_id')::uuid)
      and ($4->>'from' is null or a.created_at>=($4->>'from')::timestamptz)
      and ($4->>'to' is null or a.created_at<=($4->>'to')::timestamptz)
      and (not ($4 ? 'event_ids') or a.id=any(array(select jsonb_array_elements_text($4->'event_ids')::uuid)))
      and (not ($4 ? 'user_ids') or a.user_id=any(array(select jsonb_array_elements_text($4->'user_ids')::uuid)))
  $query$;
  if p_filter->>'title_pattern' is not null or p_sort_by='title' then
    -- These operations depend on visible titles, so they necessarily inspect
    -- the metadata-filtered candidates. Materialize once for both count/page.
    filtered:=format($query$
      with candidates as (%s), visible as materialized (
        select * from public.organization_audit_events($1,$2,$3,array(select id from candidates))
      ), filtered as not materialized (
        select * from visible where $4->>'title_pattern' is null or title ilike $4->>'title_pattern'
      ), page as (select * from filtered order by %s limit $5 offset $6)
      select jsonb_build_object(
        'events',coalesce((select jsonb_agg(to_jsonb(page) order by %s) from page),'[]'::jsonb),
        'total',(select count(*) from filtered))
    $query$,candidates,ordering,ordering);
  else
    -- NOT MATERIALIZED permits the count and page to use separate index scans.
    -- The expensive resource joins/permission checks see only this page's IDs.
    filtered:=format($query$
      with candidates as not materialized (%s),
      page as materialized (select id from candidates order by %s limit $5 offset $6),
      visible as (
        select * from public.organization_audit_events($1,$2,$3,array(select id from page))
      )
      select jsonb_build_object(
        'events',coalesce((select jsonb_agg(to_jsonb(visible) order by %s) from visible),'[]'::jsonb),
        'total',(select count(*) from candidates))
    $query$,candidates,ordering,ordering);
  end if;
  execute filtered into result using p_org_id,p_actor_id,p_actor_email,coalesce(p_filter,'{}'::jsonb),p_limit,p_offset;
  return result;
end;
$$;

-- organization_audit_actors (live definition, guarded; plpgsql so a foreign
-- actor id raises).
create or replace function public.organization_audit_actors(p_org_id uuid, p_actor_id uuid, p_search text DEFAULT ''::text, p_offset integer DEFAULT 0, p_limit integer DEFAULT 21)
returns table(user_id uuid, email text, display_name text, profile_photo text)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform authz.assert_actor(p_actor_id);
  return query
  -- Seek to the next distinct actor using the leading (org_id,user_id)
  -- index columns. DISTINCT ON would read every historical event first.
  with recursive actors as (
    (select a.user_id, a.user_email
     from public.audit_events a
     where a.org_id=p_org_id and a.user_id is not null and exists (
       select 1 from public.active_org_members m
       where m.org_id=p_org_id and m.user_id=p_actor_id and m.role in ('owner','admin')
     )
     order by a.user_id,a.created_at desc,a.id desc limit 1)
    union all
    select next_actor.user_id,next_actor.user_email
    from actors previous
    cross join lateral (
      select a.user_id,a.user_email from public.audit_events a
      where a.org_id=p_org_id and a.user_id>previous.user_id
      order by a.user_id,a.created_at desc,a.id desc limit 1
    ) next_actor
  ), identities as (
    select a.user_id, coalesce(nullif(btrim(p.email), ''), a.user_email) as email,
      nullif(btrim(p.display_name), '') as display_name, p.profile_photo,
      a.user_email as recorded_email
    from actors a left join public.user_profiles p on p.user_id = a.user_id
  )
  select i.user_id, i.email, i.display_name, i.profile_photo from identities i
  where strpos(lower(coalesce(i.display_name, '')), lower(left(coalesce(p_search, ''), 200))) > 0
    or strpos(lower(coalesce(i.email, '')), lower(left(coalesce(p_search, ''), 200))) > 0
    or strpos(lower(coalesce(i.recorded_email, '')), lower(left(coalesce(p_search, ''), 200))) > 0
  order by lower(coalesce(i.display_name, i.email, i.user_id::text)), i.user_id
  limit greatest(0, least(coalesce(p_limit, 21), 51))
  offset greatest(0, coalesce(p_offset, 0));
end;
$$;

-- The names of the organizations the caller's own events happened in, for
-- the personal activity view (they acted there, so the name is theirs to see
-- even after leaving).
create or replace function public.audit_organization_names(p_org_ids uuid[], p_actor_id uuid)
returns table(id uuid, name text)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform authz.assert_actor(p_actor_id);
  return query
    select o.id, o.name
    from public.organizations o
    where o.id = any(p_org_ids[1:1000])
      and exists (
        select 1 from public.audit_events a
        where a.org_id = o.id and a.user_id = p_actor_id
      );
end;
$$;

-- The one way to add to the audit ledger from a request (lib/audit.ts).
--
-- For a signed-in caller the actor is the caller: p_user_id must be their own
-- id and p_user_email empty or their confirmed address. The event's shape is
-- validated, the organization it names (explicitly or as detail.org_id) must
-- be one the caller belongs to, holds an invitation to, or has just left
-- (org.member.left), and every project, chat, review, document or skill it
-- names must be one the caller can open, unless it no longer exists (an event
-- recorded after a deletion). Events the database itself records
-- (private-content access, departures, deletion, restore, purge) cannot be
-- written this way. The trusted path records for any user, as before.
create or replace function public.record_audit_event(p_user_id uuid, p_action text, p_status text default 'completed'::text, p_title text default null::text, p_surface text default null::text, p_org_id uuid default null::uuid, p_project_id uuid default null::uuid, p_chat_id uuid default null::uuid, p_document_id uuid default null::uuid, p_review_id uuid default null::uuid, p_model text default null::text, p_detail jsonb default null::jsonb, p_user_email text default null::text)
 returns uuid
 language plpgsql
 security definer
 set search_path to ''
as $$
declare
  v_trusted boolean := authz.is_trusted_caller();
  v_org uuid := p_org_id;
  v_skill uuid;
  v_id uuid;
  v_uuid constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
begin
  perform authz.assert_actor(p_user_id, p_user_email);

  -- The shape of what a signed-in caller sends. The trusted path is the
  -- backend's own events, written as it always wrote them.
  if not v_trusted then
    if p_action is null or length(p_action) > 100
       or p_action !~ '^[a-z][a-z0-9_]*(\.[a-z0-9_]+){0,5}$' then
      raise exception 'Invalid audit action' using errcode = '22023';
    end if;
    if coalesce(p_status, 'completed') not in ('completed', 'cancelled', 'failed') then
      raise exception 'Invalid audit status' using errcode = '22023';
    end if;
    if p_surface is not null and p_surface !~ '^[a-z][a-z0-9_]{0,49}$' then
      raise exception 'Invalid audit surface' using errcode = '22023';
    end if;
    if p_model is not null and length(p_model) > 200 then
      raise exception 'Invalid audit model' using errcode = '22023';
    end if;
    if p_detail is not null and (jsonb_typeof(p_detail) <> 'object' or octet_length(p_detail::text) > 16384) then
      raise exception 'Invalid audit detail' using errcode = '22023';
    end if;
  end if;

  if not v_trusted then
    if p_action like 'org.private\_content.%' or p_action like 'org.departure.%'
       or p_action in ('org.deleted', 'org.restored', 'org.purged') then
      raise exception 'This event is recorded by the database' using errcode = '42501';
    end if;

    if v_org is null and p_detail ? 'org_id' and p_detail->>'org_id' ~* v_uuid then
      v_org := (p_detail->>'org_id')::uuid;
    end if;
    -- Events about administering the organization come from its owners and
    -- admins.
    if v_org is not null
       and (p_action in ('org.member.role_changed', 'org.member.removed', 'org.data.deleted',
                         'org.invite.created', 'org.invite.resent', 'org.invite.cancelled')
            or p_action like 'org.api\_key.%' or p_action like 'org.router\_models.%'
            or p_action like 'org.member\_exports.%' or p_action like 'org.member\_deletes.%')
       and coalesce(authz.org_role(v_org), '') not in ('owner', 'admin') then
      raise exception 'This event is recorded by an organization admin' using errcode = '42501';
    end if;
    if v_org is not null and authz.org_role(v_org) is null
       and not (p_action in ('org.invite.accepted', 'org.invite.declined') and exists (
         -- A live invitation, or one the caller answered just now (the
         -- declined event is recorded after the answer).
         select 1 from public.org_invitations i
         where i.org_id = v_org and authz.email() <> '' and i.email = authz.email()
           and (
             (i.status = 'pending' and i.expires_at > now())
             or coalesce(i.declined_at, i.accepted_at) > now() - interval '10 minutes'
           )
       ))
       and not (
         p_action = 'org.member.left' and exists (
           select 1 from public.org_departure_events e
           where e.org_id = v_org and e.actor_id = authz.uid()
             and e.action = 'member.departed'
             and e.created_at > now() - interval '10 minutes'
         )
       ) then
      raise exception 'Not a member of this organization' using errcode = '42501';
    end if;

    if p_project_id is not null
       and exists (select 1 from public.projects where id = p_project_id)
       and authz.project_role(p_project_id) is null then
      raise exception 'Project not accessible' using errcode = '42501';
    end if;
    if p_chat_id is not null
       and exists (select 1 from public.chats where id = p_chat_id)
       and authz.chat_role(p_chat_id) is null then
      raise exception 'Chat not accessible' using errcode = '42501';
    end if;
    if p_review_id is not null
       and exists (select 1 from public.tabular_reviews where id = p_review_id)
       and authz.review_role(p_review_id) is null then
      raise exception 'Review not accessible' using errcode = '42501';
    end if;
    if p_document_id is not null
       and exists (select 1 from public.documents where id = p_document_id)
       and authz.document_role(p_document_id) is null then
      raise exception 'Document not accessible' using errcode = '42501';
    end if;
    if p_detail ? 'skill_id' and p_detail->>'skill_id' ~* v_uuid then
      v_skill := (p_detail->>'skill_id')::uuid;
      if exists (select 1 from public.skills where id = v_skill)
         and authz.skill_role(v_skill) is null then
        raise exception 'Skill not accessible' using errcode = '42501';
      end if;
    end if;
  end if;

  insert into public.audit_events (
    user_id, org_id, user_email, action, status, title, surface,
    project_id, chat_id, document_id, review_id, model, detail
  ) values (
    case when v_trusted then p_user_id else authz.uid() end,
    p_org_id,
    p_user_email,
    p_action,
    coalesce(p_status, 'completed'),
    left(p_title, 300),
    p_surface,
    p_project_id, p_chat_id, p_document_id, p_review_id,
    p_model,
    p_detail
  )
  returning id into v_id;
  return v_id;
end;
$$;

-- ===========================================================================
-- Execute privileges
-- ===========================================================================

-- Close every function this domain owns, then open the entry points.
do $$
declare
  f regprocedure;
begin
  for f in
    select p.oid::regprocedure
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in (
        'ensure_personal_organization', 'org_members_guard_personal', 'org_invitations_guard_personal',
        'org_members_protect_last_owner', 'cleanup_org_admin_access_overrides', 'cleanup_removed_org_member_overrides',
        'revoke_org_private_content_on_membership_change', 'clear_org_private_item_access',
        'clear_org_private_access_on_deletion', 'sync_org_logo_updated_at', 'org_archive_deleted_item',
        'require_active_organization', 'audit_event_org', 'audit_org_departure', 'validate_org_access_override',
        'replace_org_router_models', 'remove_org_member', 'soft_delete_organization', 'restore_organization',
        'purge_expired_organizations', 'org_default_departure_successor', 'org_members_departure_items',
        'org_member_sole_owned_items', 'org_member_private_standalone', 'assign_org_member_items',
        'assign_org_departure_item', 'resolve_org_departure_archive', 'expire_org_departure_archives',
        'list_org_departure_archives', 'list_org_departure_work', 'prepare_account_org_departures',
        'organization_audit_events', 'organization_audit_events_page', 'organization_audit_actors',
        'can_access_org_private_content', 'org_private_content_items', 'org_private_content_item',
        'org_private_access_role', 'org_private_document_access', 'set_org_private_content_permission',
        'open_org_private_content', 'close_org_private_content', 'list_org_private_content',
        'list_org_private_content_access', 'org_item_is_ownerless', 'ownerless_org_item_ids',
        'org_item_document_ids',
        'create_organization', 'organizations_guard_owner_columns', 'personal_org_ids_among',
        'set_org_member_role', 'org_member_departure_preview', 'create_org_invitation',
        'list_org_invitations', 'change_org_invitation', 'list_my_org_invitations',
        'answer_org_invitation', 'org_api_key_status', 'org_api_key_secrets', 'save_org_api_key',
        'delete_org_api_key', 'set_org_api_key_enabled', 'update_org_api_key_settings',
        'touch_org_api_key', 'check_org_private_content_access', 'audit_organization_names',
        'record_audit_event'
      )
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end;
$$;

-- Request-path entry points: each binds its acting user to the caller and
-- authorizes what it names.
grant execute on function
  public.create_organization(text, uuid),
  public.soft_delete_organization(uuid, uuid),
  public.restore_organization(uuid, uuid),
  public.personal_org_ids_among(uuid[]),
  public.set_org_member_role(uuid, uuid, uuid, text),
  public.remove_org_member(uuid, uuid, uuid, uuid),
  public.org_member_departure_preview(uuid, uuid[], uuid),
  public.create_org_invitation(uuid, uuid, text, text),
  public.list_org_invitations(uuid, uuid),
  public.change_org_invitation(uuid, uuid, uuid, text),
  public.list_my_org_invitations(text),
  public.answer_org_invitation(uuid, uuid, text, boolean),
  public.org_api_key_status(uuid),
  public.org_api_key_secrets(uuid),
  public.save_org_api_key(uuid, text, text, text, text, jsonb, uuid),
  public.delete_org_api_key(uuid, text),
  public.set_org_api_key_enabled(uuid, text, boolean),
  public.update_org_api_key_settings(uuid, text, jsonb),
  public.touch_org_api_key(uuid, timestamptz),
  public.replace_org_router_models(uuid, text, text[]),
  public.org_item_is_ownerless(text, uuid),
  public.ownerless_org_item_ids(uuid[]),
  public.list_org_departure_archives(uuid, uuid, integer, integer),
  public.list_org_departure_work(uuid, uuid, integer),
  public.resolve_org_departure_archive(uuid, uuid, uuid, uuid, boolean),
  public.list_org_private_content(uuid, uuid, integer, integer, text),
  public.set_org_private_content_permission(uuid, uuid, uuid, boolean),
  public.open_org_private_content(uuid, uuid, text, uuid),
  public.close_org_private_content(uuid, uuid, text, uuid),
  public.list_org_private_content_access(uuid[], text, integer),
  public.check_org_private_content_access(uuid, text, uuid, text),
  public.organization_audit_events_page(uuid, uuid, text, jsonb, text, text, integer, integer),
  public.organization_audit_actors(uuid, uuid, text, integer, integer),
  public.audit_organization_names(uuid[], uuid),
  public.record_audit_event(uuid, text, text, text, text, uuid, uuid, uuid, uuid, uuid, text, jsonb, text)
to authenticated;
revoke all on function public.ownerless_org_item_ids(uuid[]) from public, anon;
grant execute on function public.ownerless_org_item_ids(uuid[]) to authenticated, service_role;
revoke all on function public.org_item_is_ownerless(text, uuid) from public, anon;
grant execute on function public.org_item_is_ownerless(text, uuid) to authenticated, service_role;

-- Whether a member of the organization has confirmed the address their
-- profile carries: what org_members_by_email reports as `confirmed`. The
-- sharing functions ask it before they give a member access. For the owner
-- only: they run as the owner.
create or replace function authz.org_member_confirmed(p_org_id uuid, p_user_id uuid)
returns boolean
language plpgsql stable security definer set search_path = ''
as $$
begin
  -- plpgsql: auth.users is read when this is called, not when it is loaded.
  return exists (
    select 1
    from public.user_profiles p
    join public.org_members m on m.user_id = p.user_id and m.org_id = p_org_id
    join auth.users u on u.id = p.user_id
    where p.user_id = p_user_id
      and u.email_confirmed_at is not null
      and lower(u.email) = p.email
  );
end;
$$;

revoke all on function authz.org_member_confirmed(uuid, uuid)
  from public, anon, authenticated, service_role;

create or replace function public.org_members_by_email(p_org_id uuid, p_emails text[])
returns table (email text, user_id uuid, role text, confirmed boolean)
language plpgsql stable security definer set search_path = ''
as $$
-- Not `language sql`, which Postgres would check against auth.users when this
-- file is loaded: what that table has is the sign-in's business, not this one's.
begin
  -- A signed-in caller is answered about an organization it belongs to, and
  -- about no other.
  if not authz.is_trusted_caller() and authz.org_role(p_org_id) is null then
    return;
  end if;
  return query
  select p.email, m.user_id, m.role, u.email_confirmed_at is not null and lower(u.email) = p.email
  from public.user_profiles p
  join public.org_members m on m.user_id = p.user_id and m.org_id = p_org_id
  join auth.users u on u.id = p.user_id
  where p.email = any (p_emails);
end;
$$;

revoke all on function public.org_members_by_email(uuid, text[])
  from public, anon;
grant execute on function public.org_members_by_email(uuid, text[])
  to authenticated, service_role;

notify pgrst, 'reload schema';
