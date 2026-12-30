-- Migration date: 2026-12-29
--
-- Settings > Privacy & Data and an organization's data purge, for an account
-- whose requests act as the account (DB_ACCESS_MODE=user).
--
--   purge_org_tabular_reviews, purge_org_projects, purge_org_library,
--   purge_org_skills   An owner purges every member's work of one kind,
--     including work private to its author and so invisible to the owner's
--     own session; a table delete would remove only what the owner can see.
--     (purge_org_chats and purge_org_playbooks are with their domains.) Each
--     deletes a bounded batch and returns its size; the caller repeats until
--     0, so no single statement holds locks across a large organization.
--   delete_own_exports   deletes the caller's export jobs of one workspace
--     that copy what a Settings delete removed, and queues their files'
--     cleanup. One still being built is marked canceled; its build removes
--     its files when it ends. db_jobs stays closed to the caller.
--   cancel_playbook_work   cancels the jobs of reviews and imports the
--     caller is about to delete: their own runs and imports, and every run
--     of a playbook they own. public.cancel_db_jobs stays service-only.
--   playbook_imports   the caller may delete their own imports.
--   word_documents   the caller may delete their own Word document link that
--     has no chat left.
--
-- Depends on 20261229_11_authz_request_identity.sql and the domain files
-- before this one. Safe to re-run: create or replace, drop-before-create,
-- and grants.

create or replace function public.purge_org_tabular_reviews(p_org_id uuid, p_actor_id uuid)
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
    raise exception 'only an organization owner can delete its tabular reviews' using errcode = '42501';
  end if;
  delete from public.tabular_reviews r
  where r.id in (
    select r2.id from public.tabular_reviews r2 where r2.org_id = p_org_id limit 200
  );
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

revoke all on function public.purge_org_tabular_reviews(uuid, uuid) from public, anon;
grant execute on function public.purge_org_tabular_reviews(uuid, uuid) to authenticated, service_role;

create or replace function public.purge_org_projects(p_org_id uuid, p_actor_id uuid)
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
    raise exception 'only an organization owner can delete its projects' using errcode = '42501';
  end if;
  delete from public.projects p
  where p.id in (
    select p2.id from public.projects p2 where p2.org_id = p_org_id limit 50
  );
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

revoke all on function public.purge_org_projects(uuid, uuid) from public, anon;
grant execute on function public.purge_org_projects(uuid, uuid) to authenticated, service_role;

grant delete on public.playbook_imports to authenticated;

drop policy if exists playbook_imports_delete_importer on public.playbook_imports;

create policy playbook_imports_delete_importer on public.playbook_imports
  for delete to authenticated
  using (user_id = (select authz.uid()));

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

notify pgrst, 'reload schema';
