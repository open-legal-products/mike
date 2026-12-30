-- Migration date: 2026-12-29

-- Documents, the library and uploads, as the signed-in user.
--
-- These rows point at stored files: document_versions.storage_path and
-- pdf_storage_path, upload_session_files.staging_storage_path and
-- sealed_storage_path are storage keys. A user who could write one could
-- point a row they own at another user's file and download it through the
-- backend, so no user writes a storage key column, directly or through a
-- parameter. Versions are created and replaced only by the functions below,
-- which accept a key only in the exact form the backend computes for the
-- caller and the document (authz.document_storage_key_ok); upload keys are
-- recomputed from the session and file ids.
--
--   documents               open: read by the document's access rule, written
--                           within the caller's container role
--   document_versions       read like the document; only `filename` is
--                           writable directly (rename), everything else goes
--                           through create/update/delete/activate functions
--   document_edits          read like the document; editors record and
--                           resolve tracked changes
--   document_version_texts  read like the document; written by the worker
--   library_folders         open: the caller's own folders
--   upload_sessions,        read: the caller's own; writes are the status
--   upload_session_files    transitions the request path makes, checked by
--                           a trigger; keys, sizes and ids are not writable
--   upload_processing_jobs  closed (a queue)
--
-- Depends on 20261229_11_authz_request_identity.sql. Safe to re-run.

-- ---------------------------------------------------------------------------
-- Verdict helpers
-- ---------------------------------------------------------------------------

-- The caller's role on a document described by its column values: the same
-- rule as authz.document_role (and ensureDocAccess), but for a row that may
-- not be stored yet, so it can sit in an insert/update WITH CHECK.
create or replace function authz.document_role_of(
  p_document_id uuid,
  p_user_id uuid,
  p_project_id uuid,
  p_skill_id uuid,
  p_org_id uuid
)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when not public.org_is_active(p_org_id) then null
    when p_project_id is not null then authz.project_role(p_project_id)
    when p_skill_id is not null then (
      select case
        when w.visibility = 'organization'
          and w.user_id is distinct from authz.uid()
          and not authz.is_org_admin(w.org_id)
          and authz.skill_role(w.id) is not null
        then 'viewer'
        else authz.skill_role(w.id)
      end
      from public.skills w
      where w.id = p_skill_id
    )
    when p_user_id = authz.uid() and (
      not public.org_is_team(p_org_id)
      or authz.org_role(p_org_id) is not null
    ) then 'owner'
    when p_document_id is not null
      and public.org_private_document_access(p_org_id, p_document_id, authz.uid()::text)
    then 'viewer'
    else null
  end;
$$;

-- Documents outside any project or skill that the caller may read through
-- an opened private-content grant (organization owners, and admins allowed
-- to see private content). Same answer as public.org_private_document_access
-- for every such document, computed once per statement for the select policy.
create or replace function authz.private_document_ids()
returns setof uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  return query
    select distinct d.id
    from public.org_private_content_access a
    cross join lateral (
      select a.item_id as document_id where a.kind = 'document'
      union all
      select x.document_id
      from public.org_item_document_ids(a.kind, a.item_id) x
      where a.kind <> 'document'
    ) ids
    join public.documents d
      on d.id = ids.document_id
     and d.org_id = a.org_id
     and d.archived_at is null
     and d.project_id is null
     and d.skill_id is null
    where a.user_id = authz.uid()
      and public.can_access_org_private_content(a.org_id, a.user_id)
      and exists (
        select 1 from public.org_private_content_item(a.org_id, a.kind, a.item_id)
      );
end;
$$;

-- canManageDocument (modules/documents/documents.access.ts): content.edit
-- where the document lives, and either a skill document, its creator, or the
-- container's owner once the creator's account is gone. Replacing or
-- deleting versions and deleting one document use this.
create or replace function authz.document_can_manage(p_document_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((
    select authz.role_at_least(r.role, 'editor')
      and (
        d.skill_id is not null
        or d.user_id = authz.uid()
        or (d.user_id is null and r.role = 'owner')
      )
    from public.documents d
    cross join lateral (
      select authz.document_role_of(d.id, d.user_id, d.project_id, d.skill_id, d.org_id) as role
    ) r
    where d.id = p_document_id
  ), false);
$$;

-- Deleting a document row: canManageDocument, or a project owner removing a
-- folder's contents (projects.folders: container.delete covers colleagues'
-- documents in the project).
create or replace function authz.document_can_delete(p_document_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select authz.document_can_manage(p_document_id)
    or coalesce((
      select d.project_id is not null
        and authz.project_role(d.project_id) = 'owner'
      from public.documents d
      where d.id = p_document_id
    ), false);
$$;

-- content.edit on a stored document.
create or replace function authz.document_editable(p_document_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select authz.role_at_least(authz.document_role(p_document_id), 'editor');
$$;

-- Whether a documents row, as it would be written, is one the caller may
-- hold: content.edit in its container, a project folder of the same project,
-- the caller's own library folder of the same kind and workspace, a skill in
-- the document's organization, and a workspace the caller belongs to.
create or replace function authz.document_row_writable(
  p_document_id uuid,
  p_user_id uuid,
  p_project_id uuid,
  p_skill_id uuid,
  p_org_id uuid,
  p_folder_id uuid,
  p_library_folder_id uuid,
  p_library_kind text
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select authz.role_at_least(
      authz.document_role_of(p_document_id, p_user_id, p_project_id, p_skill_id, p_org_id),
      'editor'
    )
    and (p_project_id is null or p_skill_id is null)
    and (
      p_folder_id is null
      or (
        p_project_id is not null
        and exists (
          select 1 from public.project_subfolders f
          where f.id = p_folder_id and f.project_id = p_project_id
        )
      )
    )
    and (
      p_library_folder_id is null
      or (
        p_project_id is null and p_skill_id is null
        and exists (
          select 1 from public.library_folders lf
          where lf.id = p_library_folder_id
            and lf.user_id = authz.uid()
            and lf.user_id = p_user_id
            and lf.library_kind = p_library_kind
            and lf.org_id is not distinct from p_org_id
        )
      )
    )
    and (
      p_skill_id is null
      or exists (
        select 1 from public.skills w
        where w.id = p_skill_id
          -- skills.addons files a skill's assets without an org_id.
          and (p_org_id is null or w.org_id is not distinct from p_org_id)
      )
    )
    and (
      p_project_id is not null or p_skill_id is not null
      or p_org_id is null or authz.org_role(p_org_id) is not null
    );
$$;

-- One of the caller's library folders, of this kind, in this workspace.
create or replace function authz.library_folder_usable(
  p_folder_id uuid,
  p_library_kind text,
  p_org_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.library_folders f
    where f.id = p_folder_id
      and f.user_id = authz.uid()
      and f.library_kind = p_library_kind
      and f.org_id is not distinct from p_org_id
  );
$$;

create or replace function authz.version_in_document(p_version_id uuid, p_document_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.document_versions v
    where v.id = p_version_id and v.document_id = p_document_id
  );
$$;

-- Whether a document version may reference this storage key, for the
-- caller. The backend writes a version's bytes under keys that name the
-- acting user and the document (lib/storage.ts storageKey, versionStorageKey,
-- generatedDocKey; lib/convert.ts convertedPdfKey; the edit writers'
-- documents/<user>/<document>/edits/<id>.docx), so a key the caller may name
-- is one in their own namespace for a document they can edit. Any other key
-- (another user's, another document's, a bare path) is refused: a row that
-- named it would let the caller download a file they were never given.
-- The trusted path (worker, migrations) writes keys for other users.
create or replace function authz.document_storage_key_ok(p_key text, p_document_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select authz.is_trusted_caller() or coalesce((
    select p_key ~ (
      '^(documents/' || x.u || '/' || x.d
        || '/(source|versions/(' || x.slug || ')|edits/[0-9a-f]{32})\.[a-z0-9]{1,16}'
        || '|generated/' || x.u || '/(' || x.d || '|' || x.dn || ')/generated\.[a-z0-9]{1,16}'
        || '|converted-pdfs/' || x.u || '/' || x.d || '(/(' || x.slug || '))?\.pdf)$'
    )
    from (
      select authz.uid()::text as u,
        p_document_id::text as d,
        replace(p_document_id::text, '-', '') as dn,
        '[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'::text as slug
    ) x
    where p_key is not null and authz.uid() is not null and p_document_id is not null
  ), false);
$$;

revoke all on function
  authz.document_role_of(uuid, uuid, uuid, uuid, uuid),
  authz.private_document_ids(),
  authz.document_can_manage(uuid),
  authz.document_can_delete(uuid),
  authz.document_editable(uuid),
  authz.document_row_writable(uuid, uuid, uuid, uuid, uuid, uuid, uuid, text),
  authz.library_folder_usable(uuid, text, uuid),
  authz.version_in_document(uuid, uuid),
  authz.document_storage_key_ok(text, uuid)
from public, anon;

grant execute on function
  authz.document_role_of(uuid, uuid, uuid, uuid, uuid),
  authz.private_document_ids(),
  authz.document_can_manage(uuid),
  authz.document_can_delete(uuid),
  authz.document_editable(uuid),
  authz.document_row_writable(uuid, uuid, uuid, uuid, uuid, uuid, uuid, text),
  authz.library_folder_usable(uuid, text, uuid),
  authz.version_in_document(uuid, uuid)
to authenticated, service_role;

-- Only definer functions (owned by the migration role) use the key check.
grant execute on function authz.document_storage_key_ok(text, uuid) to service_role;

-- ---------------------------------------------------------------------------
-- documents: triggers that now fire as the user
-- ---------------------------------------------------------------------------
--
-- The shared trigger functions these replaced are invoker functions that read
-- projects and organizations FOR KEY SHARE and delete from private-content
-- and departure tables a user cannot write. These copies are definer, act only
-- on the row being written (OLD.id, NEW.project_id, NEW.org_id), and leave
-- the shared functions untouched for the other tables that use them.

create or replace function public.documents_sync_project_org_id()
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

create or replace function public.documents_require_active_organization()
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

create or replace function public.documents_clear_org_private_item_access()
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
    where kind = 'document' and item_id = old.id;
  end if;
  return coalesce(new, old);
end;
$$;

create or replace function public.documents_org_archive_deleted_item()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.org_departure_archives where kind = 'document' and item_id = old.id;
  return old;
end;
$$;

-- A user moves a document between containers in one way only: their own
-- standalone document into a project of the same workspace
-- (projects.documents assign). Everything else that changes a container or
-- workspace is the worker's. Column grants already keep user_id, skill_id,
-- current_version_id and archived_at out of a user's reach.
--
-- Invoker, and it acts only when the statement itself runs as a user
-- (current_user = authenticated): an update made inside a definer function
-- runs as that function's owner and is that function's to check. It is
-- named to fire after documents_sync_project_org (BEFORE triggers fire in
-- name order), so NEW.org_id is already the destination project's.
create or replace function public.documents_validate_user_move()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if current_user not in ('authenticated', 'anon') then return new; end if;
  if new.project_id is distinct from old.project_id
     or new.skill_id is distinct from old.skill_id then
    if (
      old.project_id is null and old.skill_id is null
      and new.skill_id is null and new.project_id is not null
      and old.user_id = authz.uid()
      and old.library_kind = 'file'
    ) is not true then
      raise exception 'document_container_locked' using errcode = '42501';
    end if;
  end if;
  if new.org_id is distinct from old.org_id then
    raise exception 'document_workspace_locked' using errcode = '42501';
  end if;
  return new;
end;
$$;

drop trigger if exists documents_guard_user_update on public.documents;
drop function if exists public.documents_guard_user_update();

revoke all on function
  public.documents_sync_project_org_id(),
  public.documents_require_active_organization(),
  public.documents_clear_org_private_item_access(),
  public.documents_org_archive_deleted_item(),
  public.documents_validate_user_move()
from public, anon, authenticated;

drop trigger if exists documents_sync_project_org on public.documents;

create trigger documents_sync_project_org
  before insert or update of project_id, org_id on public.documents
  for each row execute function public.documents_sync_project_org_id();

drop trigger if exists require_active_organization on public.documents;

create trigger require_active_organization
  before insert or update of org_id on public.documents
  for each row execute function public.documents_require_active_organization();

drop trigger if exists clear_org_private_item_access on public.documents;

create trigger clear_org_private_item_access
  after delete or update on public.documents
  for each row execute function public.documents_clear_org_private_item_access();

drop trigger if exists org_archive_cleanup on public.documents;

create trigger org_archive_cleanup
  after delete on public.documents
  for each row execute function public.documents_org_archive_deleted_item();

drop trigger if exists documents_validate_user_move on public.documents;

create trigger documents_validate_user_move
  before update on public.documents
  for each row execute function public.documents_validate_user_move();

-- ---------------------------------------------------------------------------
-- documents: grants and policies
-- ---------------------------------------------------------------------------

alter table public.documents enable row level security;

revoke all on public.documents from anon, authenticated;
grant select, delete on public.documents to authenticated;
grant insert (
  id, project_id, org_id, user_id, status, folder_id, library_kind,
  library_folder_id, skill_id
) on public.documents to authenticated;
grant update (
  project_id, org_id, status, folder_id, library_folder_id, updated_at
) on public.documents to authenticated;

-- The same verdict as authz.document_role, as a union of indexable sets so a
-- listing does not call a per-row function over the table: a project's
-- documents follow the project, a skill's follow the skill, a standalone
-- document is its uploader's (in Personal or a workspace they still belong
-- to), plus standalone documents opened through private-content access.
drop policy if exists documents_select_member on public.documents;

create policy documents_select_member on public.documents
  for select to authenticated
  using (
    (project_id is not null and project_id in (select authz.project_ids()))
    or (
      project_id is null and skill_id is not null
      and skill_id in (select authz.skill_ids())
    )
    or (
      project_id is null and skill_id is null
      and user_id = (select authz.uid())
      and (org_id is null or org_id in (select authz.org_ids()))
    )
    or (
      project_id is null and skill_id is null
      and id in (select authz.private_document_ids())
    )
  );

drop policy if exists documents_insert_editor on public.documents;

create policy documents_insert_editor on public.documents
  for insert to authenticated
  with check (
    user_id = (select authz.uid())
    and authz.document_row_writable(
      id, user_id, project_id, skill_id, org_id, folder_id,
      library_folder_id, library_kind
    )
  );

drop policy if exists documents_update_editor on public.documents;

create policy documents_update_editor on public.documents
  for update to authenticated
  using (authz.document_editable(id))
  with check (
    authz.document_row_writable(
      id, user_id, project_id, skill_id, org_id, folder_id,
      library_folder_id, library_kind
    )
  );

drop policy if exists documents_delete_manager on public.documents;

create policy documents_delete_manager on public.documents
  for delete to authenticated
  using (authz.document_can_delete(id));

-- ---------------------------------------------------------------------------
-- document_versions
-- ---------------------------------------------------------------------------

alter table public.document_versions enable row level security;

revoke all on public.document_versions from anon, authenticated;
grant select on public.document_versions to authenticated;
grant update (filename) on public.document_versions to authenticated;

drop policy if exists document_versions_select_member on public.document_versions;

create policy document_versions_select_member on public.document_versions
  for select to authenticated
  using (exists (select 1 from public.documents d where d.id = document_id));

-- Renaming a version is content.edit (documents.versions renameVersion,
-- documents.rename). Every other column is written by the functions below.
drop policy if exists document_versions_update_editor on public.document_versions;

create policy document_versions_update_editor on public.document_versions
  for update to authenticated
  using (authz.document_editable(document_id))
  with check (authz.document_editable(document_id));

-- ---------------------------------------------------------------------------
-- document_edits
-- ---------------------------------------------------------------------------

alter table public.document_edits enable row level security;

revoke all on public.document_edits from anon, authenticated;
grant select on public.document_edits to authenticated;
grant insert (
  id, document_id, version_id, change_id, del_w_id, ins_w_id, deleted_text,
  inserted_text, context_before, context_after, status
) on public.document_edits to authenticated;
grant update (status, resolved_at) on public.document_edits to authenticated;

drop policy if exists document_edits_select_member on public.document_edits;

create policy document_edits_select_member on public.document_edits
  for select to authenticated
  using (exists (select 1 from public.documents d where d.id = document_id));

drop policy if exists document_edits_insert_editor on public.document_edits;

create policy document_edits_insert_editor on public.document_edits
  for insert to authenticated
  with check (
    status = 'pending'
    and authz.document_editable(document_id)
    and authz.version_in_document(version_id, document_id)
  );

drop policy if exists document_edits_update_editor on public.document_edits;

create policy document_edits_update_editor on public.document_edits
  for update to authenticated
  using (authz.document_editable(document_id))
  with check (authz.document_editable(document_id));

-- ---------------------------------------------------------------------------
-- document_version_texts
-- ---------------------------------------------------------------------------

alter table public.document_version_texts enable row level security;

revoke all on public.document_version_texts from anon, authenticated;
grant select on public.document_version_texts to authenticated;

drop policy if exists document_version_texts_select_member on public.document_version_texts;

create policy document_version_texts_select_member on public.document_version_texts
  for select to authenticated
  using (exists (select 1 from public.document_versions v where v.id = version_id));

-- ---------------------------------------------------------------------------
-- library_folders
-- ---------------------------------------------------------------------------

alter table public.library_folders enable row level security;

revoke all on public.library_folders from anon, authenticated;
grant select, delete on public.library_folders to authenticated;
grant insert (user_id, library_kind, name, parent_folder_id, org_id)
  on public.library_folders to authenticated;
grant update (name, parent_folder_id, updated_at)
  on public.library_folders to authenticated;

-- A library folder is its owner's alone, in Personal or in a workspace they
-- still belong to.
drop policy if exists library_folders_select_owner on public.library_folders;

create policy library_folders_select_owner on public.library_folders
  for select to authenticated
  using (
    user_id = (select authz.uid())
    and (org_id is null or org_id in (select authz.org_ids()))
  );

drop policy if exists library_folders_insert_owner on public.library_folders;

create policy library_folders_insert_owner on public.library_folders
  for insert to authenticated
  with check (
    user_id = (select authz.uid())
    and (org_id is null or org_id in (select authz.org_ids()))
    and (
      parent_folder_id is null
      or authz.library_folder_usable(parent_folder_id, library_kind, org_id)
    )
  );

drop policy if exists library_folders_update_owner on public.library_folders;

create policy library_folders_update_owner on public.library_folders
  for update to authenticated
  using (
    user_id = (select authz.uid())
    and (org_id is null or org_id in (select authz.org_ids()))
  )
  with check (
    user_id = (select authz.uid())
    and (org_id is null or org_id in (select authz.org_ids()))
    and (
      parent_folder_id is null
      or (
        parent_folder_id <> id
        and authz.library_folder_usable(parent_folder_id, library_kind, org_id)
      )
    )
  );

drop policy if exists library_folders_delete_owner on public.library_folders;

create policy library_folders_delete_owner on public.library_folders
  for delete to authenticated
  using (
    user_id = (select authz.uid())
    and (org_id is null or org_id in (select authz.org_ids()))
  );

-- ---------------------------------------------------------------------------
-- Upload sessions
-- ---------------------------------------------------------------------------
--
-- The request path seals and cancels a session by updating its own rows
-- (modules/uploads/uploads.sessions.ts). A user may make exactly those
-- transitions on their own session and nothing else: the trigger below
-- allows them, stamps updated_at itself (it fences verification leases and
-- retention), and refuses any other change. Keys, sizes, ids, results and
-- worker state are not granted at all.
--
-- 'uploaded' is the client's report that its bytes are in place; nothing in
-- the database can prove it. The worker does not trust it: it streams the
-- sealed object, whose key is server-derived and which only the backend
-- writes, checks its size against the size fixed at session creation, and
-- re-authorizes the destination before writing any document row
-- (uploads.processing.ts requireSealedFile, recheckDestination).
--
-- The guards are invoker and act only on statements that run as a user:
-- the definer functions below (housekeeping in create_upload_session,
-- refresh_upload_session_status) run as their owner and keep their own rules.
-- As the user they read only the user's own rows, which is all they need.

create or replace function public.upload_sessions_guard_user_update()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_lease constant interval := interval '5 minutes';
begin
  if current_user not in ('authenticated', 'anon') then return new; end if;
  if old.user_id is distinct from authz.uid() then
    raise exception 'upload_session_not_owned' using errcode = '42501';
  end if;
  if (new.id, new.user_id, new.purpose, new.destination, new.expected_file_count,
      new.expected_total_bytes, new.expires_at, new.completed_at, new.error_code,
      new.created_at, new.user_email)
     is distinct from
     (old.id, old.user_id, old.purpose, old.destination, old.expected_file_count,
      old.expected_total_bytes, old.expires_at, old.completed_at, old.error_code,
      old.created_at, old.user_email) then
    raise exception 'upload_session_column_locked' using errcode = '42501';
  end if;
  new.updated_at := now();

  if new.status = old.status then
    -- Recording that a cancelled session's staged objects were removed.
    if new.status <> 'cancelled' or new.cancelled_at is distinct from old.cancelled_at
       or old.cleaned_at is not null or new.cleaned_at is null then
      raise exception 'upload_session_transition_refused' using errcode = '42501';
    end if;
    new.cleaned_at := now();
    return new;
  end if;
  if new.cleaned_at is distinct from old.cleaned_at then
    raise exception 'upload_session_transition_refused' using errcode = '42501';
  end if;

  if old.status = 'pending_upload' and new.status = 'expired' then
    if old.expires_at > now() or new.cancelled_at is distinct from old.cancelled_at then
      raise exception 'upload_session_transition_refused' using errcode = '42501';
    end if;
    return new;
  end if;

  if new.status = 'cancelled' and (
    old.status = 'pending_upload'
    or (old.status = 'verifying' and old.updated_at <= now() - v_lease)
  ) then
    if exists (
      select 1 from public.upload_session_files f
      where f.session_id = old.id
        and f.status in ('uploaded', 'processing', 'completed')
    ) then
      raise exception 'upload_session_files_in_progress' using errcode = '42501';
    end if;
    new.cancelled_at := now();
    return new;
  end if;

  raise exception 'upload_session_transition_refused' using errcode = '42501';
end;
$$;

create or replace function public.upload_session_files_guard_user_update()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_session public.upload_sessions%rowtype;
begin
  if current_user not in ('authenticated', 'anon') then return new; end if;
  select * into v_session from public.upload_sessions where id = old.session_id;
  if v_session.user_id is distinct from authz.uid() then
    raise exception 'upload_session_not_owned' using errcode = '42501';
  end if;
  if v_session.status not in ('pending_upload', 'verifying', 'uploaded', 'processing') then
    raise exception 'upload_session_not_active' using errcode = '42501';
  end if;
  if (new.id, new.session_id, new.resource_id, new.client_id, new.filename,
      new.target_folder_id, new.file_type, new.content_type,
      new.expected_size_bytes, new.staging_storage_path,
      new.sealed_storage_path, new.result, new.document_created_at,
      new.created_at)
     is distinct from
     (old.id, old.session_id, old.resource_id, old.client_id, old.filename,
      old.target_folder_id, old.file_type, old.content_type,
      old.expected_size_bytes, old.staging_storage_path,
      old.sealed_storage_path, old.result, old.document_created_at,
      old.created_at) then
    raise exception 'upload_file_column_locked' using errcode = '42501';
  end if;
  if new.etag is not null and length(new.etag) > 512 then
    raise exception 'upload_file_transition_refused' using errcode = '42501';
  end if;
  new.updated_at := now();

  -- Claim a pending file for verification.
  if old.status = 'pending_upload' and new.status = 'verifying'
     and new.error_code is not distinct from old.error_code
     and new.observed_size_bytes is not distinct from old.observed_size_bytes
     and new.etag is not distinct from old.etag then
    return new;
  end if;
  -- Re-sign: clear a pending file's error.
  if old.status = 'pending_upload' and new.status = 'pending_upload'
     and new.error_code is null
     and new.observed_size_bytes is not distinct from old.observed_size_bytes
     and new.etag is not distinct from old.etag then
    return new;
  end if;
  -- Sealed: the observed size must be the size fixed at creation.
  if old.status = 'verifying' and new.status = 'uploaded'
     and new.error_code is null
     and new.observed_size_bytes = old.expected_size_bytes then
    return new;
  end if;
  -- The staged object is missing (or a stale lease is reclaimed).
  if old.status = 'verifying' and new.status = 'pending_upload'
     and (new.error_code is null or new.error_code is not distinct from old.error_code)
     and new.observed_size_bytes is not distinct from old.observed_size_bytes
     and new.etag is not distinct from old.etag then
    return new;
  end if;
  -- The staged object is wrong, or the client gave up.
  if old.status in ('pending_upload', 'verifying') and new.status = 'error'
     and new.error_code in ('size_mismatch', 'content_type_mismatch', 'direct_upload_failed') then
    return new;
  end if;
  raise exception 'upload_file_transition_refused' using errcode = '42501';
end;
$$;

revoke all on function
  public.upload_sessions_guard_user_update(),
  public.upload_session_files_guard_user_update()
from public, anon, authenticated;

drop trigger if exists upload_sessions_guard_user_update on public.upload_sessions;

create trigger upload_sessions_guard_user_update
  before update on public.upload_sessions
  for each row execute function public.upload_sessions_guard_user_update();

drop trigger if exists upload_session_files_guard_user_update on public.upload_session_files;

create trigger upload_session_files_guard_user_update
  before update on public.upload_session_files
  for each row execute function public.upload_session_files_guard_user_update();

alter table public.upload_sessions enable row level security;
alter table public.upload_session_files enable row level security;
alter table public.upload_processing_jobs enable row level security;

revoke all on public.upload_sessions from anon, authenticated;
revoke all on public.upload_session_files from anon, authenticated;
revoke all on public.upload_processing_jobs from anon, authenticated;

grant select on public.upload_sessions to authenticated;
grant update (status, cancelled_at, cleaned_at, updated_at)
  on public.upload_sessions to authenticated;
grant select on public.upload_session_files to authenticated;
grant update (status, error_code, observed_size_bytes, etag, updated_at)
  on public.upload_session_files to authenticated;

drop policy if exists upload_sessions_select_owner on public.upload_sessions;

create policy upload_sessions_select_owner on public.upload_sessions
  for select to authenticated
  using (user_id = (select authz.uid()));

drop policy if exists upload_sessions_update_owner on public.upload_sessions;

create policy upload_sessions_update_owner on public.upload_sessions
  for update to authenticated
  using (user_id = (select authz.uid()))
  with check (user_id = (select authz.uid()));

drop policy if exists upload_session_files_select_owner on public.upload_session_files;

create policy upload_session_files_select_owner on public.upload_session_files
  for select to authenticated
  using (
    session_id in (
      select s.id from public.upload_sessions s where s.user_id = (select authz.uid())
    )
  );

drop policy if exists upload_session_files_update_owner on public.upload_session_files;

create policy upload_session_files_update_owner on public.upload_session_files
  for update to authenticated
  using (
    session_id in (
      select s.id from public.upload_sessions s where s.user_id = (select authz.uid())
    )
  )
  with check (
    session_id in (
      select s.id from public.upload_sessions s where s.user_id = (select authz.uid())
    )
  );

-- Record the uploader's CONFIRMED address only. The worker re-authorizes the
-- destination with it (grants and shares match on email), so an address the
-- account has not confirmed must not be captured.
create or replace function public.capture_upload_session_user_email()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  select lower(u.email)
    into new.user_email
  from auth.users u
  where u.id = new.user_id
    and u.email is not null
    and u.email_confirmed_at is not null;
  return new;
end;
$$;

revoke all on function public.capture_upload_session_user_email() from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Upload session functions
-- ---------------------------------------------------------------------------

-- The SQL twin of validateDestinationAccess (modules/uploads/uploads.access.ts)
-- for the caller. create_upload_session runs it for user requests, which can
-- reach the function without the route's own check.
create or replace function public.upload_destination_allowed(
  p_purpose text,
  p_destination jsonb,
  p_files jsonb
)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uuid constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  v_scope text := p_destination ->> 'scope';
  v_org uuid;
  v_project uuid;
  v_skill uuid;
  v_document uuid;
  v_version uuid;
  v_folder_ids uuid[];
  v_kind text;
  v_skill_row public.skills%rowtype;
  v_doc public.documents%rowtype;
begin
  if jsonb_typeof(p_destination) <> 'object' or jsonb_typeof(p_files) <> 'array' then
    return false;
  end if;
  -- Every uuid the destination or the files name must be well formed.
  if exists (
    select 1 from jsonb_each_text(p_destination) e
    where e.key in ('org_id', 'project_id', 'folder_id', 'skill_id', 'document_id', 'version_id', 'reference_id')
      and e.value is not null and e.value !~ v_uuid
  ) or exists (
    select 1 from jsonb_array_elements(p_files) f
    where f.value ->> 'target_folder_id' is not null
      and (f.value ->> 'target_folder_id') !~ v_uuid
  ) then
    return false;
  end if;

  select coalesce(array_agg(distinct x.id), '{}') into v_folder_ids
  from (
    select (p_destination ->> 'folder_id')::uuid as id
    union all
    select (f.value ->> 'target_folder_id')::uuid from jsonb_array_elements(p_files) f
  ) x
  where x.id is not null;

  if p_purpose = 'document_create' and v_scope in ('standalone', 'library') then
    v_org := (p_destination ->> 'org_id')::uuid;
    if v_org is not null and (
      authz.org_role(v_org) is null
      or exists (select 1 from public.organizations o where o.id = v_org and o.kind = 'personal')
    ) then
      return false;
    end if;
    if v_scope = 'standalone' then
      return cardinality(v_folder_ids) = 0;
    end if;
    v_kind := p_destination ->> 'library_kind';
    if v_kind is null or v_kind not in ('file', 'template') then return false; end if;
    return not exists (
      select 1 from unnest(v_folder_ids) f(id)
      where not authz.library_folder_usable(f.id, v_kind, v_org)
    );
  end if;

  if p_purpose = 'document_create' and v_scope = 'project' then
    v_project := (p_destination ->> 'project_id')::uuid;
    if v_project is null or not authz.role_at_least(authz.project_role(v_project), 'editor') then
      return false;
    end if;
    return not exists (
      select 1 from unnest(v_folder_ids) f(id)
      where not exists (
        select 1 from public.project_subfolders sf
        where sf.id = f.id and sf.project_id = v_project
      )
    );
  end if;

  if p_purpose in ('document_version_create', 'document_version_replace') then
    v_document := (p_destination ->> 'document_id')::uuid;
    if v_document is null or cardinality(v_folder_ids) > 0 then return false; end if;
    if p_purpose = 'document_version_create' then
      return authz.document_editable(v_document);
    end if;
    if not authz.document_can_manage(v_document) then return false; end if;
    v_version := (p_destination ->> 'version_id')::uuid;
    return v_version is not null and exists (
      select 1 from public.document_versions v
      where v.id = v_version and v.document_id = v_document and v.deleted_at is null
        and (v.file_type is null or v.file_type = (p_files -> 0 ->> 'file_type'))
    );
  end if;

  -- Skill assets (current) and the previous release's skill references.
  if (p_purpose = 'document_create' and v_scope = 'skill')
     or p_purpose in ('skill_reference_create', 'skill_reference_replace') then
    v_skill := (p_destination ->> 'skill_id')::uuid;
    if v_skill is null or cardinality(v_folder_ids) > 0 then return false; end if;
    select * into v_skill_row from public.skills w where w.id = v_skill;
    if v_skill_row.id is null or v_skill_row.type = 'tabular' then return false; end if;
    if p_purpose = 'document_create' and v_skill_row.type <> 'assistant' then return false; end if;
    if not authz.role_at_least(
      authz.document_role_of(null, null, null, v_skill, v_skill_row.org_id), 'editor'
    ) then
      return false;
    end if;
    if p_purpose = 'skill_reference_replace' then
      return exists (
        select 1 from public.documents d
        where d.id = (p_destination ->> 'reference_id')::uuid and d.skill_id = v_skill
      );
    end if;
    return true;
  end if;

  return false;
end;
$$;

revoke all on function public.upload_destination_allowed(text, jsonb, jsonb) from public, anon, authenticated;

create or replace function public.create_upload_session(
  target_session_id uuid,
  target_user_id uuid,
  target_purpose text,
  target_destination jsonb,
  target_expires_at timestamp with time zone,
  target_files jsonb,
  target_hourly_session_limit integer default 50
)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  manifest_file_count integer;
  manifest_total_bytes bigint;
  recent_session_count integer;
begin
  perform authz.assert_actor(target_user_id);
  if jsonb_typeof(target_files) <> 'array' then
    raise exception using errcode = '22023', message = 'invalid_upload_manifest';
  end if;

  -- A user request reaches this function without the route's checks, so it
  -- repeats them: the destination is one the caller may write to, every key
  -- is the one the backend derives from the user, session and file ids
  -- (uploads.manifest.ts), every id is new (the worker creates a document
  -- with resource_id as its id), and the hourly ceiling cannot be raised by
  -- the caller.
  if not authz.is_trusted_caller() then
    target_hourly_session_limit := least(
      target_hourly_session_limit,
      coalesce(nullif(current_setting('mike.upload_session_hourly_limit', true), '')::integer, 50)
    );
    if exists (
      select 1
      from jsonb_to_recordset(target_files) as f(id uuid, resource_id uuid,
        staging_storage_path text, sealed_storage_path text)
      where f.id is null or f.resource_id is null
        or f.staging_storage_path is distinct from
          format('upload-sessions/%s/%s/%s/staging', target_user_id, target_session_id, f.id)
        or f.sealed_storage_path is distinct from
          format('upload-sessions/%s/%s/%s/sealed', target_user_id, target_session_id, f.id)
        or exists (select 1 from public.documents d where d.id in (f.id, f.resource_id))
        or exists (select 1 from public.document_versions v where v.id in (f.id, f.resource_id))
        or exists (
          select 1 from public.upload_session_files x
          where x.id in (f.id, f.resource_id) or x.resource_id in (f.id, f.resource_id)
        )
    ) then
      raise exception using errcode = '22023', message = 'invalid_upload_manifest';
    end if;
    if not public.upload_destination_allowed(target_purpose, target_destination, target_files) then
      raise exception using errcode = '42501', message = 'upload_destination_forbidden';
    end if;
  end if;

  -- The API issues a 30-minute expiry. Permit one minute of clock skew between
  -- the application host and Postgres while keeping the issued TTL unchanged.
  if target_expires_at <= now()
     or target_expires_at > now() + interval '31 minutes' then
    raise exception using errcode = '22023', message = 'invalid_upload_session_expiry';
  end if;
  if target_hourly_session_limit not between 1 and 1000000 then
    raise exception using errcode = '22023', message = 'invalid_upload_session_rate_limit';
  end if;

  select count(*), coalesce(sum(file_row.expected_size_bytes), 0)
    into manifest_file_count, manifest_total_bytes
  from jsonb_to_recordset(target_files) as file_row(
    id uuid,
    resource_id uuid,
    client_id text,
    filename text,
    target_folder_id uuid,
    file_type text,
    content_type text,
    expected_size_bytes bigint,
    staging_storage_path text,
    sealed_storage_path text
  );

  if manifest_file_count < 1 or manifest_file_count > 50 then
    raise exception using errcode = '22023', message = 'upload_file_count_limit_exceeded';
  end if;
  if manifest_total_bytes < 1 or manifest_total_bytes > 2147483648 then
    raise exception using errcode = '22023', message = 'upload_total_size_limit_exceeded';
  end if;
  if exists (
    select 1
    from jsonb_to_recordset(target_files) as file_row(
      id uuid,
      resource_id uuid,
      client_id text,
      filename text,
      target_folder_id uuid,
      file_type text,
      content_type text,
      expected_size_bytes bigint,
      staging_storage_path text,
      sealed_storage_path text
    )
    where file_row.id is null
       or file_row.resource_id is null
       or length(file_row.client_id) not between 1 and 128
       or length(file_row.filename) not between 1 and 255
       or file_row.file_type not in ('pdf', 'docx', 'doc', 'xlsx', 'xlsm', 'xls', 'pptx', 'ppt')
       or length(file_row.content_type) not between 1 and 255
       or file_row.expected_size_bytes not between 1 and 104857600
       or length(file_row.staging_storage_path) < 1
       or length(file_row.sealed_storage_path) < 1
  ) then
    raise exception using errcode = '22023', message = 'invalid_upload_manifest';
  end if;

  -- Namespace the advisory key: hashtextextended(user_id, 0) with no prefix is
  -- already taken by install_missing_default_skills, and an un-namespaced
  -- key silently serializes unrelated features against each other (see the
  -- advisory-lock registry comment at the top of schema.sql).
  perform pg_advisory_xact_lock(
    hashtextextended('upload-session:' || target_user_id::text, 0)
  );

  -- Housekeeping runs FIRST, under the user lock: expire stale pending
  -- sessions and error out stale verifying ones before the busy check below.
  update public.upload_sessions
  set status = 'expired', updated_at = now()
  where user_id = target_user_id
    and status = 'pending_upload'
    and expires_at <= now();

  update public.upload_sessions
  set status = 'error', updated_at = now()
  where user_id = target_user_id
    and status = 'verifying'
    and updated_at <= now() - interval '5 minutes';

  if target_purpose in (
    'document_version_create',
    'document_version_replace',
    'skill_reference_replace'
  ) and exists (
    select 1
    from public.upload_sessions
    where user_id = target_user_id
      and purpose = target_purpose
      and (
        (target_purpose = 'document_version_create'
          and destination ->> 'document_id' = target_destination ->> 'document_id')
        or (target_purpose = 'document_version_replace'
          and destination ->> 'document_id' = target_destination ->> 'document_id'
          and destination ->> 'version_id' = target_destination ->> 'version_id')
        or (target_purpose = 'skill_reference_replace'
          and destination ->> 'skill_id' = target_destination ->> 'skill_id'
          and destination ->> 'reference_id' = target_destination ->> 'reference_id')
      )
      and status in ('pending_upload', 'verifying', 'uploaded', 'processing')
  ) then
    raise exception using errcode = 'P0001', message = 'upload_target_busy';
  end if;

  select count(*)
    into recent_session_count
  from public.upload_sessions
  where user_id = target_user_id
    and created_at > now() - interval '1 hour';

  if recent_session_count >= target_hourly_session_limit then
    raise exception using errcode = 'P0001', message = 'upload_session_rate_limit_exceeded';
  end if;

  insert into public.upload_sessions (
    id,
    user_id,
    purpose,
    destination,
    expected_file_count,
    expected_total_bytes,
    expires_at
  ) values (
    target_session_id,
    target_user_id,
    target_purpose,
    target_destination,
    manifest_file_count,
    manifest_total_bytes,
    target_expires_at
  );

  insert into public.upload_session_files (
    id,
    session_id,
    resource_id,
    client_id,
    filename,
    target_folder_id,
    file_type,
    content_type,
    expected_size_bytes,
    staging_storage_path,
    sealed_storage_path
  )
  select
    file_row.id,
    target_session_id,
    file_row.resource_id,
    file_row.client_id,
    file_row.filename,
    file_row.target_folder_id,
    file_row.file_type,
    file_row.content_type,
    file_row.expected_size_bytes,
    file_row.staging_storage_path,
    file_row.sealed_storage_path
  from jsonb_to_recordset(target_files) as file_row(
    id uuid,
    resource_id uuid,
    client_id text,
    filename text,
    target_folder_id uuid,
    file_type text,
    content_type text,
    expected_size_bytes bigint,
    staging_storage_path text,
    sealed_storage_path text
  );
end;
$$;

create or replace function public.extend_upload_session_expiry(
  target_session_id uuid,
  target_extension_seconds integer default 1800,
  target_max_session_age_seconds integer default 14400
)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if target_extension_seconds not between 60 and 3600
     or target_max_session_age_seconds not between 600 and 86400 then
    raise exception using errcode = '22023', message = 'invalid_upload_session_extension';
  end if;
  -- A user extends only their own session, and only by the backend's
  -- defaults: the absolute cap is not theirs to raise.
  if not authz.is_trusted_caller() then
    target_extension_seconds := least(target_extension_seconds, 1800);
    target_max_session_age_seconds := least(target_max_session_age_seconds, 14400);
    if not exists (
      select 1 from public.upload_sessions s
      where s.id = target_session_id and s.user_id = authz.uid()
    ) then
      raise exception using errcode = '42501', message = 'upload_session_not_owned';
    end if;
  end if;

  update public.upload_sessions
  set expires_at = greatest(
        expires_at,
        least(
          now() + make_interval(secs => target_extension_seconds),
          created_at + make_interval(secs => target_max_session_age_seconds)
        )
      ),
      updated_at = now()
  where id = target_session_id
    and status in ('pending_upload', 'verifying', 'uploaded', 'processing');
end;
$$;

create or replace function public.refresh_upload_session_status(target_session_id uuid)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  session_row public.upload_sessions%rowtype;
  pending_file_count integer;
  active_file_count integer;
  completed_file_count integer;
  failed_file_count integer;
  next_status text;
  next_error_code text;
  terminal_at timestamptz;
begin
  select *
    into session_row
  from public.upload_sessions
  where id = target_session_id
  for update;

  -- A user refreshes only their own session; another user's reads as missing.
  if session_row.id is null
     or (not authz.is_trusted_caller() and session_row.user_id is distinct from authz.uid()) then
    raise exception using errcode = 'P0002', message = 'upload_session_not_found';
  end if;
  if session_row.status in ('cancelled', 'expired') then
    return session_row.status;
  end if;

  select
    count(*) filter (where status in ('pending_upload', 'verifying')),
    count(*) filter (where status in ('uploaded', 'processing')),
    count(*) filter (where status = 'completed'),
    count(*) filter (where status = 'error')
    into pending_file_count, active_file_count, completed_file_count, failed_file_count
  from public.upload_session_files
  where session_id = target_session_id;

  if pending_file_count > 0 then
    next_status := 'pending_upload';
    next_error_code := null;
    terminal_at := null;
  elsif active_file_count > 0 then
    next_status := 'processing';
    next_error_code := null;
    terminal_at := null;
  elsif completed_file_count > 0 then
    next_status := 'completed';
    next_error_code := case when failed_file_count > 0 then 'partial_failure' else null end;
    terminal_at := now();
  else
    next_status := 'error';
    next_error_code := 'all_uploads_failed';
    terminal_at := now();
  end if;

  -- cleaned_at means "this session's storage objects have been deleted"; see
  -- 20260828_02_upload_sessions.sql for why only a completed session stamps it, and
  -- why an already-terminal session's timestamps do not move.
  update public.upload_sessions
  set status = next_status,
      error_code = next_error_code,
      completed_at = case
        when terminal_at is null then null
        else coalesce(completed_at, terminal_at)
      end,
      cleaned_at = case
        when next_status = 'completed' then coalesce(cleaned_at, terminal_at)
        else cleaned_at
      end,
      updated_at = now()
  where id = target_session_id
    and (status is distinct from next_status
      or error_code is distinct from next_error_code);

  return next_status;
end;
$$;

create or replace function public.queue_upload_session_file_processing(
  target_session_id uuid,
  target_user_id uuid,
  target_file_id uuid
)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  session_row public.upload_sessions%rowtype;
  file_row public.upload_session_files%rowtype;
  processing_job_id uuid;
begin
  perform authz.assert_actor(target_user_id);
  -- Plain read: this function only needs to VALIDATE the session status, and
  -- taking FOR UPDATE here created a session->file->job lock order while
  -- claim_upload_processing_job acquires job->file->session. Locks below are
  -- acquired job-first to match the claim function's order.
  select *
    into session_row
  from public.upload_sessions
  where id = target_session_id
    and user_id = target_user_id;

  if session_row.id is null then
    raise exception using errcode = 'P0002', message = 'upload_session_not_found';
  end if;
  if session_row.status in ('cancelled', 'expired') then
    raise exception using errcode = 'P0001', message = 'upload_session_not_active';
  end if;

  if not exists (
    select 1
    from public.upload_session_files
    where id = target_file_id
      and session_id = target_session_id
  ) then
    raise exception using errcode = 'P0002', message = 'upload_session_file_not_found';
  end if;

  insert into public.upload_processing_jobs (session_id, file_id, user_id)
  values (target_session_id, target_file_id, target_user_id)
  on conflict (file_id) do update
    set file_id = excluded.file_id
  returning id into processing_job_id;

  select *
    into file_row
  from public.upload_session_files
  where id = target_file_id
    and session_id = target_session_id
  for update;

  if file_row.status not in ('uploaded', 'processing', 'completed') then
    raise exception using errcode = 'P0001', message = 'upload_session_file_not_ready';
  end if;

  return processing_job_id;
end;
$$;

revoke all on function
  public.create_upload_session(uuid, uuid, text, jsonb, timestamp with time zone, jsonb, integer),
  public.extend_upload_session_expiry(uuid, integer, integer),
  public.refresh_upload_session_status(uuid),
  public.queue_upload_session_file_processing(uuid, uuid, uuid)
from public, anon;
grant execute on function
  public.create_upload_session(uuid, uuid, text, jsonb, timestamp with time zone, jsonb, integer),
  public.extend_upload_session_expiry(uuid, integer, integer),
  public.refresh_upload_session_status(uuid),
  public.queue_upload_session_file_processing(uuid, uuid, uuid)
to authenticated, service_role;

-- The worker's claim stays the worker's.
revoke all on function public.claim_upload_processing_job(text, integer, integer)
  from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Version lifecycle functions
-- ---------------------------------------------------------------------------

-- A version row as a user may write it: a key of their own for this document
-- (or none for the rendition), never someone else's.
create or replace function public.document_version_keys_allowed(
  p_document_id uuid,
  p_storage_path text,
  p_pdf_storage_path text
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select authz.is_trusted_caller() or (
    authz.document_storage_key_ok(p_storage_path, p_document_id)
    and (
      p_pdf_storage_path is null
      or p_pdf_storage_path = p_storage_path
      or authz.document_storage_key_ok(p_pdf_storage_path, p_document_id)
    )
  );
$$;

revoke all on function public.document_version_keys_allowed(uuid, text, text) from public, anon, authenticated;

create or replace function public.create_document_version(
  p_document_id uuid,
  p_version jsonb,
  p_activate boolean default true
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid := coalesce((p_version->>'id')::uuid, gen_random_uuid());
  v_row public.document_versions%rowtype;
  v_number integer;
begin
  -- A user adds versions to documents they can edit, with bytes stored
  -- under their own keys for that document. Checked before the row lock so
  -- a refused caller never holds another user's document.
  if not authz.is_trusted_caller() then
    if not authz.document_editable(p_document_id) then
      raise exception 'document_not_writable' using errcode = '42501';
    end if;
    if not public.document_version_keys_allowed(
      p_document_id, p_version->>'storage_path', p_version->>'pdf_storage_path'
    ) then
      raise exception 'storage_key_refused' using errcode = '42501';
    end if;
  end if;
  perform 1 from public.documents where id = p_document_id for update;
  if not found then raise exception 'document_not_found' using errcode = 'P0002'; end if;
  select * into v_row from public.document_versions where id = v_id;
  if found then
    if v_row.document_id <> p_document_id or v_row.deleted_at is not null then
      raise exception 'version_identity_conflict' using errcode = '23505';
    end if;
    -- An upload retry must not overwrite metadata or reactivate an older
    -- version after somebody has already created a newer one.
    return to_jsonb(v_row);
  end if;
  v_number := (p_version->>'version_number')::integer;
  if v_number is null then
    select coalesce(max(version_number), 1) + 1 into v_number
    from public.document_versions
    where document_id = p_document_id
      and source in ('upload', 'user_upload', 'assistant_edit');
  end if;
  insert into public.document_versions(
    id, document_id, storage_path, pdf_storage_path, source, version_number,
    filename, file_type, size_bytes, page_count, textless_page_count,
    content_sha256
  ) values (
    v_id, p_document_id, p_version->>'storage_path', p_version->>'pdf_storage_path',
    coalesce(p_version->>'source', 'upload'), v_number,
    p_version->>'filename', p_version->>'file_type',
    (p_version->>'size_bytes')::integer, (p_version->>'page_count')::integer,
    (p_version->>'textless_page_count')::integer,
    p_version->>'content_sha256'
  ) returning * into v_row;
  if p_activate then
    update public.documents set current_version_id = v_id, updated_at = now()
      where id = p_document_id;
  end if;
  return to_jsonb(v_row);
end;
$$;

create or replace function public.create_document_versions(p_versions jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  item jsonb;
  result jsonb := '[]'::jsonb;
begin
  if jsonb_typeof(p_versions) <> 'array' or jsonb_array_length(p_versions) > 500 then
    raise exception 'invalid_version_batch' using errcode = '22023';
  end if;
  -- Refuse the whole batch before locking anything a user cannot edit.
  if not authz.is_trusted_caller() and exists (
    select 1 from jsonb_array_elements(p_versions) e
    where not authz.document_editable((e.value->>'document_id')::uuid)
  ) then
    raise exception 'document_not_writable' using errcode = '42501';
  end if;
  -- Consistent lock order prevents overlapping batches from deadlocking.
  perform 1 from public.documents
    where id in (select (value->>'document_id')::uuid from jsonb_array_elements(p_versions))
    order by id for update;
  for item in select value from jsonb_array_elements(p_versions) loop
    result := result || jsonb_build_array(public.create_document_version(
      (item->>'document_id')::uuid, item - 'document_id', true));
  end loop;
  return result;
end;
$$;

create or replace function public.delete_document_version(
  p_document_id uuid,
  p_version_id uuid,
  p_actor_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_current uuid;
  v_next uuid;
  v_deleted_at timestamptz := now();
begin
  perform authz.assert_actor(p_actor_id);
  -- deleteVersion's rule (canManageDocument). A document the caller cannot
  -- manage, or one that does not exist, is refused the same way.
  if not authz.is_trusted_caller() and not authz.document_can_manage(p_document_id) then
    raise exception 'document_not_manageable' using errcode = '42501';
  end if;
  select current_version_id into v_current from public.documents
    where id = p_document_id for update;
  if not found then return jsonb_build_object('kind', 'doc_not_found'); end if;
  perform 1 from public.document_versions
    where id = p_version_id and document_id = p_document_id and deleted_at is null;
  if not found then return jsonb_build_object('kind', 'version_not_found'); end if;
  select id into v_next from public.document_versions
    where document_id = p_document_id and id <> p_version_id and deleted_at is null
    order by version_number desc nulls last, created_at desc nulls last, id
    limit 1;
  if v_next is null then return jsonb_build_object('kind', 'only_version'); end if;
  if v_current = p_version_id then
    v_current := v_next;
    update public.documents set current_version_id = v_current, updated_at = now()
      where id = p_document_id;
  end if;
  update public.document_versions set storage_path = null, pdf_storage_path = null,
    deleted_at = v_deleted_at, deleted_by = p_actor_id
    where id = p_version_id and document_id = p_document_id;
  return jsonb_build_object('deleted_version_id', p_version_id,
    'current_version_id', v_current, 'deleted_at', v_deleted_at);
end;
$$;

create or replace function public.activate_document_version(p_document_id uuid, p_version_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not authz.is_trusted_caller() and not authz.document_editable(p_document_id) then
    return false;
  end if;
  perform 1 from public.documents where id = p_document_id for update;
  if not found then return false; end if;
  perform 1 from public.document_versions
    where id = p_version_id and document_id = p_document_id and deleted_at is null;
  if not found then return false; end if;
  update public.documents set current_version_id = p_version_id, updated_at = now()
    where id = p_document_id;
  return true;
end;
$$;

-- Replace a live version's file or metadata in place (updateDocumentVersion in
-- modules/documents/documents.lifecycle.ts: an edit resolution, an assistant
-- edit that reuses its version, an upload replacing a version). The fences
-- are the caller's optimistic checks: the version still holds the expected
-- file and hash. Returns the version's public columns, or null when nothing
-- matched.
create or replace function public.update_document_version_file(
  p_document_id uuid,
  p_version_id uuid,
  p_patch jsonb,
  p_expected_storage_path text default null,
  p_check_content_sha256 boolean default false,
  p_expected_content_sha256 text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.document_versions%rowtype;
begin
  if jsonb_typeof(p_patch) <> 'object' or exists (
    select 1 from jsonb_object_keys(p_patch) k
    where k not in ('storage_path', 'pdf_storage_path', 'filename', 'file_type',
      'size_bytes', 'page_count', 'textless_page_count', 'content_sha256', 'created_at')
  ) or (p_patch ? 'storage_path' and p_patch->>'storage_path' is null) then
    raise exception 'invalid_version_patch' using errcode = '22023';
  end if;
  if not authz.is_trusted_caller() then
    if not authz.document_editable(p_document_id) then
      raise exception 'document_not_writable' using errcode = '42501';
    end if;
    if (p_patch ? 'storage_path'
          and not authz.document_storage_key_ok(p_patch->>'storage_path', p_document_id))
       or (p_patch ? 'pdf_storage_path' and p_patch->>'pdf_storage_path' is not null
          and p_patch->>'pdf_storage_path' is distinct from p_patch->>'storage_path'
          and not authz.document_storage_key_ok(p_patch->>'pdf_storage_path', p_document_id)) then
      raise exception 'storage_key_refused' using errcode = '42501';
    end if;
  end if;

  update public.document_versions v set
    storage_path = case when p_patch ? 'storage_path' then p_patch->>'storage_path' else v.storage_path end,
    pdf_storage_path = case when p_patch ? 'pdf_storage_path' then p_patch->>'pdf_storage_path' else v.pdf_storage_path end,
    filename = case when p_patch ? 'filename' then p_patch->>'filename' else v.filename end,
    file_type = case when p_patch ? 'file_type' then p_patch->>'file_type' else v.file_type end,
    size_bytes = case when p_patch ? 'size_bytes' then (p_patch->>'size_bytes')::integer else v.size_bytes end,
    page_count = case when p_patch ? 'page_count' then (p_patch->>'page_count')::integer else v.page_count end,
    textless_page_count = case when p_patch ? 'textless_page_count' then (p_patch->>'textless_page_count')::integer else v.textless_page_count end,
    content_sha256 = case when p_patch ? 'content_sha256' then p_patch->>'content_sha256' else v.content_sha256 end,
    created_at = case when p_patch ? 'created_at' then (p_patch->>'created_at')::timestamptz else v.created_at end
  where v.id = p_version_id
    and v.document_id = p_document_id
    and v.deleted_at is null
    and (p_expected_storage_path is null or v.storage_path = p_expected_storage_path)
    and (not p_check_content_sha256 or v.content_sha256 is not distinct from p_expected_content_sha256)
  returning * into v_row;
  if not found then return null; end if;
  return jsonb_build_object(
    'id', v_row.id, 'version_number', v_row.version_number, 'source', v_row.source,
    'created_at', v_row.created_at, 'filename', v_row.filename,
    'file_type', v_row.file_type, 'size_bytes', v_row.size_bytes,
    'page_count', v_row.page_count, 'textless_page_count', v_row.textless_page_count
  );
end;
$$;

-- A request that wrote bytes no row will reference (an edit that lost its
-- race) hands them to the worker for deletion. Only keys in the caller's own
-- namespace for a document they can edit are accepted, and the cleanup job
-- still keeps any key a live version references.
-- Writes the db_jobs row directly; see the report for the jobs domain.
create or replace function public.queue_document_orphan_cleanup(
  p_document_id uuid,
  p_keys text[]
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_keys text[];
begin
  select coalesce(array_agg(distinct k), '{}') into v_keys
  from unnest(coalesce(p_keys, '{}')) k
  where k is not null and k <> '';
  if cardinality(v_keys) = 0 then return 0; end if;
  if cardinality(v_keys) > 20 then
    raise exception 'too_many_keys' using errcode = '22023';
  end if;
  if not authz.is_trusted_caller() then
    if not authz.document_editable(p_document_id) then
      raise exception 'document_not_writable' using errcode = '42501';
    end if;
    if exists (
      select 1 from unnest(v_keys) k
      where not authz.document_storage_key_ok(k, p_document_id)
    ) then
      raise exception 'storage_key_refused' using errcode = '42501';
    end if;
  end if;
  insert into public.db_jobs(kind, payload, max_attempts)
  values ('document.cleanup', jsonb_build_object(
    'documentId', p_document_id, 'keys', to_jsonb(v_keys),
    'requestedBy', authz.uid()), 8);
  return cardinality(v_keys);
end;
$$;

revoke all on function
  public.create_document_version(uuid, jsonb, boolean),
  public.create_document_versions(jsonb),
  public.delete_document_version(uuid, uuid, uuid),
  public.activate_document_version(uuid, uuid),
  public.update_document_version_file(uuid, uuid, jsonb, text, boolean, text),
  public.queue_document_orphan_cleanup(uuid, text[])
from public, anon;
grant execute on function
  public.create_document_version(uuid, jsonb, boolean),
  public.create_document_versions(jsonb),
  public.delete_document_version(uuid, uuid, uuid),
  public.activate_document_version(uuid, uuid),
  public.update_document_version_file(uuid, uuid, jsonb, text, boolean, text),
  public.queue_document_orphan_cleanup(uuid, text[])
to authenticated, service_role;

-- Worker-only: cleanup, cache and text pipeline, lifecycle probe. Revoked
-- from users explicitly (most were never granted).
revoke all on function
  public.document_lifecycle_version(),
  public.document_cleanup_referenced_keys(text[]),
  public.document_cache_writer_active(text[]),
  public.queue_document_text(uuid, boolean),
  public.backfill_document_text(integer, boolean),
  public.publish_document_text(uuid, uuid, text, text, integer),
  public.document_referencing_items(uuid),
  public.org_item_document_ids(text, uuid),
  public.queue_document_version_cleanup(),
  public.document_text_changed(),
  public.document_text_revision_changed(),
  public.document_text_job_failed()
from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Document text
-- ---------------------------------------------------------------------------

-- The text-search access rule, unguarded, for the guarded entry points below
-- (each has already bound p_user_id / p_user_email to the caller).
create or replace function public.document_text_access_for(
  p_document_id uuid,
  p_user_id text,
  p_user_email text
)
returns boolean
language sql
stable
set search_path = public, pg_temp
as $$
  select exists(select 1 from public.documents d
    left join public.projects p on p.id=d.project_id
    left join public.skills w on w.id=d.skill_id
    where d.id=p_document_id and d.archived_at is null and public.org_is_active(d.org_id)
      and case
        when d.project_id is not null then public.project_access_role(p.id,p.user_id,p.org_id,p_user_id,p_user_email) is not null
        when d.skill_id is not null then public.skill_access_role(w.id,w.user_id,w.org_id,p_user_id,p_user_email) is not null
        else (d.user_id::text=p_user_id and (d.org_id is null or exists(
          select 1 from public.org_members m where m.org_id=d.org_id and m.user_id=(case when p_user_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then p_user_id::uuid end))))
          or public.org_private_document_access(d.org_id,d.id,p_user_id)
      end);
$$;

revoke all on function public.document_text_access_for(uuid, text, text) from public, anon, authenticated;

create or replace function public.document_text_access(
  p_document_id uuid,
  p_user_id text,
  p_user_email text
)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform authz.assert_actor(p_user_id, p_user_email);
  return public.document_text_access_for(p_document_id, p_user_id, p_user_email);
end;
$$;

create or replace function public.read_document_text(
  p_user_id text,
  p_user_email text,
  p_document_id uuid,
  p_version_id uuid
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
    select jsonb_build_object('revision',v.text_revision,'status',coalesce(t.status,'pending'),
      'text',t.text_content,'textless_page_count',t.textless_page_count)
    from public.document_versions v left join public.document_version_texts t
      on t.version_id=v.id and t.source_revision=v.text_revision and t.extractor_version=1
    where v.id=p_version_id and v.document_id=p_document_id and v.deleted_at is null
      and public.document_text_access_for(p_document_id,p_user_id,p_user_email)
  );
end;
$$;

create or replace function public.find_document_text(
  p_user_id text,
  p_user_email text,
  p_workspace text,
  p_scope text,
  p_query text,
  p_project_id uuid default null,
  p_document_id uuid default null,
  p_version_id uuid default null,
  p_limit integer default 10,
  p_offset integer default 0
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare result jsonb; project_allowed boolean; page_limit integer:=least(greatest(coalesce(p_limit,10),1),20);
begin
  perform authz.assert_actor(p_user_id, p_user_email);
  if p_scope is null or p_scope not in ('project','library','templates','document') or p_query is null
    or char_length(trim(p_query))<2 or char_length(p_query)>500
    or p_offset is null or p_offset<0 or p_offset>100000
    or (p_scope='project' and p_project_id is null)
    or (p_scope='document' and p_document_id is null)
    or (p_version_id is not null and p_scope<>'document') then
    raise exception 'Invalid document search' using errcode='22023';
  end if;
  if p_scope='project' then
    select public.project_access_role(p.id,p.user_id,p.org_id,p_user_id,p_user_email) is not null
      into project_allowed from public.projects p where p.id=p_project_id;
  end if;
  with eligible as materialized (
    select d.id document_id,d.library_kind,v.id version_id,v.version_number,v.filename,v.file_type,
      v.storage_path,v.text_revision
    from public.documents d join public.document_versions v on v.document_id=d.id
    where d.archived_at is null and v.deleted_at is null
      and (case when p_version_id is null then v.id=d.current_version_id else v.id=p_version_id end)
      and (case when coalesce(p_workspace,'personal')='personal' then d.org_id is null else d.org_id=p_workspace::uuid end)
      and case p_scope
        when 'project' then d.project_id=p_project_id
        when 'library' then d.project_id is null and d.skill_id is null and d.library_kind='file' and d.user_id=(case when p_user_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then p_user_id::uuid end)
        when 'templates' then d.project_id is null and d.skill_id is null and d.library_kind='template' and d.user_id=(case when p_user_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then p_user_id::uuid end)
        when 'document' then d.id=p_document_id
        else false end
      and case when p_scope='project' then coalesce(project_allowed,false) and public.org_is_active(d.org_id)
        else public.document_text_access_for(d.id,p_user_id,p_user_email) end
  ), coverage as (
    select count(*) total_versions,
      count(*) filter(where t.status='ready') indexed_versions,
      count(*) filter(where t.status='failed') failed_versions,
      count(*) filter(where t.status is null or t.status in ('pending','processing')) pending_versions,
      count(*) filter(where t.status='ready' and t.textless_page_count>0) versions_needing_ocr
    -- Each eligible version's text is one primary-key probe (OFFSET 0 keeps
    -- the subquery from being flattened).
    from eligible e left join lateral (
      select item.status,item.textless_page_count from public.document_version_texts item
      where item.version_id=e.version_id and item.source_revision=e.text_revision and item.extractor_version=1
      offset 0
    ) t on true
  ), hits as (
    select e.*,t.text_content,strpos(lower(t.text_content),lower(p_query)) pos
    from eligible e cross join lateral (
      select item.text_content from public.document_version_texts item
      where item.version_id=e.version_id and item.source_revision=e.text_revision
        and item.status='ready' and item.extractor_version=1 and lower(item.text_content) like
          '%'||replace(replace(replace(lower(p_query),'\','\\'),'%','\%'),'_','\_')||'%' escape '\'
      offset 0
    ) t
    order by e.document_id,e.version_id limit page_limit+1 offset p_offset
  ), page as (
    select * from hits order by document_id,version_id limit page_limit
  )
  select jsonb_build_object('coverage',(select to_jsonb(coverage) from coverage),
    'next_offset',case when (select count(*) from hits)>page_limit then p_offset+page_limit else null end,
    'matches',coalesce((select jsonb_agg(jsonb_build_object(
      'document_id',document_id,'version_id',version_id,'version_number',version_number,
      'revision',text_revision,'filename',filename,'file_type',file_type,'storage_path',storage_path,
      'library_kind',library_kind,'start_char',pos-1,'end_char',pos-1+char_length(p_query),
      'excerpt_start_char',greatest(pos-161,0),
      'excerpt',substring(text_content from greatest(pos-160,1) for char_length(p_query)+320)
    ) order by document_id,version_id) from page),'[]'::jsonb)) into result;
  return result;
end;
$$;

revoke all on function
  public.document_text_access(uuid, text, text),
  public.read_document_text(text, text, uuid, uuid),
  public.find_document_text(text, text, text, text, text, uuid, uuid, uuid, integer, integer)
from public, anon;
grant execute on function
  public.document_text_access(uuid, text, text),
  public.read_document_text(text, text, uuid, uuid),
  public.find_document_text(text, text, text, text, text, uuid, uuid, uuid, integer, integer)
to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Library listing and folder paths
-- ---------------------------------------------------------------------------
--
-- Invoker functions: as a user they read documents, versions and folders
-- through the policies above, and the guard binds p_user_id to the caller.

create or replace function public.search_library_documents(
  p_user_id text,
  p_library_kind text,
  p_limit integer,
  p_offset integer,
  p_search_term text default null,
  p_file_type text default null,
  p_sort_key text default 'updated',
  p_sort_direction text default 'desc',
  p_workspace text default null
)
returns table(id uuid, project_id uuid, user_id text, status text, folder_id uuid,
  library_kind text, library_folder_id uuid, current_version_id uuid,
  created_at timestamp with time zone, updated_at timestamp with time zone,
  filename text, file_type text, storage_path text, pdf_storage_path text,
  size_bytes integer, page_count integer, textless_page_count integer,
  active_version_number integer)
language plpgsql
stable
set search_path = public, pg_temp
as $$
#variable_conflict use_column
begin
  perform authz.assert_actor(p_user_id);
  return query
  select
    d.id,
    d.project_id,
    d.user_id::text as user_id,
    d.status,
    d.folder_id,
    d.library_kind,
    d.library_folder_id,
    d.current_version_id,
    d.created_at,
    d.updated_at,
    coalesce(nullif(trim(v.filename), ''), 'Untitled document') as filename,
    v.file_type,
    v.storage_path,
    v.pdf_storage_path,
    v.size_bytes,
    v.page_count,
    v.textless_page_count,
    v.version_number as active_version_number
  from public.documents d
  left join public.document_versions v
    on v.id = d.current_version_id
   and v.deleted_at is null
  where d.user_id=(case when p_user_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then p_user_id::uuid end)
    and (case when p_workspace is null then true when p_workspace='personal' then d.org_id is null else d.org_id=p_workspace::uuid end)
    and d.project_id is null
    and (
      (p_library_kind = 'file' and coalesce(d.library_kind, 'file') = 'file')
      or d.library_kind = p_library_kind
    )
    and (
      p_search_term is null
      or p_search_term = ''
      or lower(coalesce(v.filename, '')) like
        '%' || replace(replace(replace(lower(p_search_term), '\', '\\'), '%', '\%'), '_', '\_') || '%'
        escape '\'
    )
    and (
      p_file_type is null
      or lower(coalesce(v.file_type, '')) = lower(p_file_type)
    )
  order by
    case when p_sort_key = 'name' and p_sort_direction = 'asc' then lower(coalesce(v.filename, '')) else null end asc,
    case when p_sort_key = 'name' and p_sort_direction = 'desc' then lower(coalesce(v.filename, '')) else null end desc,
    case when p_sort_key = 'type' and p_sort_direction = 'asc' then lower(coalesce(v.file_type, '')) else null end asc,
    case when p_sort_key = 'type' and p_sort_direction = 'desc' then lower(coalesce(v.file_type, '')) else null end desc,
    case when p_sort_key = 'size' and p_sort_direction = 'asc' then coalesce(v.size_bytes, 0) else null end asc,
    case when p_sort_key = 'size' and p_sort_direction = 'desc' then coalesce(v.size_bytes, 0) else null end desc,
    case when p_sort_key = 'version' and p_sort_direction = 'asc' then coalesce(v.version_number, 0) else null end asc,
    case when p_sort_key = 'version' and p_sort_direction = 'desc' then coalesce(v.version_number, 0) else null end desc,
    case when p_sort_key = 'created' and p_sort_direction = 'asc' then d.created_at else null end asc,
    case when p_sort_key = 'created' and p_sort_direction = 'desc' then d.created_at else null end desc,
    case when p_sort_key = 'updated' and p_sort_direction = 'asc' then d.updated_at else null end asc,
    case when p_sort_key = 'updated' and p_sort_direction = 'desc' then d.updated_at else null end desc,
    d.updated_at desc,
    d.id asc
  limit greatest(coalesce(p_limit, 50), 1)
  offset greatest(coalesce(p_offset, 0), 0);
end;
$$;

create or replace function public.get_library_filter_options(
  p_user_id text,
  p_library_kind text,
  p_workspace text default null
)
returns table(file_types text[])
language plpgsql
stable
set search_path = public, pg_temp
as $$
#variable_conflict use_column
begin
  perform authz.assert_actor(p_user_id);
  return query
  select coalesce(
    array_agg(distinct lower(v.file_type) order by lower(v.file_type))
      filter (where nullif(trim(v.file_type), '') is not null),
    array[]::text[]
  ) as file_types
  from public.documents d
  left join public.document_versions v
    on v.id = d.current_version_id
   and v.deleted_at is null
  where d.user_id=(case when p_user_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then p_user_id::uuid end)
    and (case when p_workspace is null then true when p_workspace='personal' then d.org_id is null else d.org_id=p_workspace::uuid end)
    and d.project_id is null
    and (
      (p_library_kind = 'file' and coalesce(d.library_kind, 'file') = 'file')
      or d.library_kind = p_library_kind
    );
end;
$$;

create or replace function public.get_library_document_ids(
  p_user_id text,
  p_library_kind text,
  p_search_term text,
  p_file_type text,
  p_limit integer,
  p_offset integer,
  p_workspace text default null
)
returns table(id uuid, user_id text)
language plpgsql
stable
set search_path = public, pg_temp
as $$
#variable_conflict use_column
begin
  perform authz.assert_actor(p_user_id);
  return query
  select d.id, d.user_id::text as user_id
  from public.documents d
  left join public.document_versions v
    on v.id = d.current_version_id
   and v.deleted_at is null
  where d.user_id=(case when p_user_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then p_user_id::uuid end)
    and (case when p_workspace is null then true when p_workspace='personal' then d.org_id is null else d.org_id=p_workspace::uuid end)
    and d.project_id is null
    and (
      (p_library_kind = 'file' and coalesce(d.library_kind, 'file') = 'file')
      or d.library_kind = p_library_kind
    )
    and (
      p_search_term is null
      or p_search_term = ''
      or lower(coalesce(v.filename, '')) like
        '%' || replace(replace(replace(lower(p_search_term), '\', '\\'), '%', '\%'), '_', '\_') || '%'
        escape '\'
    )
    and (
      p_file_type is null
      or lower(coalesce(v.file_type, '')) = lower(p_file_type)
    )
  order by d.updated_at desc, d.id asc
  limit greatest(coalesce(p_limit, 1000), 1)
  offset greatest(coalesce(p_offset, 0), 0);
end;
$$;

create or replace function public.resolve_library_folder_path(
  target_user_id uuid,
  target_library_kind text,
  base_folder_id uuid,
  path_segments text[],
  conflict_resolution text default 'error',
  target_org_id uuid default null
)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  current_parent_id uuid := base_folder_id;
  folder_row public.library_folders%rowtype;
  resolved_folders jsonb := '[]'::jsonb;
  segment text;
  resolved_name text;
  first_resolved_name text;
  candidate_name text;
  suffix integer;
  segment_index integer;
begin
  -- Invoker: as a user, the folders it reads and the ones it creates are
  -- the caller's own (library_folders policies), and only for the caller.
  perform authz.assert_actor(target_user_id);
  if target_library_kind not in ('file', 'template') then
    raise exception 'Invalid library kind';
  end if;
  if conflict_resolution not in ('error', 'reuse', 'rename') then
    raise exception 'Invalid folder conflict resolution';
  end if;
  if coalesce(array_length(path_segments, 1), 0) = 0
     or array_length(path_segments, 1) > 100 then
    raise exception 'Folder path must contain between 1 and 100 segments';
  end if;
  if base_folder_id is not null and not exists (
    select 1 from public.library_folders
    where id = base_folder_id
      and user_id = target_user_id
      and library_kind = target_library_kind
      and org_id is not distinct from target_org_id
  ) then
    raise exception 'Parent folder not found';
  end if;

  perform pg_advisory_xact_lock(
    hashtextextended(
      'library-folder-path:' || target_user_id::text || ':' || target_library_kind
        || ':' || coalesce(target_org_id::text, 'personal'),
      0
    )
  );

  for segment_index in 1..array_length(path_segments, 1) loop
    segment := btrim(path_segments[segment_index]);
    if segment = '' or length(segment) > 255 then
      raise exception 'Folder names must contain between 1 and 255 characters';
    end if;
    resolved_name := segment;

    select * into folder_row
    from public.library_folders
    where user_id = target_user_id
      and library_kind = target_library_kind
      and org_id is not distinct from target_org_id
      and parent_folder_id is not distinct from current_parent_id
      and lower(btrim(name)) = lower(segment)
    order by created_at, id
    limit 1;

    if folder_row.id is not null and segment_index = 1 then
      suffix := 2;
      loop
        candidate_name := segment || ' (' || suffix || ')';
        exit when not exists (
          select 1 from public.library_folders
          where user_id = target_user_id
            and library_kind = target_library_kind
            and org_id is not distinct from target_org_id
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
      insert into public.library_folders (
        user_id, library_kind, name, parent_folder_id, org_id
      ) values (
        target_user_id, target_library_kind, resolved_name, current_parent_id,
        target_org_id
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

revoke all on function
  public.search_library_documents(text, text, integer, integer, text, text, text, text, text),
  public.get_library_filter_options(text, text, text),
  public.get_library_document_ids(text, text, text, text, integer, integer, text),
  public.resolve_library_folder_path(uuid, text, uuid, text[], text, uuid)
from public, anon;
grant execute on function
  public.search_library_documents(text, text, integer, integer, text, text, text, text, text),
  public.get_library_filter_options(text, text, text),
  public.get_library_document_ids(text, text, text, text, integer, integer, text),
  public.resolve_library_folder_path(uuid, text, uuid, text[], text, uuid)
to authenticated, service_role;

notify pgrst, 'reload schema';
