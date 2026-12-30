-- Migration date: 2026-12-29

-- Playbooks as the signed-in user.
--
-- Opens the playbook tables to user requests under row-level security, and
-- adds the narrow functions for the writes a user may not make directly:
--
--   playbooks                       open: viewers read, editors edit, owners
--                                   delete. The source file's storage key,
--                                   file name and import model are written
--                                   only by the import worker.
--   playbook_runs                   open for the caller's own runs: insert a
--                                   running run, fail it, delete it. Results
--                                   are written by publish_playbook_review.
--   playbook_imports                open for the caller's own attempts: insert
--                                   a running attempt, advance or fail it. The
--                                   saved playbook is recorded by the worker.
--   playbook_sources                read by viewers, deleted by editors; added
--                                   only through add_playbook_source, which
--                                   derives the storage key.
--   playbook_shares                 read-only to users; written through
--   playbook_org_access_overrides   share_playbook / revoke_playbook_access.
--
-- Access is decided by public.playbook_access_role, the SQL twin of
-- resolvePlaybookRole (src/modules/playbooks/playbooks.access.ts), reached
-- for the caller through authz.playbook_role and authz.playbook_ids.
--
-- Depends on 20261229_11_authz_request_identity.sql.
-- Safe to re-run.

-- ---------------------------------------------------------------------------
-- Access verdicts
-- ---------------------------------------------------------------------------

-- One user's role on one playbook: 'owner', 'editor', 'viewer' or null.
--
--   organization playbook: membership of a live organization is required,
--     even of the creator; then creator -> owner; an organization owner on a
--     public playbook -> owner; a deny override -> none; another override ->
--     its role; a public playbook -> viewer; otherwise none.
--   personal playbook: creator -> owner; otherwise the role shared with the
--     user's confirmed address, if any.
--
-- Unguarded: it answers for any user. Callers pass the caller (the authz
-- helpers below) or a user they have bound to the caller (assert_actor).
create or replace function public.playbook_access_role(
  p_playbook_id uuid,
  p_user_id uuid,
  p_user_email text
)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when b.org_id is not null then (
      select case
        when m.role is null then null
        when b.user_id = p_user_id then 'owner'
        when m.role = 'owner' and b.visibility = 'organization' then 'owner'
        when o.role = 'deny' then null
        when o.role is not null then o.role
        when b.visibility = 'organization' then 'viewer'
        else null
      end
      from (select 1) as one
      left join (
        select mm.role
        from public.org_members mm
        join public.organizations org on org.id = mm.org_id
        where mm.org_id = b.org_id
          and mm.user_id = p_user_id
          and org.deleted_at is null
      ) m on true
      left join public.playbook_org_access_overrides o
        on o.playbook_id = b.id
       and o.org_id = b.org_id
       and o.user_id = p_user_id
    )
    when b.user_id = p_user_id then 'owner'
    else (
      select s.role
      from public.playbook_shares s
      where s.playbook_id = b.id
        and coalesce(p_user_email, '') <> ''
        and s.shared_with_email = lower(trim(p_user_email))
    )
  end
  from public.playbooks b
  where b.id = p_playbook_id
    and p_user_id is not null;
$$;

revoke all on function public.playbook_access_role(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.playbook_access_role(uuid, uuid, text) to service_role;

-- The caller's role on a playbook, or null.
create or replace function authz.playbook_role(p_playbook_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select public.playbook_access_role(p_playbook_id, authz.uid(), authz.email());
$$;

-- Every playbook the caller can open, for set-based policies:
--   using (playbook_id in (select authz.playbook_ids()))
-- Exactly the ids for which authz.playbook_role is not null.
create or replace function authz.playbook_ids()
returns setof uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  return query
    with orgs as (
      select m.org_id, m.role
      from public.org_members m
      join public.organizations o on o.id = m.org_id
      where m.user_id = authz.uid()
        and o.deleted_at is null
    )
    -- Created: personal, or in an organization the caller still belongs to.
    select b.id
    from public.playbooks b
    where b.user_id = authz.uid()
      and (b.org_id is null or b.org_id in (select orgs.org_id from orgs))
    union
    -- Public in the caller's organizations, unless the caller is denied (an
    -- organization owner owns every public playbook, deny or not).
    select b.id
    from public.playbooks b
    join orgs on orgs.org_id = b.org_id
    where b.visibility = 'organization'
      and (
        orgs.role = 'owner'
        or not exists (
          select 1
          from public.playbook_org_access_overrides o
          where o.playbook_id = b.id
            and o.org_id = b.org_id
            and o.user_id = authz.uid()
            and o.role = 'deny'
        )
      )
    union
    -- Given by an override in an organization the caller belongs to.
    select o.playbook_id
    from public.playbook_org_access_overrides o
    join public.playbooks b on b.id = o.playbook_id and b.org_id = o.org_id
    join orgs on orgs.org_id = b.org_id
    where o.user_id = authz.uid()
      and o.role <> 'deny'
    union
    -- Shared with the caller's confirmed address (personal playbooks only).
    select s.playbook_id
    from public.playbook_shares s
    join public.playbooks b on b.id = s.playbook_id
    where b.org_id is null
      and authz.email() <> ''
      and s.shared_with_email = authz.email();
end;
$$;

grant execute on function authz.playbook_role(uuid), authz.playbook_ids()
  to authenticated, service_role;

-- The email the functions below match grants against: the caller's confirmed
-- address for a user request, the address the trusted caller passed otherwise.
create or replace function public.playbook_actor_email(p_user_email text)
returns text
language sql
stable
set search_path = ''
as $$
  select case
    when authz.is_trusted_caller() then lower(trim(coalesce(p_user_email, '')))
    else authz.email()
  end;
$$;

-- Called only inside the security definer functions below.
revoke all on function public.playbook_actor_email(text) from public, anon, authenticated;
grant execute on function public.playbook_actor_email(text) to service_role;

-- ---------------------------------------------------------------------------
-- playbooks
-- ---------------------------------------------------------------------------

alter table public.playbooks enable row level security;

revoke all on public.playbooks from anon, authenticated;
grant select on public.playbooks to authenticated;

-- Not source_storage_key, source_filename or import_model: the import worker
-- writes those with the file it stored.
grant insert (
  id, user_id, org_id, visibility, name, description, content_json,
  created_at, updated_at
) on public.playbooks to authenticated;

-- Not user_id or org_id: a playbook is never moved by its users.
grant update (name, description, content_json, visibility, updated_at)
  on public.playbooks to authenticated;
grant delete on public.playbooks to authenticated;

drop policy if exists playbooks_select_member on public.playbooks;

create policy playbooks_select_member on public.playbooks
  for select to authenticated
  using (id in (select authz.playbook_ids()));

-- Created by the caller, personally or in an organization they belong to.
drop policy if exists playbooks_insert_creator on public.playbooks;

create policy playbooks_insert_creator on public.playbooks
  for insert to authenticated
  with check (
    user_id = (select authz.uid())
    and (org_id is null or authz.org_role(org_id) is not null)
  );

-- Editors change rules and details; visibility needs an owner (trigger below).
drop policy if exists playbooks_update_editor on public.playbooks;

create policy playbooks_update_editor on public.playbooks
  for update to authenticated
  using (authz.role_at_least(authz.playbook_role(id), 'editor'))
  with check (authz.role_at_least(authz.playbook_role(id), 'editor'));

drop policy if exists playbooks_delete_owner on public.playbooks;

create policy playbooks_delete_owner on public.playbooks
  for delete to authenticated
  using (authz.playbook_role(id) = 'owner');

-- Opening a playbook to its organization, or closing it, is an access change:
-- only an owner may make it (updatePlaybookContent's canManageAccess check).
create or replace function public.guard_playbook_visibility_change()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.visibility is distinct from old.visibility
     and not authz.is_trusted_caller()
     and authz.playbook_role(old.id) is distinct from 'owner' then
    raise exception 'Only an owner of this playbook can change who can open it.'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

revoke all on function public.guard_playbook_visibility_change() from public, anon, authenticated;

drop trigger if exists playbook_visibility_guard on public.playbooks;

create trigger playbook_visibility_guard
  before update of visibility on public.playbooks
  for each row execute function public.guard_playbook_visibility_change();

-- ---------------------------------------------------------------------------
-- playbook_runs
-- ---------------------------------------------------------------------------
--
-- Request path: insert a running run (beginPlaybookReview), heartbeat and fail
-- it when a chat turn runs the review inline, delete one, read one's own.
-- Completion (status, summary, findings, edited version) is written only by
-- publish_playbook_review.

alter table public.playbook_runs enable row level security;

revoke all on public.playbook_runs from anon, authenticated;
grant select on public.playbook_runs to authenticated;
grant insert (
  id, playbook_id, content_json, user_id, model, document_name, document_id,
  review_mode, review_scope, status, findings_json, started_at, created_at, updated_at
) on public.playbook_runs to authenticated;
grant update (status, error, completed_at, updated_at)
  on public.playbook_runs to authenticated;
grant delete on public.playbook_runs to authenticated;

-- The caller's own runs, of playbooks the caller can still open: a run's
-- rules snapshot is its playbook's policy (see buildJsonExport).
drop policy if exists playbook_runs_select_runner on public.playbook_runs;

create policy playbook_runs_select_runner on public.playbook_runs
  for select to authenticated
  using (
    user_id = (select authz.uid())
    and playbook_id in (select authz.playbook_ids())
  );

-- A new run is running, of a playbook the caller can open, on a document the
-- caller can open.
drop policy if exists playbook_runs_insert_runner on public.playbook_runs;

create policy playbook_runs_insert_runner on public.playbook_runs
  for insert to authenticated
  with check (
    user_id = (select authz.uid())
    and status = 'running'
    and (findings_json is null or findings_json = '[]'::jsonb)
    and authz.playbook_role(playbook_id) is not null
    and (document_id is null or authz.document_role(document_id) is not null)
  );

-- Only a running run, and only to running (heartbeat) or failed.
drop policy if exists playbook_runs_update_runner on public.playbook_runs;

create policy playbook_runs_update_runner on public.playbook_runs
  for update to authenticated
  using (user_id = (select authz.uid()) and status = 'running')
  with check (
    user_id = (select authz.uid())
    and status in ('running', 'failed')
  );

drop policy if exists playbook_runs_delete_runner on public.playbook_runs;

create policy playbook_runs_delete_runner on public.playbook_runs
  for delete to authenticated
  using (user_id = (select authz.uid()));

-- ---------------------------------------------------------------------------
-- playbook_imports
-- ---------------------------------------------------------------------------
--
-- Request path: insert a running attempt and advance or fail it
-- (beginPlaybookImport). The worker records the saved playbook (playbook_id
-- on completion) with the secret key. Deleting attempts is account or
-- organization cleanup, which runs with the secret key or purge_org_playbooks.

alter table public.playbook_imports enable row level security;

revoke all on public.playbook_imports from anon, authenticated;
grant select on public.playbook_imports to authenticated;
grant insert (
  id, user_id, filename, requested_name, model, status, stage, playbook_id,
  org_id, started_at, created_at, updated_at
) on public.playbook_imports to authenticated;
grant update (stage, org_id, target_updated_at, status, error, completed_at, updated_at)
  on public.playbook_imports to authenticated;

drop policy if exists playbook_imports_select_importer on public.playbook_imports;

create policy playbook_imports_select_importer on public.playbook_imports
  for select to authenticated
  using (user_id = (select authz.uid()));

-- playbook_id names the playbook a replacement asked for, before the request
-- has checked it may edit it (a refused target is recorded as a failed
-- attempt). It holds that playbook only once target_updated_at is set, which
-- the update policy allows to editors alone.
drop policy if exists playbook_imports_insert_importer on public.playbook_imports;

create policy playbook_imports_insert_importer on public.playbook_imports
  for insert to authenticated
  with check (
    user_id = (select authz.uid())
    and status = 'running'
    and (org_id is null or authz.org_role(org_id) is not null)
  );

drop policy if exists playbook_imports_update_importer on public.playbook_imports;

create policy playbook_imports_update_importer on public.playbook_imports
  for update to authenticated
  using (user_id = (select authz.uid()) and status = 'running')
  with check (
    user_id = (select authz.uid())
    and status in ('running', 'failed')
    and (org_id is null or authz.org_role(org_id) is not null)
    and (
      target_updated_at is null
      or authz.role_at_least(authz.playbook_role(playbook_id), 'editor')
    )
  );

-- ---------------------------------------------------------------------------
-- playbook_sources
-- ---------------------------------------------------------------------------

alter table public.playbook_sources enable row level security;

revoke all on public.playbook_sources from anon, authenticated;
grant select, delete on public.playbook_sources to authenticated;

drop policy if exists playbook_sources_select_viewer on public.playbook_sources;

create policy playbook_sources_select_viewer on public.playbook_sources
  for select to authenticated
  using (playbook_id in (select authz.playbook_ids()));

-- Deleting queues the stored file's cleanup (queue_playbook_storage_cleanup):
-- the key comes from the row, which only add_playbook_source and the worker
-- write.
drop policy if exists playbook_sources_delete_editor on public.playbook_sources;

create policy playbook_sources_delete_editor on public.playbook_sources
  for delete to authenticated
  using (authz.role_at_least(authz.playbook_role(playbook_id), 'editor'));

-- Add a supplementary document whose bytes the caller has stored at the key
-- this returns. The key is derived here, never taken from the caller:
-- playbooks/<creator>/<playbook>/sources/<source id>.<type>, the same
-- formula as storeSource (playbooks.sources.ts).
create or replace function public.add_playbook_source(
  p_playbook_id uuid,
  p_user_id uuid,
  p_user_email text,
  p_source_id uuid,
  p_filename text,
  p_file_type text,
  p_size_bytes integer,
  p_extracted_text text
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_book public.playbooks%rowtype;
  v_key text;
  v_filename text := left(trim(coalesce(p_filename, '')), 255);
  v_text text := coalesce(p_extracted_text, '');
begin
  perform authz.assert_actor(p_user_id, p_user_email);
  if not authz.role_at_least(
    public.playbook_access_role(p_playbook_id, p_user_id, public.playbook_actor_email(p_user_email)),
    'editor'
  ) then
    raise exception 'You can view this playbook but not change it.' using errcode = '42501';
  end if;
  if p_source_id is null or p_file_type not in ('docx', 'pdf') then
    raise exception 'Add a .docx or .pdf file.' using errcode = '22023';
  end if;
  if p_size_bytes is null or p_size_bytes <= 0 or p_size_bytes > 25 * 1024 * 1024 then
    raise exception 'Supplementary documents must be 25 MB or smaller.' using errcode = '22023';
  end if;
  if length(v_text) > 2000000 then
    raise exception 'The document text is too long.' using errcode = '22023';
  end if;
  if v_filename = '' then
    v_filename := 'document.' || p_file_type;
  end if;

  -- Serializes adds to one playbook, so the limit holds.
  select * into v_book from public.playbooks where id = p_playbook_id for update;
  if not found then
    raise exception 'Playbook not found.' using errcode = '42501';
  end if;
  if (select count(*) from public.playbook_sources s where s.playbook_id = p_playbook_id) >= 20 then
    raise exception 'A playbook can keep up to 20 supplementary documents.' using errcode = '22023';
  end if;

  v_key := format('playbooks/%s/%s/sources/%s.%s', v_book.user_id, v_book.id, p_source_id, p_file_type);
  insert into public.playbook_sources (
    id, playbook_id, filename, file_type, storage_key, size_bytes,
    extracted_text, text_length, created_by
  ) values (
    p_source_id, p_playbook_id, v_filename, p_file_type, v_key, p_size_bytes,
    v_text, length(v_text), p_user_id
  );
  return v_key;
end;
$$;

revoke all on function public.add_playbook_source(uuid, uuid, text, uuid, text, text, integer, text) from public, anon;
grant execute on function public.add_playbook_source(uuid, uuid, text, uuid, text, text, integer, text)
  to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- playbook_shares and playbook_org_access_overrides
-- ---------------------------------------------------------------------------
--
-- Permission rows: read by those who may see the roster, written only by
-- share_playbook and revoke_playbook_access.

alter table public.playbook_shares enable row level security;
alter table public.playbook_org_access_overrides enable row level security;

revoke all on public.playbook_shares from anon, authenticated;
revoke all on public.playbook_org_access_overrides from anon, authenticated;
grant select on public.playbook_shares to authenticated;
grant select on public.playbook_org_access_overrides to authenticated;

-- The caller's own grants, and the recipients of a playbook the caller can
-- open (the people dialog lists them to every viewer).
drop policy if exists playbook_shares_select_viewer on public.playbook_shares;

create policy playbook_shares_select_viewer on public.playbook_shares
  for select to authenticated
  using (
    (
      (select authz.email()) <> ''
      and shared_with_email = (select authz.email())
    )
    or playbook_id in (select authz.playbook_ids())
  );

-- The caller's own override (deny included), every override of a playbook
-- the caller owns, and the non-deny overrides of one the caller can open:
-- who is walled off is for the playbook's owners to see.
drop policy if exists playbook_org_access_overrides_select_viewer on public.playbook_org_access_overrides;

create policy playbook_org_access_overrides_select_viewer on public.playbook_org_access_overrides
  for select to authenticated
  using (
    user_id = (select authz.uid())
    or (
      playbook_id in (select authz.playbook_ids())
      -- Per row only for a deny on a playbook the caller can open; an owner
      -- can always open it.
      and (role <> 'deny' or authz.playbook_role(playbook_id) = 'owner')
    )
  );

-- Give people a role on a playbook the caller owns: by email for a personal
-- playbook, to organization members for an organization's. Replicates
-- sharePlaybook (playbooks.sharing.ts) and findAssignableOrgMembers
-- (lib/orgAccessOverrides.ts), including their messages. Every target is
-- checked before anything is written.
create or replace function public.share_playbook(
  p_playbook_id uuid,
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
  v_email text := public.playbook_actor_email(p_user_email);
  v_book public.playbooks%rowtype;
  v_emails text[];
  v_target text;
  v_target_id uuid;
  v_member_role text;
  v_targets uuid[] := '{}';
begin
  perform authz.assert_actor(p_user_id, p_user_email);
  if public.playbook_access_role(p_playbook_id, p_user_id, v_email) is distinct from 'owner' then
    raise exception 'Only an owner of this playbook can do that.' using errcode = '42501';
  end if;
  select * into v_book from public.playbooks where id = p_playbook_id for update;

  select coalesce(array_agg(e order by first_seen), '{}')
    into v_emails
  from (
    select lower(trim(value)) as e, min(ordinality) as first_seen
    from unnest(coalesce(p_emails, '{}')) with ordinality as t(value, ordinality)
    where value is not null and trim(value) <> ''
    group by lower(trim(value))
  ) normalized;
  if cardinality(v_emails) = 0 or cardinality(v_emails) > 50 then
    raise exception 'Add between 1 and 50 email addresses.' using errcode = '22023';
  end if;
  if exists (select 1 from unnest(v_emails) e where length(e) > 320 or position('@' in e) = 0) then
    raise exception 'Use valid email addresses.' using errcode = '22023';
  end if;
  if v_email <> '' and v_email = any(v_emails) then
    raise exception 'You cannot share a playbook with yourself.' using errcode = '22023';
  end if;

  if v_book.org_id is not null then
    if p_role is null or p_role not in ('owner', 'editor', 'viewer', 'deny') then
      raise exception 'Choose owner, editor, viewer or deny.' using errcode = '22023';
    end if;
    foreach v_target in array v_emails loop
      select p.user_id into v_target_id
      from public.user_profiles p
      where p.email = v_target
      limit 1;
      select m.role into v_member_role
      from public.org_members m
      where m.org_id = v_book.org_id and m.user_id = v_target_id;
      if v_target_id is null or v_member_role is null then
        raise exception 'Only current organization members can be assigned a role'
          using errcode = '22023';
      end if;
      if v_target_id = v_book.user_id then
        raise exception 'The creator is always an owner' using errcode = '22023';
      end if;
      if v_member_role = 'owner' and v_book.visibility = 'organization' then
        raise exception 'Organization owners always own a public item' using errcode = '22023';
      end if;
      -- Anybody can be walled off; access is given to a confirmed address only.
      if p_role <> 'deny' and not authz.org_member_confirmed(v_book.org_id, v_target_id) then
        raise exception 'This member hasn''t confirmed their email address yet, so they can''t be given access'
          using errcode = '22023';
      end if;
      v_targets := v_targets || v_target_id;
    end loop;
    insert into public.playbook_org_access_overrides as o (
      playbook_id, org_id, user_id, role, assigned_by, updated_at
    )
    select v_book.id, v_book.org_id, t.user_id, p_role, p_user_id, now()
    from unnest(v_targets) as t(user_id)
    on conflict (playbook_id, user_id) do update
      set role = excluded.role,
          org_id = excluded.org_id,
          assigned_by = excluded.assigned_by,
          updated_at = excluded.updated_at;
    return;
  end if;

  if p_role is null or p_role not in ('owner', 'editor', 'viewer') then
    raise exception 'Choose owner, editor or viewer.' using errcode = '22023';
  end if;
  select e into v_target
  from unnest(v_emails) with ordinality as t(e, n)
  where not exists (select 1 from public.user_profiles p where p.email = t.e)
  order by n
  limit 1;
  if v_target is not null then
    raise exception '% does not belong to a Mike user.', v_target using errcode = '22023';
  end if;
  insert into public.playbook_shares as s (playbook_id, shared_by_user_id, shared_with_email, role)
  select v_book.id, p_user_id, e, p_role
  from unnest(v_emails) as t(e)
  on conflict (playbook_id, shared_with_email) do update
    set role = excluded.role,
        shared_by_user_id = excluded.shared_by_user_id;
end;
$$;

revoke all on function public.share_playbook(uuid, uuid, text, text[], text) from public, anon;
grant execute on function public.share_playbook(uuid, uuid, text, text[], text)
  to authenticated, service_role;

-- Remove one grant from a playbook the caller owns: a share id, or a member's
-- user id for an organization's playbook. False when there was none.
create or replace function public.revoke_playbook_access(
  p_playbook_id uuid,
  p_user_id uuid,
  p_user_email text,
  p_grant_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_org uuid;
  v_visibility text;
  v_role text;
  v_removed integer;
begin
  perform authz.assert_actor(p_user_id, p_user_email);
  if public.playbook_access_role(
    p_playbook_id, p_user_id, public.playbook_actor_email(p_user_email)
  ) is distinct from 'owner' then
    raise exception 'Only an owner of this playbook can do that.' using errcode = '42501';
  end if;
  select org_id, visibility into v_org, v_visibility from public.playbooks where id = p_playbook_id;
  if v_org is not null then
    select o.role into v_role
    from public.playbook_org_access_overrides o
    where o.playbook_id = p_playbook_id and o.user_id = p_grant_id;
    if v_role is null then
      return false;
    end if;
    -- Lifting a wall on a public playbook gives the member what every member
    -- has, so it takes a confirmed address like any other way of giving it.
    if v_visibility = 'organization' and v_role = 'deny'
       and not authz.org_member_confirmed(v_org, p_grant_id) then
      raise exception 'This member hasn''t confirmed their email address yet, so they can''t be given access'
        using errcode = '22023';
    end if;
    delete from public.playbook_org_access_overrides
    where playbook_id = p_playbook_id and user_id = p_grant_id and role = v_role;
  else
    delete from public.playbook_shares
    where playbook_id = p_playbook_id and id = p_grant_id;
  end if;
  get diagnostics v_removed = row_count;
  return v_removed > 0;
end;
$$;

revoke all on function public.revoke_playbook_access(uuid, uuid, text, uuid) from public, anon;
grant execute on function public.revoke_playbook_access(uuid, uuid, text, uuid)
  to authenticated, service_role;

-- The organization roster of a playbook the caller can open, as
-- listOrgAccessPeople computes it for playbooks (members hold Viewer on a
-- public playbook; owners do not take over a private one). Deny is listed
-- only to the playbook's owners. Empty for a personal playbook.
create or replace function public.playbook_member_roster(
  p_playbook_id uuid,
  p_user_id uuid,
  p_user_email text
)
returns table (
  user_id uuid,
  email text,
  display_name text,
  profile_photo text,
  role text,
  has_override boolean
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_role text;
begin
  perform authz.assert_actor(p_user_id, p_user_email);
  v_role := public.playbook_access_role(
    p_playbook_id, p_user_id, public.playbook_actor_email(p_user_email)
  );
  if v_role is null then
    raise exception 'Playbook not found.' using errcode = '42501';
  end if;
  return query
  select r.user_id, r.email, r.display_name, r.profile_photo, r.role, r.has_override
  from (
    select
      m.user_id,
      p.email,
      p.display_name,
      p.profile_photo,
      case
        when m.user_id = b.user_id
          or (m.role = 'owner' and b.visibility = 'organization') then 'owner'
        else coalesce(
          o.role,
          case when b.visibility = 'organization' then 'viewer' end
        )
      end as role,
      (
        o.role is not null
        and not (
          m.user_id = b.user_id
          or (m.role = 'owner' and b.visibility = 'organization')
        )
      ) as has_override,
      m.created_at as joined_at
    from public.playbooks b
    join public.org_members m on m.org_id = b.org_id
    join public.user_profiles p on p.user_id = m.user_id
    left join public.playbook_org_access_overrides o
      on o.playbook_id = b.id and o.user_id = m.user_id
    where b.id = p_playbook_id
      and p.email is not null
      and p.email <> ''
  ) r
  where r.role is not null
    and (v_role = 'owner' or r.role <> 'deny')
  -- In the order people joined, as the member list has them.
  order by r.joined_at, r.user_id;
end;
$$;

revoke all on function public.playbook_member_roster(uuid, uuid, text) from public, anon;
grant execute on function public.playbook_member_roster(uuid, uuid, text)
  to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Replacement imports
-- ---------------------------------------------------------------------------

-- The running replacement imports of a playbook the caller can open, whoever
-- started them, with whether a job is still queued or claimed for each: what
-- assertPlaybookNotBeingReplaced needs before a content write. Other users'
-- import rows and db_jobs are not readable by the caller.
create or replace function public.playbook_running_replacements(
  p_playbook_id uuid,
  p_user_id uuid,
  p_user_email text
)
returns table (
  id uuid,
  status text,
  started_at timestamptz,
  updated_at timestamptz,
  target_updated_at timestamptz,
  job_live boolean
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform authz.assert_actor(p_user_id, p_user_email);
  if public.playbook_access_role(
    p_playbook_id, p_user_id, public.playbook_actor_email(p_user_email)
  ) is null then
    raise exception 'Playbook not found.' using errcode = '42501';
  end if;
  return query
  select i.id, i.status, i.started_at, i.updated_at, i.target_updated_at,
    exists (
      select 1 from public.db_jobs j
      where j.dedupe_key = 'playbook.import:' || i.id::text
        and j.status in ('pending', 'running')
    )
  from public.playbook_imports i
  where i.playbook_id = p_playbook_id
    and i.status = 'running'
    and i.target_updated_at is not null;
end;
$$;

revoke all on function public.playbook_running_replacements(uuid, uuid, text) from public, anon;
grant execute on function public.playbook_running_replacements(uuid, uuid, text)
  to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Organization purge
-- ---------------------------------------------------------------------------

-- Every playbook an organization owns, public or private, with its runs,
-- sources, shares and overrides (cascades), then its finished import records:
-- deleteOrgPlaybooks (modules/orgs/orgs.dataCleanup.ts) for an organization
-- owner, who cannot see a private playbook to delete it directly. The storage
-- triggers queue the files' cleanup. Returns the number of playbooks deleted.
create or replace function public.purge_org_playbooks(p_org_id uuid, p_user_id uuid)
 returns integer
 language plpgsql
 security definer
 set search_path to ''
as $$
declare
  v_deleted integer;
begin
  perform authz.assert_mfa_if_enrolled();
  perform authz.assert_actor(p_user_id);
  if not authz.is_trusted_caller() and not authz.is_org_owner(p_org_id) then
    raise exception 'Only an organization owner can delete its playbooks.'
      using errcode = '42501';
  end if;
  -- Work still running stops first: its waiting job goes, its running job
  -- is marked canceled, and it writes nothing once its row is gone.
  perform public.cancel_db_jobs(array(
    select 'playbook.review:' || r.id::text
      from public.playbook_runs r
      join public.playbooks p on p.id = r.playbook_id
     where p.org_id = p_org_id and r.status = 'running'
    union all
    select 'playbook.import:' || i.id::text
      from public.playbook_imports i
     where i.org_id = p_org_id and i.status = 'running'
  ));
  delete from public.playbooks where org_id = p_org_id;
  get diagnostics v_deleted = row_count;
  delete from public.playbook_imports where org_id = p_org_id;
  return v_deleted;
end;
$$;

revoke all on function public.purge_org_playbooks(uuid, uuid) from public, anon;
grant execute on function public.purge_org_playbooks(uuid, uuid) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- publish_playbook_review
-- ---------------------------------------------------------------------------
--
-- Completes a review: the run's findings and, for a Word document, the new
-- version with its tracked changes. Called from the request path when a chat
-- turn runs a review inline (run_playbook), and by the playbook.review
-- worker. Unchanged for the trusted path. For a user request it is bound to
-- the caller's own run, and the new version's storage path must be exactly
-- the one prepareDocumentReviewEdits (documents.reviewPublication.ts)
-- derives, on a document the caller may edit, with no other storage path.
create or replace function public.publish_playbook_review(p_run_id uuid, p_user_id uuid, p_summary text, p_findings jsonb, p_document_id uuid DEFAULT NULL::uuid, p_expected_version_id uuid DEFAULT NULL::uuid, p_expected_storage_path text DEFAULT NULL::text, p_version jsonb DEFAULT NULL::jsonb, p_edits jsonb DEFAULT '[]'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $$
declare
  v_run public.playbook_runs%rowtype;
  v_current uuid;
  v_document_exists boolean := false;
  v_source_exists boolean := false;
  v_source_path text;
  v_source_document_id uuid;
  v_source_deleted timestamptz;
  v_version jsonb;
  v_version_id uuid;
  v_findings jsonb := p_findings;
  v_item jsonb;
  v_index integer;
  v_annotation jsonb;
  v_native boolean := p_version is not null;
  v_disposition text := 'published';
  v_completed_at timestamptz := clock_timestamp();
begin
  perform authz.assert_actor(p_user_id);
  if not authz.is_trusted_caller() and p_version is not null then
    if jsonb_typeof(p_version) is distinct from 'object'
       or p_document_id is null
       or exists (
         select 1 from jsonb_object_keys(p_version) k
         where k not in ('id', 'storage_path', 'source', 'filename', 'file_type',
                         'size_bytes', 'page_count', 'content_sha256')
       )
       or (p_version->>'id') is null
       or (p_version->>'id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       or p_version->>'storage_path' is distinct from format(
         'documents/%s/%s/edits/%s.docx',
         p_user_id, p_document_id, replace(p_version->>'id', '-', '')
       ) then
      raise exception 'invalid_review_version' using errcode = '22023';
    end if;
    if not authz.role_at_least(authz.document_role(p_document_id), 'editor') then
      raise exception 'review_document_not_editable' using errcode = '42501';
    end if;
  end if;

  if p_summary is null or p_findings is null or jsonb_typeof(p_findings) <> 'array'
     or jsonb_array_length(p_findings) > 1000
     or p_edits is null or jsonb_typeof(p_edits) <> 'array'
     or jsonb_array_length(p_edits) > 1000 then
    raise exception 'invalid_review_publication' using errcode = '22023';
  end if;
  if exists(
    select 1 from jsonb_array_elements(p_findings) as f(value)
    where jsonb_typeof(f.value) is distinct from 'object' or f.value ? 'edit'
  ) then
    raise exception 'findings_must_be_unlinked_objects' using errcode = '22023';
  end if;

  -- Parent first, consistent with existing document lifecycle primitives.
  -- Lock source bytes as well: updateDocumentVersion can replace that row's
  -- storage path without updating/locking the parent document pointer.
  if v_native then
    if p_document_id is null or p_expected_version_id is null
       or p_expected_storage_path is null or jsonb_typeof(p_version) <> 'object'
       or jsonb_array_length(p_edits) = 0 then
      raise exception 'invalid_review_document' using errcode = '22023';
    end if;
    select current_version_id into v_current
      from public.documents where id = p_document_id for update;
    v_document_exists := found;
    select storage_path, deleted_at, document_id
      into v_source_path, v_source_deleted, v_source_document_id
      from public.document_versions
      where id = p_expected_version_id
      for share;
    v_source_exists := found;
  elsif jsonb_array_length(p_edits) <> 0 then
    raise exception 'edits_require_version' using errcode = '22023';
  end if;

  select * into v_run from public.playbook_runs
    where id = p_run_id and user_id = p_user_id for update;
  if not found then
    return jsonb_build_object('disposition', 'missing');
  end if;
  if v_run.status = 'completed' then
    -- Never reactivate a result version after a later edit or user action.
    return jsonb_build_object('disposition', 'existing', 'run', to_jsonb(v_run));
  end if;
  if v_run.status <> 'running' then
    return jsonb_build_object('disposition', 'terminal', 'run', to_jsonb(v_run));
  end if;

  if v_native then
    if v_source_exists and v_source_document_id <> p_document_id then
      raise exception 'review_source_document_mismatch' using errcode = '22023';
    end if;
    if v_run.document_id is not null and v_run.document_id <> p_document_id then
      raise exception 'review_document_mismatch' using errcode = '22023';
    end if;
    if v_run.document_id is null or not v_document_exists or not v_source_exists
       or v_source_deleted is not null or v_current is distinct from p_expected_version_id
       or v_source_path is distinct from p_expected_storage_path then
      -- Preserve current text-only source-conflict behavior without changing
      -- any document. This is a semantic result, not a DB failure fallback.
      v_native := false;
      v_disposition := 'source_changed';
    end if;
  end if;

  if v_native then
    v_version_id := (p_version->>'id')::uuid;
    if p_version ? 'version_number' then
      raise exception 'review_version_number_is_allocated' using errcode = '22023';
    end if;
    if v_version_id is null or nullif(p_version->>'storage_path', '') is null
       or nullif(p_version->>'filename', '') is null
       or p_version->>'file_type' is distinct from 'docx'
       or p_version->>'source' is distinct from 'assistant_edit' then
      raise exception 'invalid_review_version' using errcode = '22023';
    end if;
    -- A previous successful publication would have made the run completed.
    -- Never quietly adopt unrelated/partial versions via the lifecycle RPC's
    -- idempotency convenience when the run is still running.
    if exists(select 1 from public.document_versions where id = v_version_id) then
      raise exception 'review_version_identity_conflict' using errcode = '23505';
    end if;
    if exists(
      select 1 from jsonb_array_elements(p_edits) as e(value)
      where jsonb_typeof(e.value->'finding_index') is distinct from 'number'
         or e.value->>'id' is null or e.value->>'change_id' is null
    ) or (
      select count(*) <> count(distinct e.value->>'finding_index')
        from jsonb_array_elements(p_edits) as e(value)
    ) then
      raise exception 'invalid_review_edit_links' using errcode = '22023';
    end if;

    v_version := public.create_document_version(p_document_id, p_version, false);
    for v_item in select value from jsonb_array_elements(p_edits) loop
      v_index := (v_item->>'finding_index')::integer;
      if v_index < 0 or v_index >= jsonb_array_length(v_findings) then
        raise exception 'invalid_review_finding_index' using errcode = '22023';
      end if;
      insert into public.document_edits(
        id, document_id, version_id, change_id, del_w_id, ins_w_id,
        deleted_text, inserted_text, context_before, context_after, status
      ) values (
        (v_item->>'id')::uuid, p_document_id, v_version_id,
        v_item->>'change_id', v_item->>'del_w_id', v_item->>'ins_w_id',
        coalesce(v_item->>'deleted_text', ''), coalesce(v_item->>'inserted_text', ''),
        coalesce(v_item->>'context_before', ''), coalesce(v_item->>'context_after', ''), 'pending'
      );
      v_annotation := jsonb_strip_nulls(jsonb_build_object(
        'kind', 'edit', 'edit_id', v_item->>'id', 'document_id', p_document_id,
        'version_id', v_version_id, 'version_number', (v_version->>'version_number')::integer,
        'change_id', v_item->>'change_id', 'del_w_id', v_item->>'del_w_id',
        'ins_w_id', v_item->>'ins_w_id', 'deleted_text', coalesce(v_item->>'deleted_text', ''),
        'inserted_text', coalesce(v_item->>'inserted_text', ''),
        'context_before', coalesce(v_item->>'context_before', ''),
        'context_after', coalesce(v_item->>'context_after', ''),
        'reason', v_item->>'reason', 'status', 'pending'
      ));
      v_findings := jsonb_set(v_findings, array[v_index::text, 'edit'], v_annotation, true);
    end loop;
    if not public.activate_document_version(p_document_id, v_version_id) then
      raise exception 'review_activation_failed' using errcode = 'P0002';
    end if;
  end if;

  update public.playbook_runs set
    status = 'completed', summary = p_summary, findings_json = v_findings,
    edited_version_id = v_version_id, error = null,
    completed_at = v_completed_at, updated_at = v_completed_at
    where id = p_run_id and user_id = p_user_id and status = 'running'
    returning * into v_run;
  if not found then
    raise exception 'review_publication_guard_lost' using errcode = 'P0002';
  end if;
  return jsonb_build_object('disposition', v_disposition, 'run', to_jsonb(v_run), 'version', v_version);
end;
$$;

revoke all on function public.publish_playbook_review(uuid, uuid, text, jsonb, uuid, uuid, text, jsonb, jsonb) from public, anon;
grant execute on function public.publish_playbook_review(uuid, uuid, text, jsonb, uuid, uuid, text, jsonb, jsonb)
  to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Storage cleanup trigger
-- ---------------------------------------------------------------------------
--
-- queue_playbook_storage_cleanup (unchanged) now also fires for a user's
-- delete. It is security definer with an empty search_path, and it queues
-- only the key stored on the deleted row: playbooks.source_storage_key and
-- playbook_sources.storage_key, which no user can write (no column grant; only
-- the worker and add_playbook_source write them). Trigger functions are not
-- callable through /rpc.
revoke all on function public.queue_playbook_storage_cleanup() from public, anon, authenticated;

notify pgrst, 'reload schema';
