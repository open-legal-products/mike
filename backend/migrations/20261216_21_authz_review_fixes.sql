-- Migration date: 2026-12-16
--
-- Fixes from the adversarial review of 20261216_01 to _20. Each function
-- below is its earlier definition with the marked change; nothing else in it
-- differs.
--
--   1. Background jobs must not do for a user what the database refuses them
--      directly: extraction only on rows the caller may edit (a row is
--      hidden when the caller cannot read one of its source documents), a
--      playbook review that writes a new version only for an editor of the
--      document, and chat-turn audit events held to record_audit_event's
--      own limits.
--   2. The second-factor check the backend applies to destructive and
--      key-changing routes (requireMfaIfEnrolled) is applied by the
--      functions those routes call, so it binds a session that never passes
--      through the backend.
--   3. Organization audit events: an invitation lets its holder record only
--      the answer to it, and events about administration are recorded only
--      by an owner or admin.
--   4. The anonymous role has no use for schema authz.
--
-- Safe to re-run.

-- ---------------------------------------------------------------------------
-- 1. Job validators
-- ---------------------------------------------------------------------------
create or replace function authz.job_extraction_extract(p_payload jsonb, out o_payload jsonb, out o_dedupe text, out o_max_attempts integer)
 returns record
 language plpgsql
 stable
 set search_path to ''
as $$
declare
  v_review uuid;
  v_row uuid;
  v_generation uuid;
  v_column integer;
  v_active uuid;
begin
  perform authz.job_check_keys(p_payload, 'payload',
    array['reviewId', 'userId', 'rowId', 'generationId', 'columnIndex'],
    array['reviewId', 'userId', 'rowId']);
  perform authz.job_assert_caller(p_payload, 'userId');
  v_review := authz.job_uuid(p_payload, 'reviewId', true);
  v_row := authz.job_uuid(p_payload, 'rowId', true);
  v_generation := authz.job_uuid(p_payload, 'generationId');
  v_column := authz.job_int(p_payload, 'columnIndex', 0, 100000);

  if not authz.role_at_least(authz.review_role(v_review), 'editor') then
    perform authz.job_denied('reviewId');
  end if;
  -- The row must be one the caller may edit: the worker reads its source
  -- documents and writes its cells with the secret key.
  if not exists (
    select 1 from public.tabular_review_rows r
     where r.id = v_row and r.review_id = v_review
       and r.id in (select authz.editable_review_row_ids())
  ) then
    perform authz.job_denied('rowId');
  end if;
  if v_generation is not null then
    select r.active_generation_id into v_active
      from public.tabular_reviews r where r.id = v_review;
    if v_active is distinct from v_generation then
      perform authz.job_denied('generationId is not the review''s active generation');
    end if;
  end if;

  o_payload := p_payload || jsonb_build_object(
    'userId', authz.uid()::text,
    'reviewId', v_review::text,
    'rowId', v_row::text
  );
  if v_generation is not null then
    o_payload := o_payload || jsonb_build_object('generationId', v_generation::text);
  end if;
  -- extractionJobId(reviewId, rowId, columnIndex, generationId)
  o_dedupe := 'extract_' || v_review::text || '_' || v_row::text
    || case
         when v_column is not null then '_' || v_column::text
         when v_generation is not null then '_' || v_generation::text
         else ''
       end;
  o_max_attempts := 3;
end;
$$;

create or replace function authz.job_playbook_review(p_payload jsonb, out o_payload jsonb, out o_dedupe text, out o_max_attempts integer)
 returns record
 language plpgsql
 stable
 set search_path to ''
as $$
declare
  v_run uuid;
  v_run_row record;
  v_expected jsonb := p_payload -> 'expectedVersion';
  v_version uuid;
  v_path text;
begin
  perform authz.job_check_keys(p_payload, 'payload',
    array['runId', 'userId', 'documentText', 'instructions', 'userEmail', 'expectedVersion'],
    array['runId', 'userId', 'documentText']);
  perform authz.job_assert_caller(p_payload, 'userId');
  v_run := authz.job_uuid(p_payload, 'runId', true);
  perform authz.job_text(p_payload, 'documentText', true, 50 * 1024 * 1024);
  perform authz.job_text(p_payload, 'instructions', false, 100000);
  perform authz.job_text(p_payload, 'userEmail', false, 320);

  select r.id, r.user_id, r.status, r.playbook_id, r.document_id into v_run_row
    from public.playbook_runs r where r.id = v_run;
  if v_run_row.id is null or v_run_row.user_id is distinct from authz.uid()
    or v_run_row.status <> 'running' then
    perform authz.job_denied('runId');
  end if;
  if authz.job_optional_role('playbook_role', v_run_row.playbook_id) is null then
    perform authz.job_denied('playbook');
  end if;
  if v_run_row.document_id is not null and authz.document_role(v_run_row.document_id) is null then
    perform authz.job_denied('document');
  end if;

  o_payload := p_payload || jsonb_build_object(
    'userId', authz.uid()::text,
    'runId', v_run::text,
    'userEmail', authz.job_caller_email()
  );
  if v_expected is not null and jsonb_typeof(v_expected) <> 'null' then
    perform authz.job_check_keys(v_expected, 'expectedVersion', array['id', 'storagePath'], array['id', 'storagePath']);
    v_version := authz.job_uuid(v_expected, 'id', true);
    v_path := authz.job_text(v_expected, 'storagePath', true, 1024);
    -- An expected version means the review writes a new one.
    if not authz.role_at_least(authz.document_role(v_run_row.document_id), 'editor') then
      perform authz.job_denied('document is not editable');
    end if;
    if v_run_row.document_id is null or not exists (
      select 1 from public.document_versions v
       where v.id = v_version
         and v.document_id = v_run_row.document_id
         and v.storage_path = v_path
         and v.deleted_at is null
    ) then
      perform authz.job_denied('expectedVersion is not a version of the run''s document');
    end if;
    o_payload := o_payload || jsonb_build_object(
      'expectedVersion', jsonb_build_object('id', v_version::text, 'storagePath', v_path));
  end if;
  o_dedupe := 'playbook.review:' || v_run::text;
  o_max_attempts := 3;
end;
$$;

create or replace function authz.job_audit_chat_turn(p_payload jsonb, out o_payload jsonb, out o_dedupe text, out o_max_attempts integer)
 returns record
 language plpgsql
 stable
 set search_path to ''
as $$
declare
  v_base jsonb := p_payload -> 'base';
  v_events jsonb := p_payload -> 'events';
  v_org uuid;
  v_chat uuid;
  v_project uuid;
  v_status text;
  v_surface text;
  v_event jsonb;
  v_document text;
begin
  perform authz.job_check_keys(p_payload, 'payload', array['base', 'events'], array['base']);
  perform authz.job_check_keys(
    v_base, 'base',
    array['userId', 'orgId', 'userEmail', 'chatId', 'projectId', 'title',
          'model', 'status', 'flags', 'surface'],
    array['userId']
  );
  perform authz.job_assert_caller(v_base, 'userId');
  v_org := authz.job_uuid(v_base, 'orgId');
  v_chat := authz.job_uuid(v_base, 'chatId');
  v_project := authz.job_uuid(v_base, 'projectId');
  perform authz.job_text(v_base, 'userEmail', false, 320);
  perform authz.job_text(v_base, 'title', false, 1000);
  perform authz.job_text(v_base, 'model', false, 200);
  v_surface := authz.job_text(v_base, 'surface', false, 64);
  -- The limits record_audit_event applies to an event recorded directly.
  if v_surface is not null and v_surface !~ '^[a-z][a-z0-9_]{0,49}$' then
    perform authz.job_shape_error('base.surface is not a surface name');
  end if;
  if v_base ? 'flags' and octet_length((v_base -> 'flags')::text) > 16384 then
    perform authz.job_shape_error('base.flags is too large');
  end if;
  v_status := authz.job_text(v_base, 'status', false, 20);
  if v_status is not null and v_status not in ('completed', 'cancelled', 'failed') then
    perform authz.job_shape_error('base.status is not a turn status');
  end if;
  if v_base ? 'flags' and jsonb_typeof(v_base -> 'flags') not in ('object', 'null') then
    perform authz.job_shape_error('base.flags must be an object');
  end if;
  if v_events is not null and jsonb_typeof(v_events) not in ('array', 'null') then
    perform authz.job_shape_error('events must be an array');
  end if;
  if jsonb_typeof(v_events) = 'array' and jsonb_array_length(v_events) > 1000 then
    perform authz.job_shape_error('events has too many entries');
  end if;
  if octet_length(p_payload::text) > 2 * 1024 * 1024 then
    perform authz.job_shape_error('payload is too large');
  end if;

  if v_org is not null and authz.org_role(v_org) is null then
    perform authz.job_denied('base.orgId');
  end if;
  if v_chat is not null and authz.chat_role(v_chat) is null then
    perform authz.job_denied('base.chatId');
  end if;
  if v_project is not null and authz.project_role(v_project) is null then
    perform authz.job_denied('base.projectId');
  end if;

  if jsonb_typeof(v_events) = 'array' then
    for v_event in select e from jsonb_array_elements(v_events) e loop
      if jsonb_typeof(v_event) <> 'object' then
        perform authz.job_shape_error('events entries must be objects');
      end if;
      v_document := v_event ->> 'document_id';
      if v_document is not null then
        if v_document !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
          perform authz.job_shape_error('events document_id must be a uuid');
        end if;
        if exists (select 1 from public.documents d where d.id = v_document::uuid)
           and authz.document_role(v_document::uuid) is null then
          perform authz.job_denied('events document_id');
        end if;
      end if;
    end loop;
  end if;

  v_base := v_base
    || jsonb_build_object('userId', authz.uid()::text, 'userEmail', authz.job_caller_email());
  if v_org is not null then v_base := v_base || jsonb_build_object('orgId', v_org::text); end if;
  if v_chat is not null then v_base := v_base || jsonb_build_object('chatId', v_chat::text); end if;
  if v_project is not null then v_base := v_base || jsonb_build_object('projectId', v_project::text); end if;
  o_payload := jsonb_set(p_payload, '{base}', v_base);
  o_dedupe := null;
  o_max_attempts := null;
end;
$$;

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
  if v_type in ('account', 'chats', 'tabular-reviews', 'memory-zip') then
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

-- ---------------------------------------------------------------------------
-- 2. Second-factor check in the functions behind step-up routes
-- ---------------------------------------------------------------------------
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

create or replace function public.purge_org_chats(p_org_id uuid, p_actor_id uuid)
 returns integer
 language plpgsql
 security definer
 set search_path to ''
as $$
declare
  v_count integer;
begin
  perform authz.assert_mfa_if_enrolled();
  perform authz.assert_actor(p_actor_id);
  if not authz.is_trusted_caller() and not authz.is_org_owner(p_org_id) then
    raise exception 'only an organization owner can delete its chats' using errcode = '42501';
  end if;
  delete from public.chats c
  where c.org_id = p_org_id
     or c.project_id in (select p.id from public.projects p where p.org_id = p_org_id);
  get diagnostics v_count = row_count;
  return v_count;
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
  delete from public.playbooks where org_id = p_org_id;
  get diagnostics v_deleted = row_count;
  delete from public.playbook_imports where org_id = p_org_id and status <> 'running';
  return v_deleted;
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

-- ---------------------------------------------------------------------------
-- 3. Organization audit events
-- ---------------------------------------------------------------------------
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

-- ---------------------------------------------------------------------------
-- 4. Schema authz is not for the anonymous role
-- ---------------------------------------------------------------------------
revoke usage on schema authz from anon;

notify pgrst, 'reload schema';
