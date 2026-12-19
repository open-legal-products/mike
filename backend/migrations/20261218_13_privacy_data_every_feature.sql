-- Migration date: 2026-12-18
--
-- Settings > Privacy & Data exports and deletes every feature's data
-- (port of open-legal-products/mike#1091). For an account whose requests
-- act as the account (user-db-access), three things the backend now does
-- were refused or silently did nothing:
--
--   authz.job_export_build   knew only the account, chats, tabular-reviews
--     and memory-zip workspace exports, so enqueue_job refused the new
--     projects, library, playbooks and skills exports. They are workspace
--     exports like the others: the same member check, and the same dedupe
--     key, export:<user>:<type>:<organization or personal>, which
--     requestExport.ts sends.
--   playbook_imports         had no delete grant or policy, so DELETE
--     /user/playbooks (and /user/data) failed on its finished imports. The
--     caller may now delete their own attempts that are not running, as
--     the secret-key path does.
--   purge_org_library, purge_org_skills   the owner-only purges of the new
--     organization kinds (DELETE /orgs/:id/data/library and /skills), which
--     reach every member's work, like purge_org_projects (20261216_22).
--     Each deletes a bounded batch and returns its size; the caller repeats
--     until 0.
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
                'playbooks', 'skills', 'memory-zip') then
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

grant delete on public.playbook_imports to authenticated;

drop policy if exists playbook_imports_delete_importer on public.playbook_imports;
create policy playbook_imports_delete_importer on public.playbook_imports
  for delete to authenticated
  using (user_id = (select authz.uid()) and status <> 'running');

-- The organization's library: every member's files and templates outside
-- any project and skill, then, once none is left, its folders (a folder
-- delete cascades to the folders inside it).
create or replace function public.purge_org_library(p_org_id uuid, p_actor_id uuid)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  perform authz.assert_mfa_if_enrolled();
  perform authz.assert_actor(p_actor_id);
  if not authz.is_trusted_caller() and not authz.is_org_owner(p_org_id) then
    raise exception 'only an organization owner can delete its library' using errcode = '42501';
  end if;
  delete from public.documents d
  where d.id in (
    select d2.id from public.documents d2
    where d2.org_id = p_org_id
      and d2.project_id is null
      and d2.skill_id is null
      and d2.library_kind in ('file', 'template')
    limit 200
  );
  get diagnostics v_count = row_count;
  if v_count > 0 then
    return v_count;
  end if;
  delete from public.library_folders f where f.org_id = p_org_id;
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

revoke all on function public.purge_org_library(uuid, uuid) from public, anon;
grant execute on function public.purge_org_library(uuid, uuid) to authenticated, service_role;

-- Every skill the organization owns; its asset documents, shares, quick
-- actions and installations cascade with it.
create or replace function public.purge_org_skills(p_org_id uuid, p_actor_id uuid)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  perform authz.assert_mfa_if_enrolled();
  perform authz.assert_actor(p_actor_id);
  if not authz.is_trusted_caller() and not authz.is_org_owner(p_org_id) then
    raise exception 'only an organization owner can delete its skills' using errcode = '42501';
  end if;
  delete from public.skills s
  where s.id in (
    select s2.id from public.skills s2 where s2.org_id = p_org_id limit 50
  );
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

revoke all on function public.purge_org_skills(uuid, uuid) from public, anon;
grant execute on function public.purge_org_skills(uuid, uuid) to authenticated, service_role;

notify pgrst, 'reload schema';
