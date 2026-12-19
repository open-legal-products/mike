-- Migration date: 2026-12-18
--
-- Settings > Privacy & Data: "Export everything" as one archive built by
-- the backend, export files deleted with the data they copy, and running
-- playbook work stopped, then deleted, instead of kept. For an account whose
-- requests act as the account (user-db-access):
--
--   authz.job_export_build    accepts the everything-zip export, a workspace
--     export like the others: the same member check and the same dedupe key,
--     export:<user>:everything-zip:<organization or personal>.
--   authz.storage_object_verdict   lets the person download each part of an
--     archive too large for one file: a key listed in the job's
--     result.parts, not only result.storage_path.
--   public.delete_own_exports   deletes the caller's export jobs of one
--     workspace that copy what a Settings delete removed, and queues their
--     files' cleanup. One still being built is marked canceled; its build
--     removes its files when it ends. db_jobs stays closed to the caller.
--   public.cancel_playbook_work   cancels the jobs of reviews and imports
--     the caller is about to delete: their own runs and imports, and every
--     run of a playbook they own. public.cancel_db_jobs stays service-only.
--   playbook_imports   the caller may delete their own import still
--     compiling, once its job is canceled (it was refused before).
--   word_documents   the caller may delete their own Word document link
--     that has no chat left (Delete all chats removed only the chats).
--   public.purge_org_playbooks   stops the organization's running reviews
--     and imports, then deletes every import record with the playbooks.
--
-- Safe to re-run: create or replace, drop-before-create, and grants.

create or replace function authz.job_export_build(p_payload jsonb, out o_payload jsonb, out o_dedupe text, out o_max_attempts integer)
 returns record
 language plpgsql
 stable
 set search_path to ''
as $$
declare
  v_type text;
  v_org uuid;
  v_query jsonb;
  v_query_org uuid;
  v_ids jsonb;
  v_id jsonb;
  v_doc uuid;
  v_role text;
  v_allowed boolean;
begin
  perform authz.assert_mfa_if_enrolled();
  v_type := authz.job_text(p_payload, 'type', true, 40);
  if v_type in ('account', 'chats', 'tabular-reviews', 'projects', 'library',
                'playbooks', 'skills', 'memory-zip', 'everything-zip') then
    perform authz.job_check_keys(p_payload, 'payload',
      array['userId', 'userEmail', 'type', 'orgId'], array['userId', 'type']);
  elsif v_type = 'audit-csv' then
    perform authz.job_check_keys(p_payload, 'payload',
      array['userId', 'userEmail', 'type', 'query'], array['userId', 'type', 'query']);
  elsif v_type = 'documents-zip' then
    perform authz.job_check_keys(p_payload, 'payload',
      array['userId', 'userEmail', 'type', 'document_ids'], array['userId', 'type', 'document_ids']);
  else
    perform authz.job_shape_error('type is not an export type');
  end if;
  perform authz.job_assert_caller(p_payload, 'userId');
  perform authz.job_text(p_payload, 'userEmail', false, 320);
  o_payload := p_payload
    || jsonb_build_object('userId', authz.uid()::text, 'userEmail', authz.job_caller_email());

  if v_type = 'audit-csv' then
    v_query := p_payload -> 'query';
    perform authz.job_check_keys(v_query, 'query',
      array['orgId', 'workspace', 'userName', 'actorUserId', 'eventIds', 'q',
            'action', 'status', 'surface', 'from', 'to', 'sortBy',
            'sortDirection', 'page', 'limit'],
      array['sortBy', 'sortDirection', 'page', 'limit']);
    v_query_org := authz.job_uuid(v_query, 'orgId');
    perform authz.job_uuid(v_query, 'actorUserId');
    perform authz.job_text(v_query, 'userName', false, 200);
    perform authz.job_text(v_query, 'q', false, 200);
    perform authz.job_text(v_query, 'action', false, 60);
    perform authz.job_text(v_query, 'status', false, 20);
    perform authz.job_text(v_query, 'surface', false, 30);
    perform authz.job_text(v_query, 'sortBy', true, 40);
    if coalesce(authz.job_text(v_query, 'from', false, 10), '2000-01-01') !~ '^\d{4}-\d{2}-\d{2}$'
      or coalesce(authz.job_text(v_query, 'to', false, 10), '2000-01-01') !~ '^\d{4}-\d{2}-\d{2}$' then
      perform authz.job_shape_error('query dates must be YYYY-MM-DD');
    end if;
    if authz.job_text(v_query, 'sortDirection', true, 4) not in ('asc', 'desc') then
      perform authz.job_shape_error('query.sortDirection');
    end if;
    perform authz.job_int(v_query, 'page', 1, 100000);
    perform authz.job_int(v_query, 'limit', 1, 2000);
    if v_query ? 'workspace' and lower(coalesce(authz.job_text(v_query, 'workspace', false, 36), '')) <> 'personal' then
      perform authz.job_uuid(v_query, 'workspace');
    end if;
    if v_query ? 'eventIds' then
      if jsonb_typeof(v_query -> 'eventIds') <> 'array'
        or jsonb_array_length(v_query -> 'eventIds') not between 1 and 2000 then
        perform authz.job_shape_error('query.eventIds');
      end if;
      for v_id in select jsonb_array_elements(v_query -> 'eventIds') loop
        perform authz.job_uuid(jsonb_build_object('eventId', v_id), 'eventId', true);
      end loop;
    end if;
    if (v_query ? 'actorUserId' or v_query ? 'userName') and v_query_org is null then
      perform authz.job_shape_error('actor and username filters require an organization');
    end if;
    -- canReadOrgAudit: an organization's log is for its owners and admins.
    if v_query_org is not null and not authz.is_org_admin(v_query_org) then
      perform authz.job_denied('query.orgId');
    end if;
    o_dedupe := null;
  elsif v_type = 'documents-zip' then
    v_ids := p_payload -> 'document_ids';
    if jsonb_typeof(v_ids) <> 'array' or jsonb_array_length(v_ids) not between 1 and 500 then
      perform authz.job_shape_error('document_ids must hold 1 to 500 ids');
    end if;
    for v_id in select jsonb_array_elements(v_ids) loop
      v_doc := authz.job_uuid(jsonb_build_object('documentId', v_id), 'documentId', true);
      if authz.document_role(v_doc) is null then
        perform authz.job_denied('document_ids');
      end if;
    end loop;
    o_dedupe := null;
  else
    -- Settings' workspace exports (dataActionWorkspace): a member of the
    -- organization, and an owner or a member its owners allow to export.
    v_org := authz.job_uuid(p_payload, 'orgId');
    if v_org is not null then
      v_role := authz.org_role(v_org);
      if v_role is null then
        perform authz.job_denied('orgId');
      end if;
      if v_role <> 'owner' then
        select o.allow_member_exports into v_allowed
          from public.organizations o where o.id = v_org;
        if not coalesce(v_allowed, false) then
          perform authz.job_denied('organization does not allow member exports');
        end if;
      end if;
      o_payload := o_payload || jsonb_build_object('orgId', v_org::text);
    end if;
    o_dedupe := 'export:' || authz.uid()::text || ':' || v_type || ':'
      || coalesce(v_org::text, 'personal');
  end if;
  o_max_attempts := 3;
end;
$$;

create or replace function authz.storage_object_verdict(p_key text)
returns table (access text, deletable boolean)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  c_uuid constant text := '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
  v_uid uuid := authz.uid();
  v_me text;
  s text[];
  n integer;
  v_owned boolean := false;
  v_read boolean := false;
  v_write boolean := false;
  v_delete boolean := false;
  v_doc uuid;
  v_pb uuid;
  v_role text;
  r record;
begin
  if v_uid is null or not authz.storage_key_is_well_formed(p_key) then
    return query select null::text, false;
    return;
  end if;
  v_me := v_uid::text;
  s := string_to_array(p_key, '/');
  n := cardinality(s);

  -- 2a. Live document versions that store the key.
  for r in
    select v.document_id from public.document_versions v
    where v.deleted_at is null and v.storage_path = p_key
    union
    select v.document_id from public.document_versions v
    where v.deleted_at is null and v.pdf_storage_path = p_key
  loop
    v_owned := true;
    if authz.document_role(r.document_id) is not null then
      v_read := true;
    end if;
  end loop;

  -- 2b. Soft-deleted versions of the document the key's path names
  -- (generated/<user>/<document id without dashes>/... for generated files).
  if s[1] in ('documents', 'generated', 'converted-pdfs') and n >= 3 then
    if s[3] ~ ('^' || c_uuid || '$') then
      v_doc := s[3]::uuid;
    elsif s[1] = 'generated' and s[3] ~ '^[0-9a-f]{32}$' then
      v_doc := s[3]::uuid;
    elsif s[1] = 'converted-pdfs' and n = 3 and s[3] ~ ('^' || c_uuid || '\.pdf$') then
      v_doc := left(s[3], 36)::uuid;
    end if;
    if v_doc is not null and exists (
      select 1 from public.document_versions v
      where v.document_id = v_doc
        and v.deleted_at is not null
        and (v.storage_path = p_key or v.pdf_storage_path = p_key)
    ) then
      v_owned := true;
    end if;
  end if;

  -- 2c. Extracted text cached per version.
  if s[1] = 'extracted-text' then
    v_owned := true;
    if n = 2 and s[2] ~ ('^' || c_uuid || '\.txt$') then
      select v.document_id into v_doc
      from public.document_versions v
      where v.id = left(s[2], 36)::uuid and v.deleted_at is null;
      if v_doc is not null and authz.document_role(v_doc) is not null then
        v_read := true;
      end if;
    end if;
  end if;

  -- 2d. Upload session objects.
  for r in
    select f.status as file_status, f.staging_storage_path = p_key as staging,
           u.user_id, u.status as session_status, u.expires_at,
           u.cancelled_at, u.cleaned_at
    from public.upload_session_files f
    join public.upload_sessions u on u.id = f.session_id
    where f.staging_storage_path = p_key
    union all
    select f.status, false, u.user_id, u.status, u.expires_at,
           u.cancelled_at, u.cleaned_at
    from public.upload_session_files f
    join public.upload_sessions u on u.id = f.session_id
    where f.sealed_storage_path = p_key
  loop
    v_owned := true;
    if r.user_id = v_uid then
      v_read := true;
      v_delete := true;
      if r.cancelled_at is null and r.cleaned_at is null
        and r.session_status not in ('cancelled', 'expired', 'completed', 'error')
      then
        if r.staging and r.file_status = 'pending_upload' and r.expires_at > now() then
          v_write := true;
        elsif not r.staging and r.file_status = 'verifying' then
          v_write := true;
        end if;
      end if;
    end if;
  end loop;

  -- 2e. Playbook sources: playbooks/<creator then>/<playbook>/..., found by
  -- the playbook id and the exact stored key. The creator segment is not
  -- compared: a playbook handed over to a successor keeps its first
  -- creator's keys.
  if s[1] = 'playbooks' and n >= 4 and s[3] ~ ('^' || c_uuid || '$') then
    for r in
      select p.id from public.playbooks p
      where p.id = s[3]::uuid and p.source_storage_key = p_key
      union
      select ps.playbook_id from public.playbook_sources ps
      where ps.playbook_id = s[3]::uuid and ps.storage_key = p_key
    loop
      v_owned := true;
      if authz.storage_playbook_role(r.id) is not null then
        v_read := true;
      end if;
    end loop;
  end if;

  -- 2f. Catalog add-on assets.
  if s[1] = 'mike-workflows' and n >= 4 then
    for r in
      select k.active, k.distribution, k.type
      from public.mike_skill_assets a
      join public.mike_skills k on k.id = a.mike_skill_id
      where k.skill_key = s[2] and a.content_hash = s[3] and a.storage_path = p_key
    loop
      v_owned := true;
      if r.active and r.distribution = 'addon' and r.type = 'assistant' then
        v_read := true;
      end if;
    end loop;
  end if;

  -- 2g. Export artifacts.
  if s[1] = 'exports' and n = 3 and s[3] ~ ('^' || c_uuid || '-') then
    for r in
      select j.status, j.payload, j.result
      from public.db_jobs j
      where j.id = left(s[3], 36)::uuid
        and j.kind = 'export.build'
        and (
          j.result ->> 'storage_path' = p_key
          -- An "Export everything" archive too large for one file is
          -- stored in parts, each named in result.parts.
          or (
            jsonb_typeof(j.result -> 'parts') = 'array'
            and exists (
              select 1 from jsonb_array_elements(j.result -> 'parts') part
              where part ->> 'storage_path' = p_key
            )
          )
        )
    loop
      v_owned := true;
      if r.status = 'done'
        and r.payload ->> 'userId' = v_me
        and s[2] = v_me
        and (
          r.payload #>> '{query,orgId}' is null
          or (
            r.payload #>> '{query,orgId}' ~ ('^' || c_uuid || '$')
            and authz.is_org_admin((r.payload #>> '{query,orgId}')::uuid)
          )
        )
      then
        v_read := true;
      end if;
    end loop;
  end if;

  if v_owned then
    return query select
      case when v_write then 'write' when v_read then 'read' else null end,
      v_delete;
    return;
  end if;

  -- 3. New objects no row owns yet.
  if s[1] in ('documents', 'converted-pdfs') and n >= 3 and s[2] = v_me then
    v_doc := null;
    if s[1] = 'documents' and s[3] ~ ('^' || c_uuid || '$') and (
      (n = 4 and s[4] ~ '^source\.[a-z0-9]{1,16}$')
      or (n = 5 and s[4] = 'versions' and s[5] ~ '^[A-Za-z0-9_-]{1,128}\.[a-z0-9]{1,16}$')
      or (n = 5 and s[4] = 'edits' and s[5] ~ '^[A-Za-z0-9_-]{1,128}\.docx$')
    ) then
      v_doc := s[3]::uuid;
    elsif s[1] = 'converted-pdfs' and n = 3 and s[3] ~ ('^' || c_uuid || '\.pdf$') then
      v_doc := left(s[3], 36)::uuid;
    elsif s[1] = 'converted-pdfs' and n = 4 and s[3] ~ ('^' || c_uuid || '$')
      and s[4] ~ '^[A-Za-z0-9_-]{1,128}\.pdf$' then
      v_doc := s[3]::uuid;
    end if;
    if v_doc is not null then
      if not exists (select 1 from public.documents d where d.id = v_doc) then
        v_write := true;
      else
        v_role := authz.document_role(v_doc);
        v_write := v_role in ('owner', 'editor');
      end if;
    end if;
  elsif s[1] = 'generated' and n = 4 and s[2] = v_me
    and s[3] ~ '^[0-9a-f]{8,64}$'
    and s[4] ~ '^generated\.[a-z0-9]{1,16}$' then
    v_write := true;
  elsif s[1] = 'playbooks' and n = 4 and s[2] = v_me
    and s[3] in ('imports', 'source-uploads')
    and s[4] ~ ('^' || c_uuid || '\.(docx|pdf)$') then
    v_write := true;
  elsif s[1] = 'playbooks' and s[2] ~ ('^' || c_uuid || '$')
    and s[3] ~ ('^' || c_uuid || '$') and (
      (n = 5 and s[4] = 'sources' and s[5] ~ ('^' || c_uuid || '\.(docx|pdf)$'))
      or (n = 4 and s[4] ~ '^source-[A-Za-z0-9_-]{1,128}\.(docx|pdf)$')
    ) then
    v_pb := s[3]::uuid;
    select p.user_id::text into v_role from public.playbooks p where p.id = v_pb;
    if v_role is null then
      v_write := s[2] = v_me;
    elsif v_role = s[2] then
      v_write := authz.storage_playbook_role(v_pb) in ('owner', 'editor');
    end if;
  elsif s[1] = 'courtlistener' and n = 5 and s[2] = 'opinions' and s[3] = 'by-cluster'
    and s[4] ~ '^[0-9]{1,18}$' and s[5] ~ '^[A-Za-z0-9_.-]{1,200}\.json$' then
    return query select 'read'::text, false;
    return;
  end if;

  return query select case when v_write then 'write' else null end, v_write;
end;
$$;

create or replace function public.delete_own_exports(
  p_actor_id uuid,
  p_org_id uuid,
  p_types text[]
)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $$
declare
  r record;
  v_keys jsonb := '[]'::jsonb;
  v_count integer := 0;
begin
  perform authz.assert_mfa_if_enrolled();
  perform authz.assert_actor(p_actor_id);
  -- The workspace rule of exportInWorkspace (application/exports/
  -- exportArtifacts.ts): a Settings export of the workspace, an audit log
  -- export of it, and any documents ZIP, which has no workspace of its own.
  for r in
    select j.id, j.status, j.result
      from public.db_jobs j
     where j.kind = 'export.build'
       and j.payload ->> 'userId' = p_actor_id::text
       and (p_types is null or j.payload ->> 'type' = any(p_types))
       and (
         j.payload ->> 'type' = 'documents-zip'
         or (j.payload ->> 'type' = 'audit-csv'
             and nullif(j.payload #>> '{query,orgId}', '') is not distinct from p_org_id::text)
         or (j.payload ->> 'type' in ('account', 'chats', 'tabular-reviews', 'projects',
                                      'library', 'playbooks', 'skills', 'memory-zip',
                                      'everything-zip')
             and nullif(j.payload ->> 'orgId', '') is not distinct from p_org_id::text)
       )
     for update
  loop
    v_count := v_count + 1;
    if r.status = 'running' then
      update public.db_jobs
         set payload = payload || jsonb_build_object('canceled', true)
       where id = r.id;
    else
      v_keys := v_keys || coalesce((
        select jsonb_agg(distinct k.key)
          from (
            select r.result ->> 'storage_path' as key
            union all
            select part ->> 'storage_path'
              from jsonb_array_elements(
                case when jsonb_typeof(r.result -> 'parts') = 'array'
                     then r.result -> 'parts' else '[]'::jsonb end
              ) part
          ) k
         where k.key is not null and k.key <> ''
      ), '[]'::jsonb);
      delete from public.db_jobs where id = r.id;
    end if;
  end loop;
  if jsonb_array_length(v_keys) > 0 then
    insert into public.db_jobs(kind, payload, max_attempts)
      values ('storage.cleanup', jsonb_build_object('keys', v_keys), 8);
  end if;
  return jsonb_build_object('deleted', v_count, 'kept', 0);
end;
$$;

revoke all on function public.delete_own_exports(uuid, uuid, text[]) from public, anon;
grant execute on function public.delete_own_exports(uuid, uuid, text[])
  to authenticated, service_role;

create or replace function public.cancel_playbook_work(
  p_actor_id uuid,
  p_run_ids uuid[],
  p_import_ids uuid[],
  p_playbook_ids uuid[] default '{}'
)
returns integer
language plpgsql
security definer
set search_path to ''
as $$
begin
  perform authz.assert_mfa_if_enrolled();
  perform authz.assert_actor(p_actor_id);
  -- Only work the caller may delete: their own runs and imports, and the
  -- runs of a playbook they own (deletePlaybook cascades to those).
  return public.cancel_db_jobs(array(
    select 'playbook.review:' || r.id::text
      from public.playbook_runs r
     where r.status = 'running'
       and (
         (r.id = any(coalesce(p_run_ids, '{}')) and r.user_id = p_actor_id)
         or (r.playbook_id = any(coalesce(p_playbook_ids, '{}'))
             and authz.playbook_role(r.playbook_id) = 'owner')
       )
    union all
    select 'playbook.import:' || i.id::text
      from public.playbook_imports i
     where i.status = 'running'
       and i.id = any(coalesce(p_import_ids, '{}'))
       and i.user_id = p_actor_id
  ));
end;
$$;

revoke all on function public.cancel_playbook_work(uuid, uuid[], uuid[], uuid[]) from public, anon;
grant execute on function public.cancel_playbook_work(uuid, uuid[], uuid[], uuid[])
  to authenticated, service_role;

drop policy if exists playbook_imports_delete_importer on public.playbook_imports;
create policy playbook_imports_delete_importer on public.playbook_imports
  for delete to authenticated
  using (user_id = (select authz.uid()));

-- Whether a Word document link has no chat left in any workspace, including
-- one the caller can no longer reach (its chats are not visible to them).
create or replace function authz.word_document_unused(p_word_document_id uuid)
returns boolean
language sql
stable
security definer
set search_path to ''
as $$
  select not exists (
    select 1 from public.word_chats c where c.word_document_id = p_word_document_id
  );
$$;

revoke all on function authz.word_document_unused(uuid) from public, anon;
grant execute on function authz.word_document_unused(uuid) to authenticated, service_role;

grant delete on public.word_documents to authenticated;

drop policy if exists word_documents_delete_unused on public.word_documents;
create policy word_documents_delete_unused on public.word_documents
  for delete to authenticated
  using (user_id = (select authz.uid()) and authz.word_document_unused(id));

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

notify pgrst, 'reload schema';
