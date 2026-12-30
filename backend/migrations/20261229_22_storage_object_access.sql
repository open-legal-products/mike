-- Migration date: 2026-12-29
--
-- Who may do what with a stored object, for the storage broker.
--
-- The storage broker (backend/src/storageBroker.ts) holds the bucket keys.
-- Before every operation it asks, as the signed-in user (publishable key, the
-- user's token, the gate header), what that user may do with one object key:
--
--   public.storage_object_access(key)       'write' | 'read' | null
--   public.storage_objects_access(keys[])   the same for many keys (listings)
--   public.storage_object_deletable(key)    boolean
--
-- The answer comes from the row that owns the key, through the same verdict
-- helpers the row policies use (authz.document_role, the playbook role), so a
-- file and its row cannot disagree. A key no row owns is allowed only in the
-- exact forms the backend builds for a new object, inside the caller's own
-- namespace (or a document or playbook the caller may edit). Every other key
-- is refused.
--
-- Rules, in order:
--   1. The key must be well formed: 1..1024 characters, no control character
--      or backslash, no empty, "." or ".." segment.
--   2. Owned keys. If any row owns the key, the row decides and nothing else:
--        document_versions.storage_path / pdf_storage_path (live version):
--          read for any role on the document; never write (versions are
--          immutable: every rewrite uploads a fresh key and swaps the column).
--        document_versions of the document the key names, soft-deleted:
--          owned, grants nothing.
--        extracted-text/<version id>.txt: read for any role on the version's
--          document; written only by the worker.
--        upload_session_files.staging_storage_path: the session's creator
--          reads; writes while the file awaits upload and the session is
--          open; may delete.
--        upload_session_files.sealed_storage_path: the creator reads; writes
--          while the file is being sealed ('verifying'); may delete.
--        playbooks.source_storage_key, playbook_sources.storage_key: read for
--          any role on the playbook (authz.playbook_role; refused while that
--          helper does not exist).
--        mike_skill_assets.storage_path: read for every signed-in user when
--          the catalog add-on is active (the add-on routes serve them to all).
--        db_jobs export artifacts (exports/<user>/<job id>-<name>): read by
--          the user who requested the finished export (an organisation audit
--          export also needs admin rights in that organisation).
--   3. New objects (no owning row), written by the API for the caller:
--        documents/<me>/<doc>/source.<ext> | versions/<slug>.<ext> |
--          edits/<name>.docx, converted-pdfs/<me>/<doc>.pdf |
--          converted-pdfs/<me>/<doc>/<slug>.pdf:
--          write when the document does not exist yet, or the caller is its
--          owner or editor.
--        generated/<me>/<hex>/generated.<ext>: write.
--        playbooks/<me>/imports/<uuid>.(docx|pdf),
--        playbooks/<me>/source-uploads/<uuid>.(docx|pdf): write.
--        playbooks/<owner>/<playbook>/sources/<uuid>.(docx|pdf),
--        playbooks/<owner>/<playbook>/source-<id>.(docx|pdf): write when
--          <owner> is the playbook's creator and the caller its owner or
--          editor, or, with no such playbook yet, when <owner> is the caller.
--      A new object the caller may write, the caller may also delete
--      (rollback of a failed operation).
--   4. courtlistener/opinions/by-cluster/<n>/<name>.json: public court
--      opinions; read for every signed-in user.
--   5. Anything else: refused.

create or replace function authz.storage_key_is_well_formed(p_key text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_key is not null
    and length(p_key) between 1 and 1024
    and p_key !~ '[[:cntrl:]\\]'
    and not exists (
      select 1
      from unnest(string_to_array(p_key, '/')) as segment
      where segment in ('', '.', '..')
    );
$$;

-- The caller's role on a playbook. authz.playbook_role is written by the
-- playbooks migration; until it exists every playbook object is refused.
create or replace function authz.storage_playbook_role(p_playbook_id uuid)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_role text;
begin
  if to_regprocedure('authz.playbook_role(uuid)') is null then
    return null;
  end if;
  execute 'select authz.playbook_role($1)' into v_role using p_playbook_id;
  return v_role;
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

create or replace function public.storage_object_access(p_key text)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select v.access from authz.storage_object_verdict(p_key) v;
$$;

create or replace function public.storage_object_deletable(p_key text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((select v.deletable from authz.storage_object_verdict(p_key) v), false);
$$;

create or replace function public.storage_objects_access(p_keys text[])
returns table (key text, access text)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if cardinality(p_keys) > 1000 then
    raise exception 'at most 1000 keys per call' using errcode = '22023';
  end if;
  return query
    select k.key, v.access
    from unnest(p_keys) as k(key)
    cross join lateral authz.storage_object_verdict(k.key) v;
end;
$$;

revoke all on function authz.storage_key_is_well_formed(text) from public, anon, authenticated;
revoke all on function authz.storage_playbook_role(uuid) from public, anon, authenticated;
revoke all on function authz.storage_object_verdict(text) from public, anon, authenticated;

revoke all on function public.storage_object_access(text) from public, anon;
revoke all on function public.storage_object_deletable(text) from public, anon;
revoke all on function public.storage_objects_access(text[]) from public, anon;
grant execute on function public.storage_object_access(text) to authenticated, service_role;
grant execute on function public.storage_object_deletable(text) to authenticated, service_role;
grant execute on function public.storage_objects_access(text[]) to authenticated, service_role;

notify pgrst, 'reload schema';
