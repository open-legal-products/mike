-- Migration date: 2026-12-29

-- The background job queue under user-scoped database access.
--
-- public.db_jobs stays CLOSED: `authenticated` holds no privilege on it.
-- The worker holds the secret key and acts on whatever a job row says (whose
-- account to erase, whose data to export, which storage keys to delete, which
-- document to read), so a row a signed-in user could write is a row that
-- makes the worker act as someone else.
--
-- Request paths reach the queue only through the definer functions below:
--
--   enqueue_job                     every enqueue (the secret key may queue any
--                                   kind; a signed-in user only an allowlisted
--                                   kind whose payload is validated and whose
--                                   every id is authorised for the caller)
--   live_db_job_keys                liveness by dedupe key, own jobs only
--   pending_document_cleanup_job_ids
--                                   ids of the caller's own pending cleanup
--                                   rows, for Redis delivery
--   get_export_job                  status and result of the caller's export
--   cancel_extraction_jobs          clear-cells' queue half, for one review
--                                   the caller can edit
--
-- db_jobs.requested_by records which signed-in user asked for a job (null for
-- the secret key and for direct sessions). It is server-owned: enqueue_job
-- stamps it, and its default stamps rows that triggers insert inside a user's
-- request.
--
-- Depends on 20261229_11_authz_request_identity.sql.
-- Safe to re-run.

-- ---------------------------------------------------------------------------
-- The table stays closed
-- ---------------------------------------------------------------------------

alter table public.db_jobs add column if not exists requested_by uuid;

-- Set apart from the add so existing rows keep null without a rewrite.
alter table public.db_jobs alter column requested_by set default authz.uid();

alter table public.db_jobs enable row level security;
revoke all on table public.db_jobs from public, anon, authenticated;

-- Worker-only queue functions. They are security invoker and the caller needs
-- the table, so they could not work for a user anyway; closing them keeps
-- them off the API's function list.
revoke all on function public.claim_db_jobs(integer, integer, text) from public, anon, authenticated;
revoke all on function public.claim_db_job(uuid, integer) from public, anon, authenticated;
revoke all on function public.cancel_db_jobs(text[]) from public, anon, authenticated;
revoke all on function public.document_cache_writer_active(text[]) from public, anon, authenticated;
revoke all on function public.document_text_job_failed() from public, anon, authenticated;
grant execute on function public.claim_db_jobs(integer, integer, text) to service_role;
grant execute on function public.claim_db_job(uuid, integer) to service_role;
grant execute on function public.cancel_db_jobs(text[]) to service_role;
grant execute on function public.document_cache_writer_active(text[]) to service_role;

-- ---------------------------------------------------------------------------
-- Payload validation helpers (internal: not executable by any API role)
-- ---------------------------------------------------------------------------

create or replace function authz.job_shape_error(p_message text)
returns void
language plpgsql
immutable
set search_path = ''
as $$
begin
  raise exception 'invalid job payload: %', p_message using errcode = '22023';
end;
$$;

create or replace function authz.job_denied(p_message text)
returns void
language plpgsql
immutable
set search_path = ''
as $$
begin
  raise exception 'job not allowed: %', p_message using errcode = '42501';
end;
$$;

-- Every key must be allowed, every required key present.
create or replace function authz.job_check_keys(
  p_obj jsonb,
  p_label text,
  p_allowed text[],
  p_required text[] default array[]::text[]
)
returns void
language plpgsql
immutable
set search_path = ''
as $$
declare
  k text;
begin
  if p_obj is null or jsonb_typeof(p_obj) <> 'object' then
    perform authz.job_shape_error(p_label || ' must be an object');
  end if;
  for k in select jsonb_object_keys(p_obj) loop
    if not (k = any (p_allowed)) then
      perform authz.job_shape_error(p_label || ' has unknown key ' || k);
    end if;
  end loop;
  foreach k in array p_required loop
    if not (p_obj ? k) then
      perform authz.job_shape_error(p_label || ' is missing ' || k);
    end if;
  end loop;
end;
$$;

-- A uuid field: absent or JSON null reads as null (refused when required).
create or replace function authz.job_uuid(
  p_obj jsonb,
  p_key text,
  p_required boolean default false
)
returns uuid
language plpgsql
immutable
set search_path = ''
as $$
declare
  v jsonb := p_obj -> p_key;
begin
  if v is null or jsonb_typeof(v) = 'null' then
    if p_required then
      perform authz.job_shape_error(p_key || ' is required');
    end if;
    return null;
  end if;
  if jsonb_typeof(v) <> 'string'
    or (v #>> '{}') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  then
    perform authz.job_shape_error(p_key || ' must be a uuid');
  end if;
  return (v #>> '{}')::uuid;
end;
$$;

create or replace function authz.job_text(
  p_obj jsonb,
  p_key text,
  p_required boolean default false,
  p_max_length integer default 1000
)
returns text
language plpgsql
immutable
set search_path = ''
as $$
declare
  v jsonb := p_obj -> p_key;
begin
  if v is null or jsonb_typeof(v) = 'null' then
    if p_required then
      perform authz.job_shape_error(p_key || ' is required');
    end if;
    return null;
  end if;
  if jsonb_typeof(v) <> 'string' then
    perform authz.job_shape_error(p_key || ' must be a string');
  end if;
  if length(v #>> '{}') > p_max_length then
    perform authz.job_shape_error(p_key || ' is too long');
  end if;
  return v #>> '{}';
end;
$$;

create or replace function authz.job_bool(p_obj jsonb, p_key text)
returns boolean
language plpgsql
immutable
set search_path = ''
as $$
declare
  v jsonb := p_obj -> p_key;
begin
  if v is null or jsonb_typeof(v) = 'null' then
    return null;
  end if;
  if jsonb_typeof(v) <> 'boolean' then
    perform authz.job_shape_error(p_key || ' must be a boolean');
  end if;
  return (v #>> '{}')::boolean;
end;
$$;

create or replace function authz.job_int(
  p_obj jsonb,
  p_key text,
  p_min integer,
  p_max integer
)
returns integer
language plpgsql
immutable
set search_path = ''
as $$
declare
  v jsonb := p_obj -> p_key;
begin
  if v is null or jsonb_typeof(v) = 'null' then
    return null;
  end if;
  if jsonb_typeof(v) <> 'number' or (v #>> '{}') !~ '^-?[0-9]+$' then
    perform authz.job_shape_error(p_key || ' must be an integer');
  end if;
  if (v #>> '{}')::numeric < p_min or (v #>> '{}')::numeric > p_max then
    perform authz.job_shape_error(p_key || ' is out of range');
  end if;
  return (v #>> '{}')::integer;
end;
$$;

-- The caller's confirmed address, as a payload value: null when unconfirmed.
-- A payload address reaches grant checks in the worker, so it is never the
-- value the request sent.
create or replace function authz.job_caller_email()
returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(to_jsonb(nullif(authz.email(), '')), 'null'::jsonb);
$$;

-- The payload's user must be the caller.
create or replace function authz.job_assert_caller(p_obj jsonb, p_key text)
returns uuid
language plpgsql
stable
set search_path = ''
as $$
declare
  v uuid := authz.job_uuid(p_obj, p_key, true);
begin
  if v is distinct from authz.uid() then
    perform authz.job_denied(p_key || ' is not the caller');
  end if;
  return v;
end;
$$;

-- An optional verdict helper another migration owns (authz.playbook_role is
-- added by the playbooks migration). Missing: the caller is refused.
create or replace function authz.job_optional_role(p_helper text, p_id uuid)
returns text
language plpgsql
stable
set search_path = ''
as $$
declare
  v_role text;
begin
  if to_regprocedure('authz.' || p_helper || '(uuid)') is null then
    perform authz.job_denied(p_helper || ' is not available');
  end if;
  execute format('select authz.%I($1)', p_helper) into v_role using p_id;
  return v_role;
end;
$$;

-- ---------------------------------------------------------------------------
-- Per-kind validation for signed-in callers
-- ---------------------------------------------------------------------------
--
-- Each returns the payload to store, the dedupe key the request path must
-- have computed, and the attempt budget the request path uses. They run
-- inside enqueue_job (definer), as the table owner, with authz.uid() still the
-- caller.

-- audit.chat_turn: lib/audit.ts enqueueChatTurnAudit, after a chat turn.
-- The worker fans the turn out into audit rows attributed to base.userId in
-- base.orgId, so both are bound to the caller.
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

-- export.build: application/exports/requestExport.ts startUserExport, behind
-- POST /user/exports. The worker builds an archive of payload.userId's data
-- (resolving grants with payload.userEmail) and parks it under exports/<user>/.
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

-- conversion.convert: lib/queue/conversionQueue.ts enqueueConversion, from
-- version add/copy (documents.versions.ts) and replicate_document
-- (toolDispatcher.ts). The worker downloads storagePath, writes a PDF to
-- pdfKey, sets that version's pdf_storage_path and may finalize the document.
-- storagePath is the version's own current file (checked, not trusted); the
-- PDF key can only name the caller's rendition namespace for this document.
create or replace function authz.job_conversion_convert(
  p_payload jsonb,
  out o_payload jsonb,
  out o_dedupe text,
  out o_max_attempts integer
)
language plpgsql
stable
set search_path = ''
as $$
declare
  v_doc uuid;
  v_version uuid;
  v_path text;
  v_stored_path text;
  v_pdf_key text;
  v_file_type text;
begin
  perform authz.job_check_keys(p_payload, 'payload',
    array['documentId', 'versionId', 'userId', 'storagePath', 'fileType',
          'pdfKey', 'finalizeDocumentStatus'],
    array['documentId', 'versionId', 'userId', 'storagePath', 'fileType']);
  perform authz.job_assert_caller(p_payload, 'userId');
  v_doc := authz.job_uuid(p_payload, 'documentId', true);
  v_version := authz.job_uuid(p_payload, 'versionId', true);
  v_path := authz.job_text(p_payload, 'storagePath', true, 1024);
  v_file_type := authz.job_text(p_payload, 'fileType', true, 16);
  v_pdf_key := authz.job_text(p_payload, 'pdfKey', false, 1024);
  perform authz.job_bool(p_payload, 'finalizeDocumentStatus');
  if v_file_type !~ '^[a-z0-9]+$' then
    perform authz.job_shape_error('fileType');
  end if;

  if not authz.role_at_least(authz.document_role(v_doc), 'editor') then
    perform authz.job_denied('documentId');
  end if;
  select v.storage_path into v_stored_path
    from public.document_versions v
   where v.id = v_version and v.document_id = v_doc and v.deleted_at is null;
  if v_stored_path is null then
    perform authz.job_denied('versionId');
  end if;
  if v_path is distinct from v_stored_path then
    perform authz.job_denied('storagePath is not the version''s file');
  end if;
  if v_pdf_key is not null and v_pdf_key <> 'converted-pdfs/' || authz.uid()::text || '/' || v_doc::text || '.pdf'
    and v_pdf_key !~ ('^converted-pdfs/' || authz.uid()::text || '/' || v_doc::text || '/[A-Za-z0-9_-]{1,64}\.pdf$')
  then
    perform authz.job_denied('pdfKey');
  end if;

  o_payload := p_payload || jsonb_build_object(
    'userId', authz.uid()::text,
    'documentId', v_doc::text,
    'versionId', v_version::text,
    'storagePath', v_stored_path
  );
  -- conversionJobId(versionId, storagePath)
  o_dedupe := 'convert_' || v_version::text || '_'
    || left(encode(sha256(convert_to(v_stored_path, 'UTF8')), 'hex'), 12);
  o_max_attempts := 3;
end;
$$;

-- extraction.extract: lib/queue/extractionQueue.ts enqueueExtraction, from
-- the tabular generate and regenerate-cell routes. The worker fills a row's
-- cells with payload.userId's model and API keys.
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

-- document.precompute_text: read_document (documentOps.ts) warming the text
-- cache of a legacy Office version the caller just read.
create or replace function authz.job_document_precompute_text(
  p_payload jsonb,
  out o_payload jsonb,
  out o_dedupe text,
  out o_max_attempts integer
)
language plpgsql
stable
set search_path = ''
as $$
declare
  v_version uuid;
  v_path text;
  v_doc uuid;
  v_stored_path text;
  v_file_type text;
begin
  perform authz.job_check_keys(p_payload, 'payload',
    array['versionId', 'storagePath', 'fileType'],
    array['versionId', 'storagePath', 'fileType']);
  v_version := authz.job_uuid(p_payload, 'versionId', true);
  v_path := authz.job_text(p_payload, 'storagePath', true, 1024);
  v_file_type := authz.job_text(p_payload, 'fileType', true, 16);
  if v_file_type !~ '^[a-z0-9]+$' then
    perform authz.job_shape_error('fileType');
  end if;
  select v.document_id, v.storage_path into v_doc, v_stored_path
    from public.document_versions v
   where v.id = v_version and v.deleted_at is null;
  if v_doc is null or authz.document_role(v_doc) is null then
    perform authz.job_denied('versionId');
  end if;
  if v_path is distinct from v_stored_path then
    perform authz.job_denied('storagePath is not the version''s file');
  end if;
  o_payload := p_payload || jsonb_build_object(
    'versionId', v_version::text,
    'storagePath', v_stored_path
  );
  o_dedupe := 'precompute:' || v_version::text;
  o_max_attempts := 3;
end;
$$;

-- playbook.review: playbooks.jobs.ts queuePlaybookReview, after
-- beginPlaybookReview recorded a running playbook_runs row for the caller.
-- The worker re-reads the run row; the payload adds the document text, the
-- instructions, the address grants are resolved with and the version the
-- review's edits must apply to.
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

-- playbook.import: playbooks.jobs.ts queuePlaybookImport, after
-- beginPlaybookImport recorded a running playbook_imports row for the
-- caller. Every field must equal what that row recorded; the source is
-- either a document the caller can read or the caller's own staged upload
-- (the exact shape playbooks.staging.ts mints and the worker re-checks).
create or replace function authz.job_playbook_import(
  p_payload jsonb,
  out o_payload jsonb,
  out o_dedupe text,
  out o_max_attempts integer
)
language plpgsql
stable
set search_path = ''
as $$
declare
  v_attempt uuid;
  v_row record;
  v_org uuid;
  v_replace uuid;
  v_new uuid;
  v_doc uuid;
  v_key text;
  v_target text;
  v_started text;
begin
  perform authz.job_check_keys(p_payload, 'payload',
    array['attemptId', 'userId', 'userEmail', 'filename', 'name', 'model',
          'orgId', 'replacePlaybookId', 'targetUpdatedAt', 'newPlaybookId',
          'startedAt', 'storageKey', 'documentId'],
    array['attemptId', 'userId', 'filename', 'model', 'newPlaybookId', 'startedAt']);
  perform authz.job_assert_caller(p_payload, 'userId');
  v_attempt := authz.job_uuid(p_payload, 'attemptId', true);
  v_org := authz.job_uuid(p_payload, 'orgId');
  v_replace := authz.job_uuid(p_payload, 'replacePlaybookId');
  v_new := authz.job_uuid(p_payload, 'newPlaybookId', true);
  v_doc := authz.job_uuid(p_payload, 'documentId');
  v_key := authz.job_text(p_payload, 'storageKey', false, 1024);
  v_target := authz.job_text(p_payload, 'targetUpdatedAt', false, 64);
  v_started := authz.job_text(p_payload, 'startedAt', true, 64);
  perform authz.job_text(p_payload, 'userEmail', false, 320);
  perform authz.job_text(p_payload, 'filename', true, 1024);
  perform authz.job_text(p_payload, 'name', false, 1024);
  perform authz.job_text(p_payload, 'model', true, 200);
  if (v_doc is null) = (v_key is null) then
    perform authz.job_shape_error('exactly one of documentId and storageKey is required');
  end if;

  select i.* into v_row from public.playbook_imports i where i.id = v_attempt;
  if v_row.id is null or v_row.user_id is distinct from authz.uid() or v_row.status <> 'running' then
    perform authz.job_denied('attemptId');
  end if;
  begin
    if v_row.filename is distinct from p_payload ->> 'filename'
      or v_row.requested_name is distinct from p_payload ->> 'name'
      or v_row.model is distinct from p_payload ->> 'model'
      or v_row.org_id is distinct from v_org
      or v_row.playbook_id is distinct from v_replace
      or v_row.target_updated_at is distinct from v_target::timestamptz
      or v_row.started_at is distinct from v_started::timestamptz
    then
      perform authz.job_denied('payload does not match the recorded import');
    end if;
  exception when invalid_datetime_format or datetime_field_overflow then
    perform authz.job_shape_error('timestamps');
  end;
  if v_org is not null and authz.org_role(v_org) is null then
    perform authz.job_denied('orgId');
  end if;
  if v_replace is not null
    and not authz.role_at_least(authz.job_optional_role('playbook_role', v_replace), 'editor') then
    perform authz.job_denied('replacePlaybookId');
  end if;
  -- A compile writes the new playbook under this id: it must be new.
  if exists (select 1 from public.playbooks p where p.id = v_new) then
    perform authz.job_denied('newPlaybookId');
  end if;
  if v_doc is not null and authz.document_role(v_doc) is null then
    perform authz.job_denied('documentId');
  end if;
  if v_key is not null and v_key !~ (
    '^playbooks/' || authz.uid()::text
    || '/imports/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(docx|pdf)$'
  ) then
    perform authz.job_denied('storageKey is not the caller''s staged upload');
  end if;

  o_payload := p_payload || jsonb_build_object(
    'userId', authz.uid()::text,
    'attemptId', v_attempt::text,
    'newPlaybookId', v_new::text,
    'userEmail', authz.job_caller_email()
  );
  o_dedupe := 'playbook.import:' || v_attempt::text;
  o_max_attempts := 3;
end;
$$;

revoke all on function
  authz.job_shape_error(text),
  authz.job_denied(text),
  authz.job_check_keys(jsonb, text, text[], text[]),
  authz.job_uuid(jsonb, text, boolean),
  authz.job_text(jsonb, text, boolean, integer),
  authz.job_bool(jsonb, text),
  authz.job_int(jsonb, text, integer, integer),
  authz.job_caller_email(),
  authz.job_assert_caller(jsonb, text),
  authz.job_optional_role(text, uuid),
  authz.job_audit_chat_turn(jsonb),
  authz.job_export_build(jsonb),
  authz.job_conversion_convert(jsonb),
  authz.job_extraction_extract(jsonb),
  authz.job_document_precompute_text(jsonb),
  authz.job_playbook_review(jsonb),
  authz.job_playbook_import(jsonb)
from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- enqueue_job
-- ---------------------------------------------------------------------------

-- Queue one job; the API's only way to write db_jobs. Returns the job id and
-- whether an equal live job (same dedupe key, pending or running) already
-- existed, in which case that job's id is returned (null if it finished in
-- the meantime): exactly what enqueueDbJob reported when it inserted itself.
create or replace function public.enqueue_job(
  p_kind text,
  p_payload jsonb,
  p_dedupe_key text default null,
  p_max_attempts integer default null,
  p_run_at timestamptz default null
)
returns table (job_id uuid, deduped boolean)
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_payload jsonb := p_payload;
  v_dedupe text := p_dedupe_key;
  v_max integer := p_max_attempts;
  v_requester uuid := null;
  v_id uuid;
  v_check record;
begin
  if p_kind is null or p_kind = '' then
    raise exception 'job kind is required' using errcode = '22023';
  end if;
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception 'job payload must be an object' using errcode = '22023';
  end if;

  if not authz.is_trusted_caller() then
    if authz.request_role() <> 'authenticated' or authz.uid() is null then
      raise exception 'job not allowed' using errcode = '42501';
    end if;
    if octet_length(p_payload::text) > 64 * 1024 * 1024 then
      raise exception 'job payload is too large' using errcode = '22023';
    end if;
    -- Only kinds request paths really enqueue. Storage cleanup, account
    -- erasure, token refresh, text indexing and memory curation are queued by
    -- the worker or by their own domain's definer functions from rows.
    case p_kind
      when 'audit.chat_turn' then
        select * into v_check from authz.job_audit_chat_turn(p_payload);
      when 'export.build' then
        select * into v_check from authz.job_export_build(p_payload);
      when 'conversion.convert' then
        select * into v_check from authz.job_conversion_convert(p_payload);
      when 'extraction.extract' then
        select * into v_check from authz.job_extraction_extract(p_payload);
      when 'document.precompute_text' then
        select * into v_check from authz.job_document_precompute_text(p_payload);
      when 'playbook.review' then
        select * into v_check from authz.job_playbook_review(p_payload);
      when 'playbook.import' then
        select * into v_check from authz.job_playbook_import(p_payload);
      else
        raise exception 'job kind % cannot be queued by a user request', p_kind
          using errcode = '42501';
    end case;
    -- The dedupe key decides which live job a later request collapses into,
    -- so it must be the one this payload implies, never a chosen one.
    if p_dedupe_key is distinct from v_check.o_dedupe then
      raise exception 'job dedupe key does not match its payload' using errcode = '42501';
    end if;
    if p_max_attempts is not null and p_max_attempts is distinct from v_check.o_max_attempts then
      raise exception 'job attempt budget is fixed for this kind' using errcode = '22023';
    end if;
    if p_run_at is not null then
      raise exception 'a user request cannot schedule a job' using errcode = '22023';
    end if;
    v_payload := v_check.o_payload;
    v_dedupe := v_check.o_dedupe;
    v_max := v_check.o_max_attempts;
    v_requester := authz.uid();
  elsif p_max_attempts is not null and p_max_attempts < 1 then
    raise exception 'max_attempts must be at least 1' using errcode = '22023';
  end if;

  insert into public.db_jobs (kind, payload, dedupe_key, max_attempts, run_at, requested_by)
  values (p_kind, v_payload, v_dedupe, coalesce(v_max, 5), coalesce(p_run_at, now()), v_requester)
  on conflict (dedupe_key) where dedupe_key is not null and status in ('pending', 'running')
  do nothing
  returning id into v_id;

  if v_id is not null then
    return query select v_id, false;
    return;
  end if;
  select j.id into v_id
    from public.db_jobs j
   where j.dedupe_key = v_dedupe
     and j.status in ('pending', 'running')
   limit 1;
  return query select v_id, true;
end;
$$;

revoke all on function public.enqueue_job(text, jsonb, text, integer, timestamptz) from public, anon;
grant execute on function public.enqueue_job(text, jsonb, text, integer, timestamptz)
  to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- What a request may learn about jobs
-- ---------------------------------------------------------------------------

-- A job the caller asked for. Rows queued before requested_by existed are
-- recognised by the payload's user, which enqueue_job binds to the caller.
create or replace function authz.job_is_callers(p_requested_by uuid, p_payload jsonb)
returns boolean
language sql
stable
set search_path = ''
as $$
  select authz.uid() is not null and (
    p_requested_by = authz.uid()
    or (p_requested_by is null and p_payload ->> 'userId' = authz.uid()::text)
  );
$$;

revoke all on function authz.job_is_callers(uuid, jsonb) from public, anon, authenticated, service_role;

-- Which of these dedupe keys have a pending or running job. The secret key
-- learns about every job (the worker's stale-work sweeps); a signed-in user
-- only about jobs they asked for (playbook history's interrupted check).
create or replace function public.live_db_job_keys(p_dedupe_keys text[])
returns setof text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_trusted boolean := authz.is_trusted_caller();
begin
  if not v_trusted and (authz.request_role() <> 'authenticated' or authz.uid() is null) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if not v_trusted and cardinality(p_dedupe_keys) > 1000 then
    raise exception 'too many keys' using errcode = '22023';
  end if;
  return query
    select distinct j.dedupe_key
      from public.db_jobs j
     where j.dedupe_key = any (p_dedupe_keys)
       and j.status in ('pending', 'running')
       and (v_trusted or authz.job_is_callers(j.requested_by, j.payload));
end;
$$;

revoke all on function public.live_db_job_keys(text[]) from public, anon;
grant execute on function public.live_db_job_keys(text[]) to authenticated, service_role;

-- Pending document.cleanup rows to hand to Redis after a delete. The trigger
-- that wrote them ran inside the caller's request, so requested_by is the
-- caller; a user is given only those.
create or replace function public.pending_document_cleanup_job_ids(p_limit integer default 5)
returns setof uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_trusted boolean := authz.is_trusted_caller();
begin
  if not v_trusted and (authz.request_role() <> 'authenticated' or authz.uid() is null) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  return query
    select j.id
      from public.db_jobs j
     where j.kind = 'document.cleanup'
       and j.status = 'pending'
       and (v_trusted or j.requested_by = authz.uid())
     order by j.run_at
     limit least(greatest(coalesce(p_limit, 5), 1), 50);
end;
$$;

revoke all on function public.pending_document_cleanup_job_ids(integer) from public, anon;
grant execute on function public.pending_document_cleanup_job_ids(integer) to authenticated, service_role;

-- One export job of p_user_id's (GET /user/exports/:id and its download).
-- A foreign or unknown id returns nothing, as before. An organization audit
-- export also needs the caller to administer the organization now.
create or replace function public.get_export_job(p_job_id uuid, p_user_id uuid)
returns table (job_id uuid, status text, result jsonb, audit_org_id uuid)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_trusted boolean := authz.is_trusted_caller();
begin
  perform authz.assert_actor(p_user_id);
  return query
    select j.id, j.status, j.result,
           case
             when (j.payload #>> '{query,orgId}') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
             then (j.payload #>> '{query,orgId}')::uuid
           end as org
      from public.db_jobs j
     where j.id = p_job_id
       and j.kind = 'export.build'
       and j.payload ->> 'userId' = p_user_id::text
       and (v_trusted or j.requested_by is null or j.requested_by = authz.uid())
       and (
         v_trusted
         or (j.payload #>> '{query,orgId}') is null
         or authz.is_org_admin((j.payload #>> '{query,orgId}')::uuid)
       );
end;
$$;

revoke all on function public.get_export_job(uuid, uuid) from public, anon;
grant execute on function public.get_export_job(uuid, uuid) to authenticated, service_role;

-- clear-cells' queue half (removeQueuedExtractionJobs): pending extraction
-- jobs of one review are removed and running ones are marked canceled, which
-- their next attempt honours. Only that review's extraction jobs are touched,
-- and a user must be able to edit the review.
create or replace function public.cancel_extraction_jobs(p_review_id uuid, p_dedupe_keys text[])
returns integer
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_deleted integer;
  v_marked integer;
begin
  if not authz.is_trusted_caller()
    and not authz.role_at_least(authz.review_role(p_review_id), 'editor') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  delete from public.db_jobs j
   where j.dedupe_key = any (p_dedupe_keys)
     and j.kind = 'extraction.extract'
     and j.payload ->> 'reviewId' = p_review_id::text
     and j.status = 'pending';
  get diagnostics v_deleted = row_count;
  update public.db_jobs j
     set payload = j.payload || jsonb_build_object('canceled', true)
   where j.dedupe_key = any (p_dedupe_keys)
     and j.kind = 'extraction.extract'
     and j.payload ->> 'reviewId' = p_review_id::text
     and j.status = 'running';
  get diagnostics v_marked = row_count;
  return v_deleted + v_marked;
end;
$$;

revoke all on function public.cancel_extraction_jobs(uuid, text[]) from public, anon;
grant execute on function public.cancel_extraction_jobs(uuid, text[]) to authenticated, service_role;

notify pgrst, 'reload schema';
