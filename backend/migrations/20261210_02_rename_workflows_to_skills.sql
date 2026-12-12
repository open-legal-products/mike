-- Migration date: 2026-12-10
-- Workflows are now called skills.
--
-- Renames the workflow tables, columns, constraints, indexes, triggers and
-- functions to their skill names, converts the stored values that named the
-- old concept, and re-creates every function that read a renamed table or
-- column. backend/schema.sql carries the same final shape for fresh installs.
--
-- Apply this together with the backend release that reads the new names: the
-- previous release cannot find its tables once this has run. A second run
-- finds nothing left to rename and re-creates the same functions.
--
-- Not renamed, because they name things outside this database: object-storage
-- keys under `workflow-references/` and `mike-workflows/`, and the
-- Open-Legal-Products/mike-workflows repository the catalog is imported from.

-- Tables.
alter table if exists public.workflows rename to skills;
alter table if exists public.hidden_workflows rename to hidden_skills;
alter table if exists public.workflow_shares rename to skill_shares;
alter table if exists public.workflow_org_access_overrides rename to skill_org_access_overrides;
alter table if exists public.default_workflow_installations rename to default_skill_installations;
alter table if exists public.mike_workflows rename to mike_skills;
alter table if exists public.mike_workflow_assets rename to mike_skill_assets;
alter table if exists public.workflow_addons rename to skill_addons;
alter table if exists public.workflow_open_source_submissions rename to skill_open_source_submissions;

-- Columns.
do $$
declare
  item record;
begin
  for item in
    select * from (values
      ('chat_messages', 'workflow', 'skill'),
      ('word_chat_messages', 'workflow', 'skill'),
      ('default_skill_installations', 'workflow_id', 'skill_id'),
      ('documents', 'workflow_id', 'skill_id'),
      ('hidden_skills', 'workflow_id', 'skill_id'),
      ('mike_skill_assets', 'mike_workflow_id', 'mike_skill_id'),
      ('mike_skills', 'workflow_key', 'skill_key'),
      ('quick_actions', 'workflow_id', 'skill_id'),
      ('skill_open_source_submissions', 'workflow_id', 'skill_id'),
      ('skill_org_access_overrides', 'workflow_id', 'skill_id'),
      ('skill_shares', 'workflow_id', 'skill_id'),
      ('tabular_reviews', 'workflow_id', 'skill_id')
    ) as renames(table_name, old_name, new_name)
  loop
    if exists (
      select 1 from information_schema.columns
      where table_schema = 'public' and table_name = item.table_name
        and column_name = item.old_name
    ) then
      execute format('alter table public.%I rename column %I to %I',
        item.table_name, item.old_name, item.new_name);
    end if;
  end loop;
end $$;

-- Constraints, indexes and triggers on those tables. Their names are read
-- from the catalog instead of listed, so a database whose generated names
-- differ from a fresh install's is renamed all the same.
do $$
declare
  renamed_tables constant text[] := array[
    'skills', 'hidden_skills', 'skill_shares', 'skill_org_access_overrides',
    'default_skill_installations', 'mike_skills', 'mike_skill_assets',
    'skill_addons', 'skill_open_source_submissions',
    'documents', 'quick_actions', 'tabular_reviews'
  ];
  item record;
begin
  -- Constraints first: renaming one also renames the index behind it.
  for item in
    select c.relname as table_name, con.conname as old_name
    from pg_constraint con
    join pg_class c on c.oid = con.conrelid
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relname = any(renamed_tables)
      and con.conname like '%workflow%'
    order by 1, 2
  loop
    execute format('alter table public.%I rename constraint %I to %I',
      item.table_name, item.old_name, replace(item.old_name, 'workflow', 'skill'));
  end loop;

  for item in
    select i.relname as old_name
    from pg_index x
    join pg_class i on i.oid = x.indexrelid
    join pg_class c on c.oid = x.indrelid
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relname = any(renamed_tables)
      and i.relname like '%workflow%'
    order by 1
  loop
    execute format('alter index public.%I rename to %I',
      item.old_name, replace(item.old_name, 'workflow', 'skill'));
  end loop;

  for item in
    select c.relname as table_name, t.tgname as old_name
    from pg_trigger t
    join pg_class c on c.oid = t.tgrelid
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relname = any(renamed_tables)
      and not t.tgisinternal and t.tgname like '%workflow%'
    order by 1, 2
  loop
    execute format('alter trigger %I on public.%I rename to %I',
      item.old_name, item.table_name, replace(item.old_name, 'workflow', 'skill'));
  end loop;
end $$;

-- Functions whose name, arguments or result columns carried the old name:
-- a function cannot be replaced under a different signature, so these are
-- dropped here and created under their skill names below.
drop function if exists public.get_tabular_reviews_overview(text, text, text);
drop function if exists public.get_tabular_reviews_overview(text, text, text, text, integer, integer, text, text, text, text, text);
drop function if exists public.get_workflow_filter_options(text, text, text, text, text);
drop function if exists public.get_workflow_ids_overview(text, text, text, text, text, text, text, text, integer, integer, text);
drop function if exists public.get_workflows_overview(text, text, text);
drop function if exists public.get_workflows_overview(text, text, text, text, integer, integer, text, text, text, text, text, text, text);
drop function if exists public.install_missing_default_workflows(text);
drop function if exists public.install_missing_default_workflows(text, jsonb);
drop function if exists public.replace_mike_workflows(text, jsonb);
drop function if exists public.workflow_access_role(uuid, uuid, uuid, text, text);
drop function if exists public.workflow_access_scope(uuid, uuid, text);
drop function if exists public.workflow_is_ownerless(uuid, uuid, uuid);
drop function if exists public.workflow_list_access(text, text, text);

-- Every function that read a renamed table or column, as backend/schema.sql
-- defines it.
create or replace function public.handle_user_email_updated()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  old_email text := lower(btrim(coalesce(old.email, '')));
  new_email text := lower(btrim(coalesce(new.email, '')));
begin
  update public.user_profiles
  set email = lower(new.email),
      updated_at = now()
  where user_id = new.id;

  -- Direct grants are keyed by normalized email, so they belong to whoever
  -- holds that address. When this account's address changes, its grants
  -- follow it: left behind, the person silently loses their shares and
  -- whoever later registers the old address (a reassigned mailbox) inherits
  -- them, Owner grants included. A grant already held by the new address is
  -- kept at the stronger of the two roles.
  if old_email = '' or old_email = new_email then
    return new;
  end if;

  if new_email = '' then
    delete from public.project_access_grants where email = old_email;
    delete from public.chat_access_grants where email = old_email;
    delete from public.tabular_review_access_grants where email = old_email;
    delete from public.skill_shares where shared_with_email = old_email;
    return new;
  end if;

  update public.project_access_grants as kept
     set role = moved.role, updated_at = now()
    from public.project_access_grants as moved
   where moved.email = old_email
     and kept.email = new_email
     and kept.project_id = moved.project_id
     and (case moved.role when 'owner' then 2 when 'editor' then 1 else 0 end)
       > (case kept.role when 'owner' then 2 when 'editor' then 1 else 0 end);
  delete from public.project_access_grants as moved
   where moved.email = old_email
     and exists (
       select 1 from public.project_access_grants as kept
        where kept.project_id = moved.project_id
          and kept.email = new_email
     );
  update public.project_access_grants
     set email = new_email, updated_at = now()
   where email = old_email;

  update public.chat_access_grants as kept
     set role = moved.role, updated_at = now()
    from public.chat_access_grants as moved
   where moved.email = old_email
     and kept.email = new_email
     and kept.chat_id = moved.chat_id
     and (case moved.role when 'owner' then 2 when 'editor' then 1 else 0 end)
       > (case kept.role when 'owner' then 2 when 'editor' then 1 else 0 end);
  delete from public.chat_access_grants as moved
   where moved.email = old_email
     and exists (
       select 1 from public.chat_access_grants as kept
        where kept.chat_id = moved.chat_id
          and kept.email = new_email
     );
  update public.chat_access_grants
     set email = new_email, updated_at = now()
   where email = old_email;

  update public.tabular_review_access_grants as kept
     set role = moved.role, updated_at = now()
    from public.tabular_review_access_grants as moved
   where moved.email = old_email
     and kept.email = new_email
     and kept.tabular_review_id = moved.tabular_review_id
     and (case moved.role when 'owner' then 2 when 'editor' then 1 else 0 end)
       > (case kept.role when 'owner' then 2 when 'editor' then 1 else 0 end);
  delete from public.tabular_review_access_grants as moved
   where moved.email = old_email
     and exists (
       select 1 from public.tabular_review_access_grants as kept
        where kept.tabular_review_id = moved.tabular_review_id
          and kept.email = new_email
     );
  update public.tabular_review_access_grants
     set email = new_email, updated_at = now()
   where email = old_email;

  update public.skill_shares as kept
     set role = moved.role
    from public.skill_shares as moved
   where moved.shared_with_email = old_email
     and kept.shared_with_email = new_email
     and kept.skill_id = moved.skill_id
     and (case moved.role when 'owner' then 2 when 'editor' then 1 else 0 end)
       > (case kept.role when 'owner' then 2 when 'editor' then 1 else 0 end);
  delete from public.skill_shares as moved
   where moved.shared_with_email = old_email
     and exists (
       select 1 from public.skill_shares as kept
        where kept.skill_id = moved.skill_id
          and kept.shared_with_email = new_email
     );
  update public.skill_shares
     set shared_with_email = new_email
   where shared_with_email = old_email;

  return new;
end;
$$;

create or replace function public.skill_is_ownerless(
  p_skill_id uuid,
  p_skill_user_id uuid,
  p_org_id uuid
)
returns boolean
language sql
stable
set search_path = public
as $$
  select p_org_id is not null
    and not exists(select 1 from public.skills where id=p_skill_id and archived_at is not null)
    and not exists (
      select 1 from public.org_members creator
      where creator.org_id = p_org_id and creator.user_id = p_skill_user_id
    )
    and not exists (
      select 1 from public.skill_org_access_overrides o
      where o.skill_id = p_skill_id and o.role = 'owner'
    );
$$;

create or replace function public.org_item_is_ownerless(
  p_kind text,
  p_item_id uuid
)
returns boolean
language sql
stable
set search_path = public
as $$
  select case p_kind
    when 'project' then coalesce((
      select public.project_is_ownerless(p.id, p.user_id, p.org_id)
      from public.projects p where p.id = p_item_id
    ), false)
    when 'skill' then coalesce((
      select public.skill_is_ownerless(w.id, w.user_id, w.org_id)
      from public.skills w where w.id = p_item_id
    ), false)
    else false
  end;
$$;

create or replace function public.ownerless_org_item_ids(p_org_ids uuid[])
returns table (kind text, item_id uuid)
language sql
stable
set search_path = public
as $$
  -- project_is_ownerless / skill_is_ownerless, written as anti-joins so
  -- the planner evaluates them for the whole set at once instead of calling
  -- a function (three subqueries) per private item. Keep the conditions in
  -- step with those functions: not archived, creator no longer a member of
  -- the item's organization, and no 'owner' override.
  select 'project'::text, p.id
  from public.projects p
  where p.org_id = any(p_org_ids)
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
  where w.org_id = any(p_org_ids)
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

create or replace function public.skill_access_scope(
  p_skill_id uuid,
  p_org_id uuid,
  p_visibility text
)
returns text
language sql
stable
set search_path = public
as $$
  select case
    when p_org_id is not null and p_visibility = 'organization'
      then 'organization'
    when p_org_id is not null and exists (
      select 1 from public.skill_org_access_overrides o
      where o.skill_id = p_skill_id and o.role <> 'deny'
    ) then 'shared'
    when p_org_id is null and exists (
      select 1 from public.skill_shares scope_share
      where scope_share.skill_id = p_skill_id
    ) then 'shared'
    else 'private'
  end;
$$;

create or replace function public.replace_mike_skills(
  p_source_commit text,
  p_skills jsonb
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  item jsonb;
  asset_item jsonb;
  asset_items jsonb;
  jurisdiction_values text[];
  skill_uuid uuid;
begin
  if p_source_commit !~ '^[0-9a-f]{40}$' then
    raise exception 'invalid skill catalog source commit';
  end if;
  if jsonb_typeof(p_skills) <> 'array' then
    raise exception 'skill catalog payload must be an array';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('mike_skills', 0));
  update public.mike_skills set active = false where active;

  for item in select value from jsonb_array_elements(p_skills)
  loop
    jurisdiction_values := null;
    if jsonb_typeof(item->'jurisdictions') = 'array' then
      select array_agg(value)
        into jurisdiction_values
      from jsonb_array_elements_text(item->'jurisdictions');
    end if;

    insert into public.mike_skills (
      skill_key, distribution, version, title, description, type,
      prompt_md, columns_config, contributors, language, practice,
      jurisdictions, pack_key, pack_title, pack_description, pack_version,
      default_sort_order, quick_action_name, quick_action_prompt,
      document_upload, word_quick_action, word_quick_action_prompt,
      source_commit, content_hash, active, updated_at
    ) values (
      item->>'skill_key',
      item->>'distribution',
      nullif(item->>'version', ''),
      item->>'title',
      nullif(item->>'description', ''),
      item->>'type',
      nullif(item->>'prompt_md', ''),
      case when jsonb_typeof(item->'columns_config') = 'array'
        then item->'columns_config' else null end,
      case when jsonb_typeof(item->'contributors') = 'array'
        then item->'contributors' else '[]'::jsonb end,
      nullif(item->>'language', ''),
      nullif(item->>'practice', ''),
      jurisdiction_values,
      nullif(item->>'pack_key', ''),
      nullif(item->>'pack_title', ''),
      nullif(item->>'pack_description', ''),
      nullif(item->>'pack_version', ''),
      nullif(item->>'default_sort_order', '')::integer,
      nullif(item->>'quick_action_name', ''),
      nullif(item->>'quick_action_prompt', ''),
      coalesce((item->>'document_upload')::boolean, false),
      coalesce((item->>'word_quick_action')::boolean, false),
      nullif(item->>'word_quick_action_prompt', ''),
      p_source_commit,
      item->>'content_hash',
      true,
      now()
    )
    on conflict (skill_key, content_hash) do update set
      distribution = excluded.distribution,
      version = excluded.version,
      title = excluded.title,
      description = excluded.description,
      type = excluded.type,
      prompt_md = excluded.prompt_md,
      columns_config = excluded.columns_config,
      contributors = excluded.contributors,
      language = excluded.language,
      practice = excluded.practice,
      jurisdictions = excluded.jurisdictions,
      pack_key = excluded.pack_key,
      pack_title = excluded.pack_title,
      pack_description = excluded.pack_description,
      pack_version = excluded.pack_version,
      default_sort_order = excluded.default_sort_order,
      quick_action_name = excluded.quick_action_name,
      quick_action_prompt = excluded.quick_action_prompt,
      document_upload = excluded.document_upload,
      word_quick_action = excluded.word_quick_action,
      word_quick_action_prompt = excluded.word_quick_action_prompt,
      source_commit = excluded.source_commit,
      active = true,
      updated_at = now()
    returning id into skill_uuid;

    delete from public.mike_skill_assets
    where mike_skill_id = skill_uuid;

    -- reference_files remains a rollout-only alias for catalog payloads
    -- produced immediately before skill assets were renamed.
    asset_items := coalesce(item->'assets', item->'reference_files');
    if asset_items is not null then
      if jsonb_typeof(asset_items) <> 'array' then
        raise exception 'skill assets must be an array';
      end if;
      for asset_item in
        select value from jsonb_array_elements(asset_items)
      loop
        insert into public.mike_skill_assets (
          mike_skill_id, filename, file_type, storage_path,
          size_bytes, content_hash
        ) values (
          skill_uuid,
          asset_item->>'filename',
          asset_item->>'file_type',
          asset_item->>'storage_path',
          nullif(asset_item->>'size_bytes', '')::integer,
          asset_item->>'content_hash'
        );
      end loop;
    end if;
  end loop;
end;
$$;

create or replace function public.install_missing_default_skills(
  p_user_id text
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  catalog_item public.mike_skills%rowtype;
  skill_uuid uuid;
  installed_count integer := 0;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_user_id, 0));

  for catalog_item in
    select catalog.*
    from public.mike_skills catalog
    where catalog.active
      and catalog.distribution = 'default'
    order by catalog.default_sort_order nulls last, catalog.skill_key
  loop
    if exists (
      select 1
      from public.default_skill_installations installation
      where installation.user_id::text = p_user_id
        and installation.default_key = catalog_item.skill_key
    ) then
      continue;
    end if;

    insert into public.skills (
      user_id, title, type, prompt_md, columns_config,
      language, practice, jurisdictions
    ) values (
      p_user_id::uuid,
      catalog_item.title,
      catalog_item.type,
      catalog_item.prompt_md,
      catalog_item.columns_config,
      coalesce(nullif(catalog_item.language, ''), 'English'),
      coalesce(nullif(catalog_item.practice, ''), 'General Transactions'),
      coalesce(catalog_item.jurisdictions, array['General']::text[])
    )
    returning id into skill_uuid;

    insert into public.default_skill_installations (
      user_id, default_key, skill_id
    ) values (
      p_user_id::uuid, catalog_item.skill_key, skill_uuid
    );

    if catalog_item.type = 'assistant'
       and catalog_item.quick_action_name is not null then
      insert into public.quick_actions (
        user_id, skill_id, name, prompt, document_upload,
        enabled, sort_order, surface
      ) values (
        p_user_id::uuid,
        skill_uuid,
        catalog_item.quick_action_name,
        coalesce(catalog_item.quick_action_prompt, ''),
        catalog_item.document_upload,
        true,
        coalesce(catalog_item.default_sort_order, installed_count),
        'app'
      );

      if catalog_item.word_quick_action then
        insert into public.quick_actions (
          user_id, skill_id, name, prompt, document_upload,
          enabled, sort_order, surface
        ) values (
          p_user_id::uuid,
          skill_uuid,
          catalog_item.quick_action_name,
          coalesce(
            catalog_item.word_quick_action_prompt,
            'Execute this skill on this Word document.'
          ),
          false,
          true,
          coalesce(catalog_item.default_sort_order, installed_count),
          'word'
        );
      end if;
    end if;

    installed_count := installed_count + 1;
  end loop;

  return installed_count;
end;
$$;

create or replace function public.install_missing_default_skills(
  p_user_id text,
  p_defaults jsonb
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  item jsonb;
  skill_uuid uuid;
  installed_count integer := 0;
  jurisdiction_values text[];
begin
  perform pg_advisory_xact_lock(hashtextextended(p_user_id, 0));

  for item in select value from jsonb_array_elements(coalesce(p_defaults, '[]'::jsonb))
  loop
    if nullif(trim(item->>'default_key'), '') is null then
      continue;
    end if;

    if exists (
      select 1
      from public.default_skill_installations dwi
      where dwi.user_id::text = p_user_id
        and dwi.default_key = item->>'default_key'
    ) then
      continue;
    end if;

    select coalesce(array_agg(value), array['General']::text[])
      into jurisdiction_values
    from jsonb_array_elements_text(
      case
        when jsonb_typeof(item->'jurisdictions') = 'array'
          then item->'jurisdictions'
        else '["General"]'::jsonb
      end
    );

    insert into public.skills (
      user_id,
      title,
      type,
      prompt_md,
      columns_config,
      language,
      practice,
      jurisdictions
    ) values (
      p_user_id::uuid,
      item->>'title',
      item->>'type',
      nullif(item->>'prompt_md', ''),
      case
        when jsonb_typeof(item->'columns_config') = 'array'
          then item->'columns_config'
        else null
      end,
      coalesce(nullif(item->>'language', ''), 'English'),
      coalesce(nullif(item->>'practice', ''), 'General Transactions'),
      jurisdiction_values
    )
    returning id into skill_uuid;

    insert into public.default_skill_installations (
      user_id,
      default_key,
      skill_id
    ) values (
      p_user_id::uuid,
      item->>'default_key',
      skill_uuid
    );

    if item->>'type' = 'assistant' then
      insert into public.quick_actions (
        user_id,
        skill_id,
        name,
        prompt,
        document_upload,
        enabled,
        sort_order,
        surface
      ) values (
        p_user_id::uuid,
        skill_uuid,
        coalesce(nullif(trim(item->>'quick_action_name'), ''), item->>'title'),
        coalesce(item->>'quick_action_prompt', ''),
        coalesce((item->>'document_upload')::boolean, false),
        true,
        coalesce((item->>'sort_order')::integer, installed_count),
        'app'
      );

      if coalesce((item->>'word_quick_action')::boolean, false) then
        insert into public.quick_actions (
          user_id,
          skill_id,
          name,
          prompt,
          document_upload,
          enabled,
          sort_order,
          surface
        ) values (
          p_user_id::uuid,
          skill_uuid,
          coalesce(nullif(trim(item->>'quick_action_name'), ''), item->>'title'),
          coalesce(
            item->>'word_quick_action_prompt',
            'Execute this skill on this Word document.'
          ),
          false,
          true,
          coalesce((item->>'sort_order')::integer, installed_count),
          'word'
        );
      end if;
    end if;

    installed_count := installed_count + 1;
  end loop;

  return installed_count;
end;
$$;

create or replace function public.create_upload_session(
  target_session_id uuid,
  target_user_id uuid,
  target_purpose text,
  target_destination jsonb,
  target_expires_at timestamptz,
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
  if jsonb_typeof(target_files) <> 'array' then
    raise exception using errcode = '22023', message = 'invalid_upload_manifest';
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
  -- In the earlier draft these updates sat after the busy check, so the one
  -- branch where a stale session was exactly what blocked the caller
  -- (upload_target_busy) rolled them back and the 409 persisted until the
  -- 60-second background sweep happened to run.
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

create or replace function public.validate_direct_access_scope()
returns trigger
language plpgsql
set search_path = public
as $$
declare invalid_scope boolean;
begin
  case tg_table_name
    when 'project_access_grants' then
      select (p.org_id is not null or p.archived_at is not null) into invalid_scope
      from public.projects p where p.id = new.project_id for update;
    when 'chat_access_grants' then
      select (c.project_id is not null or c.archived_at is not null) into invalid_scope
      from public.chats c where c.id = new.chat_id for update;
    when 'tabular_review_access_grants' then
      select (tr.project_id is not null or tr.archived_at is not null) into invalid_scope
      from public.tabular_reviews tr where tr.id = new.tabular_review_id for update;
    when 'skill_shares' then
      select (w.org_id is not null or w.archived_at is not null) into invalid_scope
      from public.skills w where w.id = new.skill_id for update;
    else
      raise exception 'Unsupported direct access table';
  end case;
  if coalesce(invalid_scope, true) then
    raise exception 'Direct grants are not allowed for organization or inherited content'
      using errcode = '23514';
  end if;
  return new;
end;
$$;

create or replace function public.validate_org_access_override()
returns trigger
language plpgsql
set search_path = public
as $$
declare resource_org_id uuid;
declare resource_creator_id uuid;
declare resource_visibility text;
declare member_role text;
declare archived timestamptz;
begin
  case tg_table_name
    when 'project_org_access_overrides' then
      select p.org_id, p.user_id, p.visibility, p.archived_at
        into resource_org_id, resource_creator_id, resource_visibility, archived
      from public.projects p where p.id = new.project_id for update;
    when 'skill_org_access_overrides' then
      select w.org_id, w.user_id, w.visibility, w.archived_at
        into resource_org_id, resource_creator_id, resource_visibility, archived
      from public.skills w where w.id = new.skill_id for update;
    when 'playbook_org_access_overrides' then
      -- Playbooks are never archived.
      select b.org_id, b.user_id, b.visibility, null::timestamptz
        into resource_org_id, resource_creator_id, resource_visibility, archived
      from public.playbooks b where b.id = new.playbook_id for update;
    else
      raise exception 'Unsupported organization override table';
  end case;

  if archived is not null then
    raise exception 'Archived work must be restored by an organization owner' using errcode='23514';
  end if;
  if resource_org_id is null or resource_org_id is distinct from new.org_id then
    raise exception 'Organization override does not match the resource organization'
      using errcode = '23514';
  end if;
  if resource_creator_id = new.user_id then
    raise exception 'The creator is always an owner'
      using errcode = '23514';
  end if;
  select m.role into member_role
  from public.org_members m
  where m.org_id = new.org_id and m.user_id = new.user_id
  for key share;
  if not found then
    raise exception 'Organization access overrides require active membership'
      using errcode = '23514';
  end if;
  -- An organization owner owns every public item, so there is nothing to
  -- give or deny them there. A private item is not theirs unless shared, so
  -- there they are given a role like any other member.
  if member_role = 'owner' and resource_visibility = 'organization' then
    raise exception 'Organization owners always own a public item'
      using errcode = '23514';
  end if;
  return new;
end;
$$;

create or replace function public.cleanup_org_admin_access_overrides()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.role = 'owner' then
    delete from public.project_org_access_overrides o
    using public.projects p
    where o.org_id = new.org_id and o.user_id = new.user_id
      and p.id = o.project_id and p.visibility = 'organization';
    delete from public.skill_org_access_overrides o
    using public.skills w
    where o.org_id = new.org_id and o.user_id = new.user_id
      and w.id = o.skill_id and w.visibility = 'organization';
    delete from public.playbook_org_access_overrides o
    using public.playbooks b
    where o.org_id = new.org_id and o.user_id = new.user_id
      and b.id = o.playbook_id and b.visibility = 'organization';
  end if;
  return new;
end;
$$;

create or replace function public.cleanup_inherited_direct_grants()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_table_name = 'projects' then
    if new.org_id is not null then
      delete from public.project_access_grants where project_id = new.id;
    end if;
    delete from public.project_org_access_overrides
    where project_id = new.id and org_id is distinct from new.org_id;
  elsif tg_table_name = 'chats' then
    if new.project_id is not null then
      delete from public.chat_access_grants where chat_id = new.id;
    end if;
  elsif tg_table_name = 'tabular_reviews' then
    if new.project_id is not null then
      delete from public.tabular_review_access_grants where tabular_review_id = new.id;
    end if;
  elsif tg_table_name = 'skills' then
    if new.org_id is not null then
      delete from public.skill_shares where skill_id = new.id;
    end if;
    delete from public.skill_org_access_overrides
    where skill_id = new.id and org_id is distinct from new.org_id;
  end if;
  return new;
end;
$$;

create or replace function public.assign_org_departure_item(p_org_id uuid,p_kind text,p_item_id uuid,p_to_user_id uuid,p_actor_id uuid)
returns void language plpgsql set search_path = public as $$
declare target_email text; target_role text; visibility text;
begin
  select m.role,p.email into target_role,target_email from public.org_members m
    join public.user_profiles p on p.user_id=m.user_id where m.org_id=p_org_id and m.user_id=p_to_user_id;
  if not found then raise exception 'Choose a current organization member' using errcode='23514'; end if;
  if p_kind='project' then
    select p.visibility into visibility from public.projects p where p.id=p_item_id and p.org_id=p_org_id;
    if target_role<>'owner' or visibility<>'organization' then
      insert into public.project_org_access_overrides(project_id,org_id,user_id,role,assigned_by)
      values(p_item_id,p_org_id,p_to_user_id,'owner',p_actor_id)
      on conflict(project_id,user_id) do update set role='owner',assigned_by=excluded.assigned_by,updated_at=now();
    end if;
  elsif p_kind='skill' then
    select w.visibility into visibility from public.skills w where w.id=p_item_id and w.org_id=p_org_id;
    if target_role<>'owner' or visibility<>'organization' then
      insert into public.skill_org_access_overrides(skill_id,org_id,user_id,role,assigned_by)
      values(p_item_id,p_org_id,p_to_user_id,'owner',p_actor_id)
      on conflict(skill_id,user_id) do update set role='owner',assigned_by=excluded.assigned_by,updated_at=now();
    end if;
  elsif p_kind='chat' then
    insert into public.chat_access_grants(chat_id,email,role,created_by) values(p_item_id,lower(target_email),'owner',p_actor_id)
    on conflict(chat_id,email) do update set role='owner',updated_at=now();
  elsif p_kind='tabular_review' then
    insert into public.tabular_review_access_grants(tabular_review_id,email,role,created_by) values(p_item_id,lower(target_email),'owner',p_actor_id)
    on conflict(tabular_review_id,email) do update set role='owner',updated_at=now();
  elsif p_kind='document' then
    update public.documents set user_id=p_to_user_id,library_folder_id=null where id=p_item_id and org_id=p_org_id;
  else raise exception 'Unknown item kind' using errcode='23514'; end if;
end;
$$;

create or replace function public.resolve_org_departure_archive(p_org_id uuid,p_archive_id uuid,p_actor_id uuid,p_successor_id uuid default null,p_delete boolean default false)
returns void language plpgsql set search_path = public as $$
declare archived public.org_departure_archives; item_table text; dependent record;
begin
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

create or replace function public.expire_org_departure_archives(p_limit integer default 100)
returns integer language plpgsql set search_path = public as $$
declare archived record; item_table text; deleted integer:=0;
begin
  for archived in select * from public.org_departure_archives where expires_at<=now()
    order by expires_at,id limit greatest(1,least(p_limit,1000)) for update skip locked loop
    item_table:=case archived.kind when 'project' then 'projects' when 'skill' then 'skills' when 'chat' then 'chats'
      when 'tabular_review' then 'tabular_reviews' else 'documents' end;
    execute format('delete from public.%I where id=$1 and org_id=$2 and archived_at is not null',item_table) using archived.item_id,archived.org_id;
    delete from public.org_departure_archives where id=archived.id;
    insert into public.org_departure_events(org_id,action,detail) values(archived.org_id,'item.expired',
      jsonb_build_object('kind',archived.kind,'item_id',archived.item_id));
    deleted:=deleted+1;
  end loop;
  return deleted;
end;
$$;

create or replace function public.list_org_departure_work(p_org_id uuid,p_actor_id uuid,p_limit integer default 2001)
returns table(id uuid,kind text,item_id uuid,title text,archived_at timestamptz,expires_at timestamptz,
  former_user_id uuid,former_display_name text,former_email text,documents integer,chats integer,tabular_reviews integer)
language sql stable set search_path = public as $$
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
$$;

create or replace function public.audit_event_org()
returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
  if new.action like 'org.%' and new.surface is null then new.surface := 'organization'; end if;
  if new.org_id is not null then return new; end if;
  if new.detail->>'org_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    new.org_id := (new.detail->>'org_id')::uuid;
  end if;
  if new.org_id is null and new.project_id is not null then
    select org_id into new.org_id from public.projects where id=new.project_id;
  end if;
  if new.org_id is null and new.chat_id is not null then
    select coalesce(c.org_id,p.org_id) into new.org_id from public.chats c
      left join public.projects p on p.id=c.project_id where c.id=new.chat_id;
  end if;
  if new.org_id is null and new.review_id is not null then
    select coalesce(v.org_id,p.org_id) into new.org_id from public.tabular_reviews v
      left join public.projects p on p.id=v.project_id where v.id=new.review_id;
  end if;
  if new.org_id is null and new.document_id is not null then
    select coalesce(d.org_id,p.org_id,w.org_id) into new.org_id from public.documents d
      left join public.projects p on p.id=d.project_id
      left join public.skills w on w.id=d.skill_id where d.id=new.document_id;
  end if;
  return new;
end;
$$;

create or replace function public.purge_expired_organizations(p_limit integer default 10)
returns integer language plpgsql set search_path = public, pg_temp as $$
declare org record; purged integer := 0;
begin
  for org in select id,name from public.organizations where purge_after<=now()
    order by purge_after,id limit greatest(1,least(p_limit,100)) for update skip locked loop
    delete from public.projects where org_id=org.id;
    delete from public.skills where org_id=org.id;
    delete from public.documents where org_id=org.id;
    delete from public.tabular_reviews where org_id=org.id;
    delete from public.chats where org_id=org.id;
    delete from public.word_chats where org_id=org.id;
    delete from public.memory_files where org_id=org.id;
    insert into public.audit_events(org_id,action,title,surface) values(org.id,'org.purged',org.name,'organization');
    delete from public.organizations where id=org.id;
    purged := purged+1;
  end loop;
  return purged;
end;
$$;

create or replace function public.org_private_content_items(p_org_id uuid)
returns table(kind text,item_id uuid,title text,user_id uuid) language sql stable set search_path=public,pg_temp as $$
  select 'project',id,name,user_id from public.projects
    where org_id=p_org_id and archived_at is null and visibility='private'
  union all select 'skill',id,title,user_id from public.skills
    where org_id=p_org_id and archived_at is null and visibility='private'
  union all select 'chat',id,title,user_id from public.chats
    where org_id=p_org_id and archived_at is null and project_id is null
  union all select 'tabular_review',id,title,user_id from public.tabular_reviews
    where org_id=p_org_id and archived_at is null and project_id is null
  union all select 'document',d.id,coalesce(v.filename,'Untitled document'),d.user_id
    from public.documents d left join public.document_versions v on v.id=d.current_version_id and v.deleted_at is null
    where d.org_id=p_org_id and d.archived_at is null and d.project_id is null and d.skill_id is null;
$$;

create or replace function public.list_org_private_content(p_org_id uuid,p_actor_id uuid,p_limit integer default 50,p_offset integer default 0,p_search text default '')
returns table(kind text,item_id uuid,title text,user_id uuid,display_name text,email text,has_access boolean)
language plpgsql stable set search_path=public,pg_temp as $$
declare page_end bigint := greatest(0,p_offset)::bigint+greatest(1,least(p_limit,101));
begin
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

create or replace function public.skill_access_role(
  p_skill_id uuid,
  p_skill_user_id uuid,
  p_org_id uuid,
  p_user_id text,
  p_user_email text
)
returns text
language sql
stable
set search_path = public
as $$
  select coalesce((case
    when not public.org_is_active(p_org_id) then null
    when exists(select 1 from public.skills where id=p_skill_id and archived_at is not null) then null
    when p_org_id is not null then (
      select case
        when p_skill_user_id::text = p_user_id then 'owner'
        -- As for projects: public, or left without an Owner.
        when m.role = 'owner' and (
          (
            select skill.visibility from public.skills skill
            where skill.id = p_skill_id
          ) = 'organization'
          or public.skill_is_ownerless(
            p_skill_id, p_skill_user_id, p_org_id
          )
        ) then 'owner'
        when o.role = 'deny' then null
        when o.role in ('owner', 'editor', 'viewer') then o.role
        when (
          select skill.visibility from public.skills skill
          where skill.id = p_skill_id
        ) = 'organization' then 'editor'
        else null
      end
      from public.org_members m
      left join public.skill_org_access_overrides o
        on o.skill_id = p_skill_id
       and o.org_id = p_org_id
       and o.user_id = m.user_id
      where m.org_id = p_org_id and m.user_id = (case when p_user_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then p_user_id::uuid end)
    )
    when p_skill_user_id::text = p_user_id then 'owner'
    else (
      -- BOTH sides lowered. get_skills_overview lists a share with
      -- lower() on both, so a legacy mixed-case row listed for its recipient
      -- and then 404'd the moment they opened it (and re-sharing produced a
      -- second row rather than updating the first). The 02 migration
      -- normalizes the stored values and adds a lowercase CHECK; this stays
      -- symmetrical with the overview regardless.
      select s.role from public.skill_shares s
      where s.skill_id = p_skill_id
        and coalesce(p_user_email, '') <> ''
        and lower(s.shared_with_email) = lower(p_user_email)
      limit 1
    )
  end), public.org_private_access_role(p_org_id,'skill',p_skill_id,p_user_id));
$$;

create or replace function public.document_text_access(p_document_id uuid,p_user_id text,p_user_email text)
returns boolean language sql stable set search_path=public,pg_temp as $$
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

create or replace function public.org_private_content_item(p_org_id uuid,p_kind text,p_item_id uuid)
returns table(kind text,item_id uuid,title text,user_id uuid)
language sql stable set search_path=public,pg_temp as $$
  select 'project',p.id,p.name,p.user_id from public.projects p
    where p_kind='project' and p.id=p_item_id and p.org_id=p_org_id and p.archived_at is null and p.visibility='private'
  union all select 'skill',w.id,w.title,w.user_id from public.skills w
    where p_kind='skill' and w.id=p_item_id and w.org_id=p_org_id and w.archived_at is null and w.visibility='private'
  union all select 'chat',c.id,c.title,c.user_id from public.chats c
    where p_kind='chat' and c.id=p_item_id and c.org_id=p_org_id and c.archived_at is null and c.project_id is null
  union all select 'tabular_review',r.id,r.title,r.user_id from public.tabular_reviews r
    where p_kind='tabular_review' and r.id=p_item_id and r.org_id=p_org_id and r.archived_at is null and r.project_id is null
  union all select 'document',d.id,coalesce(v.filename,'Untitled document'),d.user_id
    from public.documents d left join public.document_versions v on v.id=d.current_version_id and v.deleted_at is null
    where p_kind='document' and d.id=p_item_id and d.org_id=p_org_id and d.archived_at is null and d.project_id is null and d.skill_id is null;
$$;

create or replace function public.org_private_document_access(p_org_id uuid,p_document_id uuid,p_user_id text)
returns boolean language sql stable set search_path=public,pg_temp as $$
  -- Anchored on the document: the items that can carry it (its project or
  -- skill, the chats/reviews referencing it and their projects) are
  -- looked up by key, then matched against the caller's opened items by
  -- primary key. Same answer as testing the document against every opened
  -- item's full org_item_document_ids list.
  select exists(select 1 from public.documents d where d.id=p_document_id and d.org_id=p_org_id
    and d.archived_at is null and (
      public.org_private_access_role(p_org_id,'document',d.id,p_user_id) is not null
      or exists(select 1 from (
          select 'project'::text kind,d.project_id item_id
          union all select 'skill',d.skill_id
          union all select ref.kind,ref.item_id from public.document_referencing_items(d.id) ref
          union all select 'project',ref.project_id from public.document_referencing_items(d.id) ref
        ) holder
        join public.org_private_content_access a on a.org_id=p_org_id
          and a.user_id=(case when p_user_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then p_user_id::uuid end)
          and a.kind=holder.kind and a.item_id=holder.item_id
        join public.org_private_content_item(p_org_id,a.kind,a.item_id) item on item.kind=a.kind and item.item_id=a.item_id
        where public.can_access_org_private_content(p_org_id,a.user_id))
    ));
$$;

create or replace function public.org_item_document_ids(p_kind text,p_item_id uuid)
returns table(document_id uuid) language sql stable set search_path=public as $$
  with item_chats as materialized (
    select c.id from public.chats c where p_kind='project' and c.project_id=p_item_id
    union all select p_item_id where p_kind='chat'
  ), item_reviews as materialized (
    select r.id,r.document_ids from public.tabular_reviews r
    where (p_kind='project' and r.project_id=p_item_id) or (p_kind='tabular_review' and r.id=p_item_id)
  ), references_raw as (
    select d.id::text id from public.documents d where p_kind='project' and d.project_id=p_item_id
    union all select d.id::text from public.documents d where p_kind='skill' and d.skill_id=p_item_id
    union all select f.value->>'document_id'
      from item_chats c join public.chat_messages m on m.chat_id=c.id
      cross join lateral jsonb_array_elements(case when jsonb_typeof(m.files)='array' then m.files else '[]'::jsonb end) f
      where jsonb_typeof(f.value->'document_id')='string'
    union all select value #>> '{}' from item_reviews r
      cross join lateral jsonb_array_elements(case when jsonb_typeof(r.document_ids)='array' then r.document_ids else '[]'::jsonb end) j(value)
      where jsonb_typeof(value)='string'
    -- The historical ? predicate also recognized object keys and a scalar
    -- string. Preserve those legacy shapes without accepting malformed UUIDs.
    union all select key from item_reviews r cross join lateral jsonb_object_keys(
      case when jsonb_typeof(r.document_ids)='object' then r.document_ids else '{}'::jsonb end) j(key)
    union all select r.document_ids #>> '{}' from item_reviews r where jsonb_typeof(r.document_ids)='string'
    union all select row.document_id::text from item_reviews r join public.tabular_review_rows row on row.review_id=r.id
    union all select source.document_id::text from item_reviews r join public.tabular_review_rows row on row.review_id=r.id
      join public.tabular_review_row_sources source on source.row_id=row.id
  ), reference_ids as (
    select distinct case when id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then id::uuid end id
    from references_raw
  )
  select d.id from reference_ids ref
  cross join lateral (
    select existing.id from public.documents existing where existing.id=ref.id offset 0
  ) d;
$$;

create or replace function public.org_members_departure_items(p_org_id uuid,p_user_ids uuid[])
returns table(kind text,item_id uuid,title text,disposition text)
language sql stable set search_path = public as $$
  with roots as (
select 'project'::text kind,item.id item_id,
    case when item.visibility='organization' then item.name else null::text end title,
    case when (item.visibility='organization' or exists (select 1 from public.project_org_access_overrides g join public.org_members holder on holder.user_id=g.user_id and holder.org_id=p_org_id where g.project_id=item.id and g.role in ('owner','editor','viewer') and not (holder.user_id = any(p_user_ids)))) then 'transfer' else 'archive' end disposition
  from public.projects item where item.id in (
      -- Only items a departing member created or co-owns can be roots; the
      -- conditions below are evaluated for those, not every org project.
      -- Per departing member, a lookup by creator (user_id index); the
      -- organization is checked on the few rows found, never scanned.
      select p.id from unnest(p_user_ids) leaver(id)
        cross join lateral (select own.id,own.org_id from public.projects own where own.user_id=leaver.id offset 0) p
        where p.org_id=p_org_id
      union select g.project_id from unnest(p_user_ids) leaver(id) join public.project_org_access_overrides g on g.user_id=leaver.id
        join public.org_members holder on holder.user_id=g.user_id and holder.org_id=p_org_id
        where g.role='owner')
    and item.org_id=p_org_id and item.archived_at is null

    and (item.user_id=any(p_user_ids) or exists (select 1 from public.project_org_access_overrides g join public.org_members holder on holder.user_id=g.user_id and holder.org_id=p_org_id where g.project_id=item.id and g.role='owner' and holder.user_id = any(p_user_ids)))
    and not exists (select 1 from public.org_members m where m.org_id=p_org_id and m.user_id=item.user_id and not(m.user_id=any(p_user_ids)))
    and not exists (select 1 from public.project_org_access_overrides g join public.org_members holder on holder.user_id=g.user_id and holder.org_id=p_org_id where g.project_id=item.id and g.role='owner' and not (holder.user_id = any(p_user_ids)))
 union all
select 'skill'::text kind,item.id item_id,
    case when item.visibility='organization' then item.title else null::text end title,
    case when (item.visibility='organization' or exists (select 1 from public.skill_org_access_overrides g join public.org_members holder on holder.user_id=g.user_id and holder.org_id=p_org_id where g.skill_id=item.id and g.role in ('owner','editor','viewer') and not (holder.user_id = any(p_user_ids)))) then 'transfer' else 'archive' end disposition
  from public.skills item where item.id in (
      select w.id from unnest(p_user_ids) leaver(id)
        cross join lateral (select own.id,own.org_id from public.skills own where own.user_id=leaver.id offset 0) w
        where w.org_id=p_org_id
      union select g.skill_id from unnest(p_user_ids) leaver(id) join public.skill_org_access_overrides g on g.user_id=leaver.id
        join public.org_members holder on holder.user_id=g.user_id and holder.org_id=p_org_id
        where g.role='owner')
    and item.org_id=p_org_id and item.archived_at is null

    and (item.user_id=any(p_user_ids) or exists (select 1 from public.skill_org_access_overrides g join public.org_members holder on holder.user_id=g.user_id and holder.org_id=p_org_id where g.skill_id=item.id and g.role='owner' and holder.user_id = any(p_user_ids)))
    and not exists (select 1 from public.org_members m where m.org_id=p_org_id and m.user_id=item.user_id and not(m.user_id=any(p_user_ids)))
    and not exists (select 1 from public.skill_org_access_overrides g join public.org_members holder on holder.user_id=g.user_id and holder.org_id=p_org_id where g.skill_id=item.id and g.role='owner' and not (holder.user_id = any(p_user_ids)))
 union all
select 'chat'::text kind,item.id item_id,
    null::text title,
    case when (exists (select 1 from public.chat_access_grants g join public.user_profiles profile on lower(profile.email)=g.email and profile.email is not null and btrim(profile.email)<>'' join public.org_members holder on holder.user_id=profile.user_id and holder.org_id=p_org_id where g.chat_id=item.id and g.role in ('owner','editor','viewer') and not (holder.user_id = any(p_user_ids)))) then 'transfer' else 'archive' end disposition
  from public.chats item where item.id in (
      select c.id from unnest(p_user_ids) leaver(id)
        cross join lateral (select own.id,own.org_id from public.chats own where own.user_id=leaver.id offset 0) c
        where c.org_id=p_org_id
      union select g.chat_id from unnest(p_user_ids) leaver(id) join public.user_profiles profile on profile.user_id=leaver.id
        join public.chat_access_grants g on g.email=lower(profile.email)
        join public.org_members holder on holder.user_id=profile.user_id and holder.org_id=p_org_id
        where profile.email is not null and btrim(profile.email)<>'' and g.role='owner')
    and item.org_id=p_org_id and item.archived_at is null
    and item.project_id is null
    and (item.user_id=any(p_user_ids) or exists (select 1 from public.chat_access_grants g join public.user_profiles profile on lower(profile.email)=g.email and profile.email is not null and btrim(profile.email)<>'' join public.org_members holder on holder.user_id=profile.user_id and holder.org_id=p_org_id where g.chat_id=item.id and g.role='owner' and holder.user_id = any(p_user_ids)))
    and not exists (select 1 from public.org_members m where m.org_id=p_org_id and m.user_id=item.user_id and not(m.user_id=any(p_user_ids)))
    and not exists (select 1 from public.chat_access_grants g join public.user_profiles profile on lower(profile.email)=g.email and profile.email is not null and btrim(profile.email)<>'' join public.org_members holder on holder.user_id=profile.user_id and holder.org_id=p_org_id where g.chat_id=item.id and g.role='owner' and not (holder.user_id = any(p_user_ids)))
 union all
select 'tabular_review'::text kind,item.id item_id,
    null::text title,
    case when (exists (select 1 from public.tabular_review_access_grants g join public.user_profiles profile on lower(profile.email)=g.email and profile.email is not null and btrim(profile.email)<>'' join public.org_members holder on holder.user_id=profile.user_id and holder.org_id=p_org_id where g.tabular_review_id=item.id and g.role in ('owner','editor','viewer') and not (holder.user_id = any(p_user_ids)))) then 'transfer' else 'archive' end disposition
  from public.tabular_reviews item where item.id in (
      select r.id from unnest(p_user_ids) leaver(id)
        cross join lateral (select own.id,own.org_id from public.tabular_reviews own where own.user_id=leaver.id offset 0) r
        where r.org_id=p_org_id
      union select g.tabular_review_id from unnest(p_user_ids) leaver(id) join public.user_profiles profile on profile.user_id=leaver.id
        join public.tabular_review_access_grants g on g.email=lower(profile.email)
        join public.org_members holder on holder.user_id=profile.user_id and holder.org_id=p_org_id
        where profile.email is not null and btrim(profile.email)<>'' and g.role='owner')
    and item.org_id=p_org_id and item.archived_at is null
    and item.project_id is null
    and (item.user_id=any(p_user_ids) or exists (select 1 from public.tabular_review_access_grants g join public.user_profiles profile on lower(profile.email)=g.email and profile.email is not null and btrim(profile.email)<>'' join public.org_members holder on holder.user_id=profile.user_id and holder.org_id=p_org_id where g.tabular_review_id=item.id and g.role='owner' and holder.user_id = any(p_user_ids)))
    and not exists (select 1 from public.org_members m where m.org_id=p_org_id and m.user_id=item.user_id and not(m.user_id=any(p_user_ids)))
    and not exists (select 1 from public.tabular_review_access_grants g join public.user_profiles profile on lower(profile.email)=g.email and profile.email is not null and btrim(profile.email)<>'' join public.org_members holder on holder.user_id=profile.user_id and holder.org_id=p_org_id where g.tabular_review_id=item.id and g.role='owner' and not (holder.user_id = any(p_user_ids)))
  ), retained_documents as materialized (
    -- Start from the departing members' standalone documents (few) and look
    -- up who references each one, instead of expanding every chat message
    -- and review row in the organization. A reference counts when its chat
    -- or review is retained: live in this org, its project not archived, and
    -- neither it nor its project archived by this departure.
    select distinct d.id document_id
    from public.documents d
    cross join lateral public.document_referencing_items(d.id) ref
    left join public.chats c on ref.kind='chat' and c.id=ref.item_id
    left join public.tabular_reviews tr on ref.kind='tabular_review' and tr.id=ref.item_id
    where d.org_id=p_org_id and d.user_id=any(p_user_ids)
      and d.project_id is null and d.skill_id is null and d.archived_at is null
      and case ref.kind when 'chat' then c.org_id=p_org_id and c.archived_at is null
        else tr.org_id=p_org_id and tr.archived_at is null end
      and not exists(select 1 from public.projects p where p.id=ref.project_id and p.archived_at is not null)
      and not exists(select 1 from roots r where r.kind=ref.kind and r.item_id=ref.item_id and r.disposition='archive')
      and (ref.project_id is null or not exists(select 1 from roots r where r.kind='project' and r.item_id=ref.project_id and r.disposition='archive'))
  ), documents as (
    select 'document'::text kind,d.id item_id,null::text title,
      case when d.id in (select document_id from retained_documents) then 'transfer' else 'archive' end disposition
    from public.documents d where d.org_id=p_org_id and d.user_id=any(p_user_ids)
      and d.project_id is null and d.skill_id is null and d.archived_at is null
  ) select * from roots union all select * from documents;
$$;

create or replace function public.get_tabular_reviews_overview(
  p_user_id text,
  p_user_email text,
  p_project_id text,
  p_scope text,
  p_limit integer,
  p_offset integer,
  p_search_term text,
  p_sort_key text,
  p_sort_direction text,
  p_workspace text default null,
  p_owner_user_id text default null
)
returns table (
  id uuid,
  project_id uuid,
  user_id text,
  title text,
  columns_config jsonb,
  document_ids jsonb,
  skill_id uuid,
  created_at timestamptz,
  updated_at timestamptz,
  is_owner boolean,
  access_role text,
  document_count integer
)
language sql
stable
set search_path=public,pg_temp
as $$
  with visible_reviews as (
    select tr.*,access.role as list_access_role
    from public.review_list_access(p_user_id,p_user_email,p_project_id,p_workspace) access
    join public.tabular_reviews tr on tr.id=access.review_id
    where (p_project_id is null or tr.project_id = (case when p_project_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then p_project_id::uuid end))
      and public.workspace_matches(p_workspace, tr.org_id)
      and (p_owner_user_id is null or tr.user_id = (case when p_owner_user_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then p_owner_user_id::uuid end))
      and (
        coalesce(p_scope, 'all') = 'all'
        or (p_scope = 'in-project' and tr.project_id is not null)
        or (p_scope = 'standalone' and tr.project_id is null)
      )
      and (
        p_search_term is null
        or p_search_term = ''
        or lower(tr.title) like
          '%' ||
          replace(
            replace(
              replace(lower(p_search_term), '\', '\\'),
              '%',
              '\%'
            ),
            '_',
            '\_'
          ) ||
          '%'
          escape '\'
      )
  ),
  -- Page first. Document counts are computed for every visible review only
  -- when the caller sorts by them; otherwise only for the page's rows.
  page as materialized (
    select * from (
      select vr.*,
        case when p_sort_key = 'documents' then case
          when jsonb_typeof(vr.document_ids) = 'array'
            then (
              select count(distinct doc_id.value)::integer
              from jsonb_array_elements_text(vr.document_ids) as doc_id(value)
            )
          else (
            select count(distinct tc.document_id)::integer
            from public.tabular_cells tc
            where tc.review_id = vr.id
          )
        end end as sort_document_count
      from visible_reviews vr
    ) vr
    order by
    case when p_sort_key = 'name' and p_sort_direction = 'asc' then lower(coalesce(vr.title, '')) else null end asc,
    case when p_sort_key = 'name' and p_sort_direction = 'desc' then lower(coalesce(vr.title, '')) else null end desc,
    case when p_sort_key = 'columns' and p_sort_direction = 'asc' then jsonb_array_length(coalesce(vr.columns_config, '[]'::jsonb)) else null end asc,
    case when p_sort_key = 'columns' and p_sort_direction = 'desc' then jsonb_array_length(coalesce(vr.columns_config, '[]'::jsonb)) else null end desc,
    case when p_sort_key = 'documents' and p_sort_direction = 'asc' then vr.sort_document_count else null end asc,
    case when p_sort_key = 'documents' and p_sort_direction = 'desc' then vr.sort_document_count else null end desc,
    case when p_sort_key = 'updated' and p_sort_direction = 'asc' then coalesce(vr.updated_at, vr.created_at) else null end asc,
    case when p_sort_key = 'updated' and p_sort_direction = 'desc' then coalesce(vr.updated_at, vr.created_at) else null end desc,
    case when p_sort_key = 'created' and p_sort_direction = 'asc' then vr.created_at else null end asc,
    case when p_sort_key = 'created' and p_sort_direction = 'desc' then vr.created_at else null end desc,
    vr.created_at desc,
    vr.id asc
    limit greatest(coalesce(p_limit, 20), 1)
    offset greatest(coalesce(p_offset, 0), 0)
  )
  select
    vr.id,
    vr.project_id,
    vr.user_id::text as user_id,
    vr.title,
    vr.columns_config,
    vr.document_ids,
    vr.skill_id,
    vr.created_at,
    vr.updated_at,
    coalesce(vr.user_id::text = p_user_id, false) as is_owner,
    vr.list_access_role as access_role,
    coalesce(vr.sort_document_count, case
          when jsonb_typeof(vr.document_ids) = 'array'
            then (
              select count(distinct doc_id.value)::integer
              from jsonb_array_elements_text(vr.document_ids) as doc_id(value)
            )
          else (
            select count(distinct tc.document_id)::integer
            from public.tabular_cells tc
            where tc.review_id = vr.id
          )
        end) as document_count
  from page vr
  order by
    case when p_sort_key = 'name' and p_sort_direction = 'asc' then lower(coalesce(vr.title, '')) else null end asc,
    case when p_sort_key = 'name' and p_sort_direction = 'desc' then lower(coalesce(vr.title, '')) else null end desc,
    case when p_sort_key = 'columns' and p_sort_direction = 'asc' then jsonb_array_length(coalesce(vr.columns_config, '[]'::jsonb)) else null end asc,
    case when p_sort_key = 'columns' and p_sort_direction = 'desc' then jsonb_array_length(coalesce(vr.columns_config, '[]'::jsonb)) else null end desc,
    case when p_sort_key = 'documents' and p_sort_direction = 'asc' then vr.sort_document_count else null end asc,
    case when p_sort_key = 'documents' and p_sort_direction = 'desc' then vr.sort_document_count else null end desc,
    case when p_sort_key = 'updated' and p_sort_direction = 'asc' then coalesce(vr.updated_at, vr.created_at) else null end asc,
    case when p_sort_key = 'updated' and p_sort_direction = 'desc' then coalesce(vr.updated_at, vr.created_at) else null end desc,
    case when p_sort_key = 'created' and p_sort_direction = 'asc' then vr.created_at else null end asc,
    case when p_sort_key = 'created' and p_sort_direction = 'desc' then vr.created_at else null end desc,
    vr.created_at desc,
    vr.id asc;
$$;

create or replace function public.skill_list_access(p_user_id text,p_user_email text,p_workspace text default null)
returns table(skill_id uuid,role text) language sql stable set search_path=public,pg_temp as $$
  with actor as materialized (
    select case when p_user_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then p_user_id::uuid end id,
      nullif(lower(p_user_email),'') email
  ), candidates as materialized (
    select w.id from public.skills w where w.user_id=(select id from actor)
    -- As for projects: public skills, all of them for an org Owner, and
    -- per-member overrides; never another member's private skill.
    union select w.id from public.org_members m join public.skills w on w.org_id=m.org_id and w.visibility='organization' where m.user_id=(select id from actor)
    union select w.id from public.org_members m join public.skills w on w.org_id=m.org_id where m.user_id=(select id from actor) and m.role='owner'
    union select o.skill_id from public.skill_org_access_overrides o where o.user_id=(select id from actor)
    union select g.skill_id from public.skill_shares g where lower(g.shared_with_email)=(select email from actor)
    union select a.item_id from public.org_private_content_access a where a.user_id=(select id from actor) and a.kind='skill'
  ), verdicts as materialized (
    select w.id,public.skill_access_role(w.id,w.user_id,w.org_id,p_user_id,p_user_email) role
    from candidates c cross join lateral (select item.* from public.skills item where item.id=c.id offset 0) w
    where case when p_workspace is null then true when p_workspace='personal' then w.org_id is null else w.org_id=p_workspace::uuid end
  ) select id,role from verdicts where role is not null;
$$;

create or replace function public.get_skills_overview(
  p_user_id text,
  p_user_email text default null,
  p_type text default null
)
returns table (
  id uuid,
  user_id text,
  org_id uuid,
  access_scope text,
  organization_name text,
  title text,
  type text,
  prompt_md text,
  columns_config jsonb,
  language text,
  practice text,
  jurisdictions text[],
  is_system boolean,
  created_at timestamptz,
  allow_edit boolean,
  is_owner boolean,
  shared_by_name text
)
language sql
stable
set search_path=public,pg_temp
as $$
  with accessible as materialized (
    select w.*,access.role as list_role
    from public.skill_list_access(p_user_id,p_user_email,null) access
    join public.skills w on w.id=access.skill_id
  ), owned as (
    select
      w.id,
      w.user_id::text as user_id,
      w.org_id,
      public.skill_access_scope(w.id, w.org_id, w.visibility) as access_scope,
      (
        select nullif(trim(o.name), '')
        from public.organizations o
        where o.id = w.org_id
      ) as organization_name,
      w.title,
      w.type,
      w.prompt_md,
      w.columns_config,
      w.language,
      w.practice,
      w.jurisdictions,
      false as is_system,
      w.created_at,
      true as allow_edit,
      true as is_owner,
      null::text as shared_by_name,
      0 as sort_bucket
    from accessible w
    where w.user_id::text = p_user_id
      and w.list_role is not null
      and (p_type is null or w.type = p_type)
  ),
  shared as (
    select
      w.id,
      w.user_id::text as user_id,
      w.org_id,
      'shared'::text as access_scope,
      null::text as organization_name,
      w.title,
      w.type,
      w.prompt_md,
      w.columns_config,
      w.language,
      w.practice,
      w.jurisdictions,
      false as is_system,
      w.created_at,
      (ws.role in ('owner', 'editor')) as allow_edit,
      (ws.role = 'owner') as is_owner,
      nullif(trim(up.display_name), '') as shared_by_name,
      1 as sort_bucket
    from public.skill_shares ws
    join accessible w
      on w.id = ws.skill_id
    left join public.user_profiles up
      on up.user_id = ws.shared_by_user_id
    where lower(ws.shared_with_email) = lower(coalesce(p_user_email, ''))
      and w.org_id is null
      and (p_type is null or w.type = p_type)
  ),
  org_shared as (
    -- Skills in an org the caller belongs to. Admins default to Owner and
    -- Members default to Editor; per-skill overrides may narrow either.
    -- Mirrors resolveSkillAccess in routes/skills.ts, so a row's
    -- affordances in the list match what the detail route will allow.
    select
      w.id,
      w.user_id::text as user_id,
      w.org_id,
      public.skill_access_scope(w.id, w.org_id, w.visibility) as access_scope,
      (
        select nullif(trim(o.name), '')
        from public.organizations o
        where o.id = w.org_id
      ) as organization_name,
      w.title,
      w.type,
      w.prompt_md,
      w.columns_config,
      w.language,
      w.practice,
      w.jurisdictions,
      false as is_system,
      w.created_at,
      (w.list_role in ('owner', 'editor')) as allow_edit,
      (w.list_role = 'owner') as is_owner,
      nullif(trim(up.display_name), '') as shared_by_name,
      2 as sort_bucket
    from accessible w
    left join public.user_profiles up
      on up.user_id = w.user_id
    where w.org_id is not null
      and (w.user_id is null or w.user_id::text <> p_user_id)
      and (p_type is null or w.type = p_type)
      and w.list_role is not null
  ),
  visible_skills as (
    select * from owned
    union all
    select * from shared
    union all
    select * from org_shared
  )
  select
    vw.id,
    vw.user_id,
    vw.org_id,
    vw.access_scope,
    vw.organization_name,
    vw.title,
    vw.type,
    vw.prompt_md,
    vw.columns_config,
    vw.language,
    vw.practice,
    vw.jurisdictions,
    vw.is_system,
    vw.created_at,
    vw.allow_edit,
    vw.is_owner,
    vw.shared_by_name
  from visible_skills vw
  order by vw.sort_bucket asc, vw.created_at desc;
$$;

create or replace function public.get_skills_overview(
  p_user_id text,
  p_user_email text,
  p_type text,
  p_scope text,
  p_limit integer,
  p_offset integer,
  p_search_term text,
  p_sort_key text,
  p_sort_direction text,
  p_practice text,
  p_language text,
  p_jurisdiction text,
  p_workspace text default null
)
returns table (
  id uuid,
  user_id text,
  org_id uuid,
  access_scope text,
  organization_name text,
  title text,
  type text,
  prompt_md text,
  columns_config jsonb,
  language text,
  practice text,
  jurisdictions text[],
  is_system boolean,
  created_at timestamptz,
  allow_edit boolean,
  is_owner boolean,
  shared_by_name text
)
language sql
stable
set search_path=public,pg_temp
as $$
  with accessible as materialized (
    select w.*,access.role as list_role
    from public.skill_list_access(p_user_id,p_user_email,p_workspace) access
    join public.skills w on w.id=access.skill_id
  ), owned as (
    select
      w.id, w.user_id::text as user_id, w.org_id,
      public.skill_access_scope(w.id, w.org_id, w.visibility) as access_scope,
      (
        select nullif(trim(o.name), '')
        from public.organizations o
        where o.id = w.org_id
      ) as organization_name,
      w.title, w.type, w.prompt_md,
      w.columns_config, w.language, w.practice, w.jurisdictions,
      false as is_system, w.created_at,
      true as allow_edit, true as is_owner, null::text as shared_by_name,
      0 as sort_bucket
    from accessible w
    where w.user_id::text = p_user_id
      and w.list_role is not null
      and (p_type is null or w.type = p_type)
      and public.workspace_matches(p_workspace, w.org_id)
  ),
  shared as (
    select
      w.id, w.user_id::text as user_id, w.org_id,
      'shared'::text as access_scope, null::text as organization_name,
      w.title, w.type, w.prompt_md,
      w.columns_config, w.language, w.practice, w.jurisdictions,
      false as is_system, w.created_at,
      (ws.role in ('owner', 'editor')) as allow_edit,
      (ws.role = 'owner') as is_owner,
      nullif(trim(up.display_name), '') as shared_by_name,
      1 as sort_bucket
    from public.skill_shares ws
    join accessible w
      on w.id = ws.skill_id
    left join public.user_profiles up
      on up.user_id = ws.shared_by_user_id
    where lower(ws.shared_with_email) = lower(coalesce(p_user_email, ''))
      and w.org_id is null
      and (p_type is null or w.type = p_type)
      and public.workspace_matches(p_workspace, w.org_id)
  ),
  org_shared as (
    -- Skills in an org the caller belongs to. Admins default to Owner and
    -- Members default to Editor; per-skill overrides may narrow either.
    -- Mirrors resolveSkillAccess in routes/skills.ts and the legacy
    -- 3-argument overload. Under the scope filter these rows count as
    -- "shared" — shared-with-me and shared-via-my-org are one bucket from
    -- the caller's point of view.
    select
      w.id, w.user_id::text as user_id, w.org_id,
      public.skill_access_scope(w.id, w.org_id, w.visibility) as access_scope,
      (
        select nullif(trim(o.name), '')
        from public.organizations o
        where o.id = w.org_id
      ) as organization_name,
      w.title, w.type, w.prompt_md,
      w.columns_config, w.language, w.practice, w.jurisdictions,
      false as is_system, w.created_at,
      (w.list_role in ('owner', 'editor')) as allow_edit,
      (w.list_role = 'owner') as is_owner,
      nullif(trim(up.display_name), '') as shared_by_name,
      2 as sort_bucket
    from accessible w
    left join public.user_profiles up
      on up.user_id = w.user_id
    where w.org_id is not null
      and (w.user_id is null or w.user_id::text <> p_user_id)
      and (p_type is null or w.type = p_type)
      and public.workspace_matches(p_workspace, w.org_id)
      and w.list_role is not null
  ),
  visible_skills as (
    select * from owned
    union all
    select * from shared
    union all
    select * from org_shared
  )
  select
    vw.id, vw.user_id, vw.org_id, vw.access_scope, vw.organization_name,
    vw.title, vw.type, vw.prompt_md, vw.columns_config,
    vw.language, vw.practice, vw.jurisdictions, vw.is_system, vw.created_at,
    vw.allow_edit, vw.is_owner, vw.shared_by_name
  from visible_skills vw
  where (
      coalesce(p_scope, 'all') = 'all'
      or (p_scope = 'owned' and vw.sort_bucket = 0)
      or (p_scope = 'shared' and vw.sort_bucket in (1, 2))
      or (p_scope = 'private' and vw.access_scope = 'private')
      or (
        p_scope = 'collaborative'
        and vw.access_scope in ('shared', 'organization')
      )
      or (p_scope = 'public' and vw.access_scope = 'organization')
      or (p_scope = 'nonpublic' and vw.access_scope <> 'organization')
    )
    and (
      p_search_term is null
      or p_search_term = ''
      or lower(vw.title) like
        '%' || replace(replace(replace(lower(p_search_term), '\', '\\'), '%', '\%'), '_', '\_') || '%'
        escape '\'
    )
    and (p_practice is null or vw.practice = p_practice)
    and (p_language is null or vw.language = p_language)
    and (p_jurisdiction is null or vw.jurisdictions @> array[p_jurisdiction])
  order by
    case when p_sort_key = 'name' and p_sort_direction = 'asc' then lower(coalesce(vw.title, '')) else null end asc,
    case when p_sort_key = 'name' and p_sort_direction = 'desc' then lower(coalesce(vw.title, '')) else null end desc,
    case when p_sort_key = 'type' and p_sort_direction = 'asc' then vw.type else null end asc,
    case when p_sort_key = 'type' and p_sort_direction = 'desc' then vw.type else null end desc,
    case when p_sort_key = 'created' and p_sort_direction = 'asc' then vw.created_at else null end asc,
    case when p_sort_key = 'created' and p_sort_direction = 'desc' then vw.created_at else null end desc,
    vw.sort_bucket asc,
    vw.created_at desc,
    vw.id asc
  limit greatest(coalesce(p_limit, 20), 1)
  offset greatest(coalesce(p_offset, 0), 0);
$$;

create or replace function public.get_skill_ids_overview(
  p_user_id text,
  p_user_email text,
  p_type text,
  p_scope text,
  p_search_term text,
  p_practice text,
  p_language text,
  p_jurisdiction text,
  p_limit integer,
  p_offset integer,
  p_workspace text default null
)
returns table (
  id uuid,
  user_id text
)
language sql
stable
set search_path=public,pg_temp
as $$
  with accessible as materialized (
    select w.*,access.role as list_role
    from public.skill_list_access(p_user_id,p_user_email,p_workspace) access
    join public.skills w on w.id=access.skill_id
  ), owned as (
    select
      w.id, w.user_id::text as user_id,
      public.skill_access_scope(w.id, w.org_id, w.visibility) as access_scope,
      w.title, w.practice, w.language, w.jurisdictions,
      w.created_at, 0 as sort_bucket
    from accessible w
    where w.user_id::text = p_user_id
      and w.list_role is not null
      and (p_type is null or w.type = p_type)
      and public.workspace_matches(p_workspace, w.org_id)
  ),
  shared as (
    select
      w.id, w.user_id::text as user_id, 'shared'::text as access_scope,
      w.title, w.practice, w.language, w.jurisdictions,
      w.created_at, 1 as sort_bucket
    from public.skill_shares ws
    join accessible w
      on w.id = ws.skill_id
    where lower(ws.shared_with_email) = lower(coalesce(p_user_email, ''))
      and w.org_id is null
      and (p_type is null or w.type = p_type)
      and public.workspace_matches(p_workspace, w.org_id)
  ),
  org_shared as (
    -- Same org-membership arm as get_skills_overview: the ids RPC must
    -- compute the same visible set, or "select all matching" silently
    -- omits org-shared rows the list view shows.
    select
      w.id, w.user_id::text as user_id, public.skill_access_scope(w.id, w.org_id, w.visibility) as access_scope,
      w.title, w.practice, w.language, w.jurisdictions,
      w.created_at, 2 as sort_bucket
    from accessible w
    where w.org_id is not null
      and (w.user_id is null or w.user_id::text <> p_user_id)
      and (p_type is null or w.type = p_type)
      and public.workspace_matches(p_workspace, w.org_id)
      and w.list_role is not null
  ),
  visible_skills as (
    select * from owned
    union all
    select * from shared
    union all
    select * from org_shared
  )
  select vw.id, vw.user_id
  from visible_skills vw
  where (
      coalesce(p_scope, 'all') = 'all'
      or (p_scope = 'owned' and vw.sort_bucket = 0)
      or (p_scope = 'shared' and vw.sort_bucket in (1, 2))
      or (p_scope = 'private' and vw.access_scope = 'private')
      or (
        p_scope = 'collaborative'
        and vw.access_scope in ('shared', 'organization')
      )
      or (p_scope = 'public' and vw.access_scope = 'organization')
      or (p_scope = 'nonpublic' and vw.access_scope <> 'organization')
    )
    and (
      p_search_term is null
      or p_search_term = ''
      or lower(vw.title) like
        '%' || replace(replace(replace(lower(p_search_term), '\', '\\'), '%', '\%'), '_', '\_') || '%'
        escape '\'
    )
    and (p_practice is null or vw.practice = p_practice)
    and (p_language is null or vw.language = p_language)
    and (p_jurisdiction is null or vw.jurisdictions @> array[p_jurisdiction])
  order by vw.sort_bucket asc, vw.created_at desc, vw.id asc
  limit greatest(coalesce(p_limit, 1000), 1)
  offset greatest(coalesce(p_offset, 0), 0);
$$;

create or replace function public.get_skill_filter_options(
  p_user_id text,
  p_user_email text default null,
  p_type text default null,
  p_scope text default 'all',
  p_workspace text default null
)
returns table (
  practices text[],
  languages text[],
  jurisdictions text[]
)
language sql
stable
set search_path=public,pg_temp
as $$
  with accessible as materialized (
    select w.*,access.role as list_role
    from public.skill_list_access(p_user_id,p_user_email,p_workspace) access
    join public.skills w on w.id=access.skill_id
  ), owned as (
    select w.practice, w.language, w.jurisdictions, 'owned'::text as source
    from accessible w
    where w.user_id::text = p_user_id
      and w.list_role is not null
      and (p_type is null or w.type = p_type)
      and public.workspace_matches(p_workspace, w.org_id)
  ),
  shared as (
    select w.practice, w.language, w.jurisdictions, 'shared'::text as source
    from public.skill_shares ws
    join accessible w on w.id = ws.skill_id
    where lower(ws.shared_with_email) = lower(coalesce(p_user_email, ''))
      and w.org_id is null
      and (p_type is null or w.type = p_type)
      and public.workspace_matches(p_workspace, w.org_id)
  ),
  org_shared as (
    -- Same org-membership arm as get_skills_overview, including the
    -- skill_shares NOT EXISTS dedup, so a row visible via both routes
    -- contributes its options exactly once. Tagged 'shared' to match the
    -- overview's scope bucketing.
    select w.practice, w.language, w.jurisdictions, 'shared'::text as source
    from accessible w
    where w.org_id is not null
      and (w.user_id is null or w.user_id::text <> p_user_id)
      and (p_type is null or w.type = p_type)
      and public.workspace_matches(p_workspace, w.org_id)
      and w.list_role is not null
  ),
  visible as (
    select * from owned
    union all
    select * from shared
    union all
    select * from org_shared
  ),
  scoped as (
    select * from visible
    where coalesce(p_scope, 'all') = 'all' or source = p_scope
  )
  select
    coalesce(
      array_agg(distinct nullif(trim(practice), '') order by nullif(trim(practice), ''))
        filter (where nullif(trim(practice), '') is not null),
      array[]::text[]
    ) as practices,
    coalesce(
      array_agg(distinct nullif(trim(language), '') order by nullif(trim(language), ''))
        filter (where nullif(trim(language), '') is not null),
      array[]::text[]
    ) as languages,
    coalesce(
      (select array_agg(distinct jurisdiction order by jurisdiction)
       from scoped s
       cross join lateral unnest(coalesce(s.jurisdictions, array[]::text[])) jurisdiction
       where nullif(trim(jurisdiction), '') is not null),
      array[]::text[]
    ) as jurisdictions
  from scoped;
$$;

create or replace function public.find_document_text(
  p_user_id text,p_user_email text,p_workspace text,p_scope text,p_query text,
  p_project_id uuid default null,p_document_id uuid default null,p_version_id uuid default null,
  p_limit integer default 10,p_offset integer default 0
) returns jsonb language plpgsql stable security invoker set search_path=public,pg_temp as $$
declare result jsonb; project_allowed boolean; page_limit integer:=least(greatest(coalesce(p_limit,10),1),20);
begin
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
        else public.document_text_access(d.id,p_user_id,p_user_email) end
  ), coverage as (
    select count(*) total_versions,
      count(*) filter(where t.status='ready') indexed_versions,
      count(*) filter(where t.status='failed') failed_versions,
      count(*) filter(where t.status is null or t.status in ('pending','processing')) pending_versions,
      count(*) filter(where t.status='ready' and t.textless_page_count>0) versions_needing_ocr
    -- Each eligible version's text is one primary-key probe (OFFSET 0 keeps
    -- the subquery from being flattened). Joined freely, a reused generic
    -- plan scanned the text table, or its trigram index, across all tenants.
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

create or replace function public.organization_audit_events(p_org_id uuid,p_actor_id uuid,p_actor_email text,p_event_ids uuid[])
returns setof public.audit_events language sql stable set search_path=public,pg_temp as $$
  with events as materialized (
    -- Two arms instead of "p_event_ids is null or a.id = any(p_event_ids)":
    -- this body is planned without parameter values, and an OR across a
    -- parameter test can use neither index. Each arm's parameter test is a
    -- one-time filter, so exactly one arm runs: a page's ids become
    -- primary-key lookups, and only the null form reads the organization.
    select a.* from public.audit_events a where p_event_ids is not null
      and a.id=any(p_event_ids) and a.org_id=p_org_id and exists(
        select 1 from public.active_org_members m where m.org_id=p_org_id and m.user_id=p_actor_id and m.role in ('owner','admin'))
    union all
    select a.* from public.audit_events a where p_event_ids is null and a.org_id=p_org_id and exists(
        select 1 from public.active_org_members m where m.org_id=p_org_id and m.user_id=p_actor_id and m.role in ('owner','admin'))
  ), actor as materialized (
    select public.can_access_org_private_content(p_org_id,p_actor_id) opens_private
  ), documents as materialized (
    select d.* from (select distinct document_id from events where document_id is not null) ids
    join public.documents d on d.id=ids.document_id and d.org_id=p_org_id and d.archived_at is null
  ), chats as materialized (
    select c.*,public.chat_access_role(c.id,c.user_id,c.project_id,c.org_id,p_actor_id::text,p_actor_email) role
    from (select distinct chat_id from events where chat_id is not null) ids
    join public.chats c on c.id=ids.chat_id and c.org_id=p_org_id and c.archived_at is null
  ), reviews as materialized (
    select r.*,public.review_access_role(r.id,r.user_id,r.project_id,r.org_id,p_actor_id::text,p_actor_email) role
    from (select distinct review_id from events where review_id is not null) ids
    join public.tabular_reviews r on r.id=ids.review_id and r.org_id=p_org_id and r.archived_at is null
  ), projects as materialized (
    select p.id,public.project_access_role(p.id,p.user_id,p.org_id,p_actor_id::text,p_actor_email) role
    from (select project_id from events where project_id is not null union select project_id from documents where project_id is not null) ids
    join public.projects p on p.id=ids.project_id and p.org_id=p_org_id
  ), skills as materialized (
    select w.id,public.skill_access_role(w.id,w.user_id,w.org_id,p_actor_id::text,p_actor_email) role
    from (select distinct skill_id from documents where skill_id is not null) ids
    join public.skills w on w.id=ids.skill_id and w.org_id=p_org_id
  ), document_verdicts as materialized (
    select d.id,(p.role is not null or w.role is not null
      or (d.project_id is null and d.skill_id is null and d.user_id=p_actor_id)
      or public.org_private_document_access(d.org_id,d.id,p_actor_id::text)) can_view
    from documents d left join projects p on p.id=d.project_id left join skills w on w.id=d.skill_id
  ), targets as materialized (
    select a.id,
      case when a.document_id is not null then case when d.project_id is not null then 'project' when d.skill_id is not null then 'skill' else 'document' end
        when a.review_id is not null then case when r.project_id is not null then 'project' else 'tabular_review' end
        when a.chat_id is not null then case when c.project_id is not null then 'project' else 'chat' end
        when a.project_id is not null then 'project'
        when a.action in ('org.private_content.opened','org.private_content.closed') then a.detail->>'kind'
        when a.detail->>'skill_id' is not null then 'skill' end kind,
      case when a.document_id is not null then coalesce(d.project_id,d.skill_id,d.id)::text
        when a.review_id is not null then coalesce(r.project_id,r.id)::text
        when a.chat_id is not null then coalesce(c.project_id,c.id)::text
        when a.project_id is not null then p.id::text
        when a.action in ('org.private_content.opened','org.private_content.closed') then a.detail->>'item_id'
        else a.detail->>'skill_id' end item_id
    from events a left join documents d on d.id=a.document_id left join reviews r on r.id=a.review_id
      left join chats c on c.id=a.chat_id left join projects p on p.id=a.project_id
  ), private_descriptors as materialized (
    select target.kind,target.item_id,jsonb_build_object('kind',item.kind,'item_id',item.item_id,
      'has_access',public.org_private_access_role(p_org_id,item.kind,item.item_id,p_actor_id::text) is not null) access
    from (select distinct kind,item_id from targets where item_id is not null) target
    cross join lateral public.org_private_content_item(p_org_id,target.kind,
      case when target.item_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then target.item_id::uuid end) item
    where (select opens_private from actor) and item.user_id is distinct from p_actor_id
  ), scoped as (
    select a.*,pd.access as private_access,(
      pd.access is not null
      or (a.action like 'org.%' and (a.action not in ('org.private_content.opened','org.private_content.closed') or (select opens_private from actor)))
      or a.user_id=p_actor_id or p.role is not null or c.role is not null or r.role is not null or d.can_view
    ) can_view
    from events a left join targets t on t.id=a.id left join private_descriptors pd on pd.kind=t.kind and pd.item_id=t.item_id
      left join projects p on p.id=a.project_id left join chats c on c.id=a.chat_id
      left join reviews r on r.id=a.review_id left join document_verdicts d on d.id=a.document_id
  )
  select (jsonb_populate_record(null::public.audit_events,(to_jsonb(s)-'can_view'-'private_access')||
    case when s.can_view then jsonb_build_object('detail',
      case when s.private_access is null then s.detail-'private_content_access'
        else (coalesce(s.detail,'{}'::jsonb)-'private_content_access')||jsonb_build_object('private_content_access',s.private_access) end)
    else jsonb_build_object('title',null,'detail',null,'project_id',null,'chat_id',null,'review_id',null,'document_id',null) end
  )).* from scoped s;
$$;

create or replace function public.cleanup_removed_org_member_overrides()
returns trigger language plpgsql security definer set search_path = public as $$
declare item record; successor uuid; actor uuid; item_table text; item_title text;
declare snapshot jsonb; active boolean; former_user uuid; needs_reference_fence boolean;
begin
  select deleted_at is null into active from public.organizations where id=old.org_id for update;
  if not found then return old; end if;
  if public.org_is_team(old.org_id) then
    -- The auth row is already gone during an account-deletion cascade.
    select id into former_user from auth.users where id=old.user_id;
    if active then
      successor:=coalesce(nullif(current_setting('mike.departure_successor',true),'')::uuid,
      public.org_default_departure_successor(old.org_id,array[old.user_id]));
      actor:=coalesce(nullif(current_setting('mike.departure_actor',true),'')::uuid,successor);
    end if;
    -- Keep the organization serialization fence (also used by membership
    -- and account deletion). Projects/skills need only affected-root locks.
    -- Grant mutations lock their parent, and grants to the departing member
    -- also lock that membership. Keep the original table/id lock order.
    -- JSON document references do not acquire a document FK lock. A retained
    -- chat/review can therefore hold an uncommitted reference to departing
    -- documents. Only standalone documents (project_id and skill_id null,
    -- archived or not, so an in-flight restore is covered) can be departure
    -- items, so only they need the broad fence over every chat and review.
    -- Project/skill documents follow their root. A document that becomes
    -- standalone while this runs is caught by the re-check after its row lock
    -- below. New document inserts acquire the organization fence, so cannot
    -- appear behind either check.
    select exists(select 1 from public.documents
      where org_id=old.org_id and user_id=old.user_id and project_id is null and skill_id is null)
      into needs_reference_fence;
    perform root.id from public.projects root join (
      select id from public.projects where org_id=old.org_id and user_id=old.user_id
      union select project_id from public.project_org_access_overrides where org_id=old.org_id and user_id=old.user_id and role='owner'
    ) affected on affected.id=root.id
    where root.org_id=old.org_id order by root.id for update of root;
    perform root.id from public.skills root join (
      select id from public.skills where org_id=old.org_id and user_id=old.user_id
      union select skill_id from public.skill_org_access_overrides where org_id=old.org_id and user_id=old.user_id and role='owner'
    ) affected on affected.id=root.id
    where root.org_id=old.org_id order by root.id for update of root;
    if needs_reference_fence then
      perform id from public.chats where org_id=old.org_id order by id for update;
      perform id from public.tabular_reviews where org_id=old.org_id order by id for update;
    else
      perform root.id from public.chats root join (
        select id from public.chats where org_id=old.org_id and user_id=old.user_id
        union select g.chat_id from public.chat_access_grants g join public.user_profiles p on lower(p.email)=g.email
          where p.user_id=old.user_id and g.role='owner'
      ) affected on affected.id=root.id
      where root.org_id=old.org_id order by root.id for update of root;
      perform root.id from public.tabular_reviews root join (
        select id from public.tabular_reviews where org_id=old.org_id and user_id=old.user_id
        union select g.tabular_review_id from public.tabular_review_access_grants g join public.user_profiles p on lower(p.email)=g.email
          where p.user_id=old.user_id and g.role='owner'
      ) affected on affected.id=root.id
      where root.org_id=old.org_id order by root.id for update of root;
    end if;
    perform id from public.documents where org_id=old.org_id and user_id=old.user_id order by id for update;
    -- A move out of a project/skill updates the document row, so any such
    -- move that was in flight at the first check has now committed (or rolled
    -- back) and no new one can start. If it made a document standalone, take
    -- the broad fence now: this rare path locks chats/reviews after documents.
    if not needs_reference_fence and exists(select 1 from public.documents
      where org_id=old.org_id and user_id=old.user_id and project_id is null and skill_id is null) then
      perform id from public.chats where org_id=old.org_id order by id for update;
      perform id from public.tabular_reviews where org_id=old.org_id order by id for update;
    end if;
    -- Deleted organizations cannot transfer work. Archive every departure
    -- item so restoring the organization never exposes ownerless private work.
    select coalesce(jsonb_agg(to_jsonb(i) ||
      case when active then '{}'::jsonb else '{"disposition":"archive"}'::jsonb end),'[]') into snapshot
      from public.org_members_departure_items(old.org_id,array[old.user_id]) i;
    for item in select * from jsonb_to_recordset(snapshot) as x(kind text,item_id uuid,title text,disposition text) loop
      if item.disposition='transfer' then
        if successor is null or successor=old.user_id then
          raise exception 'An organization must keep at least one owner' using errcode='23514';
        end if;
        perform public.assign_org_departure_item(old.org_id,item.kind,item.item_id,successor,actor);
      else
        item_table:=case item.kind when 'project' then 'projects' when 'skill' then 'skills'
          when 'chat' then 'chats' when 'tabular_review' then 'tabular_reviews' else 'documents' end;
        if item.kind='document' then
          select coalesce(v.filename,'Untitled document') into item_title from public.documents d
            left join public.document_versions v on v.id=d.current_version_id where d.id=item.item_id;
        else
          execute format('select coalesce(%I, ''Untitled'') from public.%I where id=$1',
            case when item.kind='project' then 'name' else 'title' end,item_table) into item_title using item.item_id;
        end if;
        insert into public.org_departure_archives(org_id,kind,item_id,former_user_id,title)
          values(old.org_id,item.kind,item.item_id,former_user,item_title) on conflict(kind,item_id) do nothing;
        -- Null creator prevents a re-invited member reclaiming archived work.
        execute format('update public.%I set archived_at=now(),user_id=null where id=$1',item_table) using item.item_id;
        if item.kind='chat' then delete from public.chat_access_grants where chat_id=item.item_id;
        elsif item.kind='tabular_review' then delete from public.tabular_review_access_grants where tabular_review_id=item.item_id;
        end if;
      end if;
      insert into public.org_departure_events(org_id,actor_id,action,detail) values(old.org_id,actor,
        case when item.disposition='transfer' then 'item.transferred' else 'item.archived' end,
        jsonb_build_object('kind',item.kind,'item_id',item.item_id,'assigned_to',case when item.disposition='transfer' then successor end));
    end loop;
    insert into public.org_departure_events(org_id,actor_id,action,detail)
      values(old.org_id,actor,'member.departed',jsonb_build_object('transferred',
        (select count(*) from jsonb_array_elements(snapshot) x where x->>'disposition'='transfer'),
        'archived',(select count(*) from jsonb_array_elements(snapshot) x where x->>'disposition'='archive')));
  end if;
  if public.org_is_team(old.org_id) then
    update public.projects set user_id=null where org_id=old.org_id and user_id=old.user_id;
    update public.skills set user_id=null where org_id=old.org_id and user_id=old.user_id;
    update public.chats set user_id=null where org_id=old.org_id and user_id=old.user_id;
    update public.tabular_reviews set user_id=null where org_id=old.org_id and user_id=old.user_id;
    update public.documents set user_id=null where org_id=old.org_id and user_id=old.user_id;
  end if;
  delete from public.project_org_access_overrides where org_id=old.org_id and user_id=old.user_id;
  delete from public.skill_org_access_overrides where org_id=old.org_id and user_id=old.user_id;
  delete from public.chat_access_grants g using public.chats c,public.user_profiles p
    where g.chat_id=c.id and c.org_id=old.org_id and p.user_id=old.user_id and g.email=lower(p.email);
  delete from public.tabular_review_access_grants g using public.tabular_reviews r,public.user_profiles p
    where g.tabular_review_id=r.id and r.org_id=old.org_id and p.user_id=old.user_id and g.email=lower(p.email);
  return old;
end;
$$;

create or replace function public.get_tabular_reviews_overview(
  p_user_id text,
  p_user_email text default null,
  p_project_id text default null
)
returns table (
  id uuid,
  project_id uuid,
  user_id text,
  title text,
  columns_config jsonb,
  document_ids jsonb,
  skill_id uuid,
  created_at timestamptz,
  updated_at timestamptz,
  is_owner boolean,
  access_role text,
  document_count integer
)
language sql
stable
as $$
  select *
  from public.get_tabular_reviews_overview(
    p_user_id, p_user_email, p_project_id, 'all', 2147483647, 0,
    null, 'created', 'desc'
  );
$$;

-- The dropped functions lost their privileges with them.
grant execute on function public.skill_access_role(uuid, uuid, uuid, text, text)
  to service_role;
revoke all on function public.skill_is_ownerless(uuid, uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.skill_is_ownerless(uuid, uuid, uuid)
  to service_role;
revoke all on function public.replace_mike_skills(text, jsonb)
  from public, anon, authenticated;
revoke all on function public.install_missing_default_skills(text)
  from public, anon, authenticated;
revoke all on function public.install_missing_default_skills(text, jsonb)
  from public, anon, authenticated;
grant execute
  on function public.replace_mike_skills(text, jsonb)
  to service_role;
grant execute
  on function public.install_missing_default_skills(text)
  to service_role;
grant execute
  on function public.install_missing_default_skills(text, jsonb)
  to service_role;
revoke all on function public.skill_access_role(uuid,uuid,uuid,text,text) from public,anon,authenticated;
grant execute on function public.skill_access_role(uuid,uuid,uuid,text,text) to service_role;
revoke all on function public.skill_list_access(text,text,text) from public,anon,authenticated;
grant execute on function public.skill_list_access(text,text,text) to service_role;

-- Triggers that pass the item kind as an argument.
drop trigger if exists org_archive_cleanup on public.skills;
create trigger org_archive_cleanup after delete on public.skills for each row execute function public.org_archive_deleted_item('skill');

drop trigger if exists clear_org_private_item_access on public.skills;
create trigger clear_org_private_item_access after update or delete on public.skills
  for each row execute function public.clear_org_private_item_access('skill');

-- Stored values that named the old concept.

alter table public.documents drop constraint if exists documents_library_kind_check;
update public.documents set library_kind = 'skill_asset'
where library_kind = 'workflow_asset';
alter table public.documents add constraint documents_library_kind_check
  check (library_kind in ('file', 'template', 'skill_asset'));

alter table public.upload_sessions drop constraint if exists upload_sessions_purpose_check;
update public.upload_sessions
set purpose = replace(purpose, 'workflow_reference_', 'skill_reference_')
where purpose in ('workflow_reference_create', 'workflow_reference_replace');
update public.upload_sessions
set destination = (destination - 'workflow_id')
  || case when destination ? 'workflow_id'
       then jsonb_build_object('skill_id', destination -> 'workflow_id') else '{}'::jsonb end
  || case when destination ->> 'scope' = 'workflow'
       then jsonb_build_object('scope', 'skill') else '{}'::jsonb end
where destination ? 'workflow_id' or destination ->> 'scope' = 'workflow';
alter table public.upload_sessions add constraint upload_sessions_purpose_check check (
  purpose in (
    'document_create',
    'document_version_create',
    'document_version_replace',
    'skill_reference_create',
    'skill_reference_replace'
  )
);

alter table public.org_departure_archives
  drop constraint if exists org_departure_archives_kind_check;
update public.org_departure_archives set kind = 'skill' where kind = 'workflow';
alter table public.org_departure_archives add constraint org_departure_archives_kind_check
  check (kind in ('project','skill','chat','tabular_review','document'));

alter table public.org_private_content_access
  drop constraint if exists org_private_content_access_kind_check;
update public.org_private_content_access set kind = 'skill' where kind = 'workflow';
alter table public.org_private_content_access add constraint org_private_content_access_kind_check
  check (kind in ('project','skill','chat','tabular_review','document'));

-- Departure and audit history name the item kind, and the applied skill, in
-- their detail.
update public.org_departure_events
set detail = detail || jsonb_build_object('kind', 'skill')
where jsonb_typeof(detail) = 'object' and detail ->> 'kind' = 'workflow';

update public.audit_events
set action = case when action = 'workflow.applied' then 'skill.applied' else action end,
  surface = case when surface = 'workflows' then 'skills' else surface end,
  detail = case when jsonb_typeof(detail) = 'object' then
      (detail - 'workflow_id')
      || case when detail ? 'workflow_id'
           then jsonb_build_object('skill_id', detail -> 'workflow_id') else '{}'::jsonb end
      || case when detail ->> 'kind' = 'workflow'
           then jsonb_build_object('kind', 'skill') else '{}'::jsonb end
    else detail end
where action = 'workflow.applied' or surface = 'workflows'
  or (jsonb_typeof(detail) = 'object'
    and (detail ? 'workflow_id' or detail ->> 'kind' = 'workflow'));

-- Saved answers record an applied skill as an event, at the top level or
-- inside a subagent's own events.
create function pg_temp.rename_applied_events(events jsonb)
returns jsonb language plpgsql immutable as $$
begin
  if jsonb_typeof(events) is distinct from 'array' then
    return events;
  end if;
  return coalesce((
    select jsonb_agg(
      case
        when jsonb_typeof(event) <> 'object' then event
        when event ->> 'type' = 'workflow_applied' then
          (event - 'workflow_id') || jsonb_build_object('type', 'skill_applied')
          || case when event ? 'workflow_id'
               then jsonb_build_object('skill_id', event -> 'workflow_id') else '{}'::jsonb end
        when event ? 'events' then
          jsonb_set(event, '{events}', pg_temp.rename_applied_events(event -> 'events'))
        else event
      end
      order by position)
    from jsonb_array_elements(events) with ordinality as item(event, position)
  ), '[]'::jsonb);
end;
$$;

-- chat_messages_touch_chat would mark every rewritten chat as just updated.
alter table public.chat_messages disable trigger chat_messages_touch_chat;
update public.chat_messages
set content = pg_temp.rename_applied_events(content)
where jsonb_path_exists(content, '$.** ? (@.type == "workflow_applied")');
alter table public.chat_messages enable trigger chat_messages_touch_chat;

update public.word_chat_messages
set content = pg_temp.rename_applied_events(content)
where jsonb_path_exists(content, '$.** ? (@.type == "workflow_applied")');

-- Audit jobs queued by the previous release carry the same events.
update public.db_jobs
set payload = jsonb_set(payload, '{events}', pg_temp.rename_applied_events(payload -> 'events'))
where kind = 'audit.chat_turn' and status in ('pending', 'running')
  and jsonb_path_exists(payload -> 'events', '$.** ? (@.type == "workflow_applied")');

drop function pg_temp.rename_applied_events(jsonb);

-- Default quick-action prompts, where nobody has reworded them.
update public.quick_actions
set prompt = replace(prompt, 'Execute this workflow on', 'Execute this skill on')
where prompt in (
  'Execute this workflow on the selected documents.',
  'Execute this workflow on this Word document.'
);
update public.mike_skills
set quick_action_prompt = 'Execute this skill on the selected documents.'
where quick_action_prompt = 'Execute this workflow on the selected documents.';
update public.mike_skills
set word_quick_action_prompt = 'Execute this skill on this Word document.'
where word_quick_action_prompt = 'Execute this workflow on this Word document.';

notify pgrst, 'reload schema';
