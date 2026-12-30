-- Migration date: 2026-12-29

-- Tabular reviews, as the signed-in user.
--
-- Opens the review tables to the `authenticated` role behind row-level
-- security, closes the permission tables (direct grants, legacy shares) and
-- routes their reads and writes through guarded functions, and binds every
-- review function that trusted a p_user_id / p_user_email to the caller.
--
-- The rules encoded here are the application's (src/lib/access.ts
-- ensureReviewAccess, src/lib/permissions.ts, src/modules/tabular):
--
--   * A review in a project takes the caller's project role. A standalone
--     review in a team organization is its author's (while a member) plus
--     named grants to members. A personal review is its creator's plus direct
--     grants by email. The verdict is authz.review_role / authz.review_ids
--     (public.review_access_role / review_list_access).
--   * Viewers read. Editors change content: the review's settings, rows,
--     cells, generation lease, and their own assistant chats. Owners manage
--     access and delete the review. Moving a review between projects is its
--     creator's.
--   * Review access is not document access. A row (and its sources and
--     cells) is visible only when the caller can read every source document
--     feeding it (filterReadableReviewRows), and nothing can attach a
--     document the caller cannot read (filterAccessibleDocumentIds).
--
-- Depends on 20261229_11_authz_request_identity.sql.
-- Safe to re-run.

-- ---------------------------------------------------------------------------
-- Verdict helpers for the review tables
-- ---------------------------------------------------------------------------

-- Reviews the caller may change: editor or owner.
create or replace function authz.editable_review_ids()
returns setof uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  return query
    select a.review_id
    from public.review_list_access(authz.uid()::text, authz.email(), null, null) a
    where a.role in ('owner', 'editor');
end;
$$;

-- The caller's role on a review row given its columns rather than its id.
-- For policies that judge a row the statement is writing (or has just
-- written), which a lookup by id cannot see yet. Never trust it for a row the
-- caller supplies unless the policy also pins user_id to the caller.
create or replace function authz.review_row_role(
  p_review_id uuid,
  p_user_id uuid,
  p_project_id uuid,
  p_org_id uuid,
  p_archived_at timestamptz
)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when p_archived_at is not null then null
    else public.review_access_role(
      p_review_id, p_user_id, p_project_id, p_org_id,
      authz.uid()::text, authz.email()
    )
  end;
$$;

-- Rows of the reviews the caller can open that the caller may NOT see: at
-- least one source document is unreadable to them. A row's sources are its
-- tabular_review_row_sources, or its document_id when it has none.
--
-- Set-based so a policy evaluates it once per statement. A document in a
-- project is settled by the caller's project set (authz.project_ids: the
-- list twin of the project verdict authz.document_role applies to it), and
-- the caller's own standalone file is readable outright. Only the remaining
-- documents (skill files, other people's standalone files) go through
-- authz.document_role, once per distinct document.
create or replace function authz.hidden_review_row_ids()
returns setof uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  return query
    with reviews as materialized (
      select r.id
      from public.tabular_reviews r
      where r.id in (select authz.review_ids())
    ),
    member_orgs as materialized (
      select authz.org_ids() as org_id
    ),
    member_projects as materialized (
      select authz.project_ids() as project_id
    ),
    sources as materialized (
      select rr.id as row_id,
        coalesce(s.document_id, rr.document_id) as document_id
      from reviews rv
      join public.tabular_review_rows rr on rr.review_id = rv.id
      left join public.tabular_review_row_sources s on s.row_id = rr.id
    ),
    classified as materialized (
      select src.row_id,
        src.document_id,
        case
          when d.org_id is not null and o.deleted_at is not null then 'hidden'
          when d.project_id is not null then
            case when d.project_id in (select mp.project_id from member_projects mp)
              then 'readable' else 'hidden' end
          when d.skill_id is null
            and d.user_id = authz.uid()
            and (
              d.org_id is null
              or o.kind <> 'team'
              or d.org_id in (select m.org_id from member_orgs m)
            ) then 'readable'
          else 'unsettled'
        end as verdict
      from sources src
      join public.documents d on d.id = src.document_id
      left join public.organizations o on o.id = d.org_id
    ),
    -- Materialized so the per-document verdict runs only on these, never
    -- pushed down onto a scan of every document.
    verdicts as materialized (
      select v.document_id, authz.document_role(v.document_id) as role
      from (
        select distinct c.document_id from classified c where c.verdict = 'unsettled'
      ) v
    )
    select c.row_id from classified c where c.verdict = 'hidden'
    union
    select c.row_id
    from classified c
    join verdicts v on v.document_id = c.document_id
    where c.verdict = 'unsettled' and v.role is null;
end;
$$;

-- Rows the caller can see (in a review they can open, every source readable).
create or replace function authz.review_row_ids()
returns setof uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  return query
    select rr.id
    from public.tabular_review_rows rr
    where rr.review_id in (select authz.review_ids())
      and not (rr.id in (select authz.hidden_review_row_ids()));
end;
$$;

-- Rows the caller can see in a review they may change.
create or replace function authz.editable_review_row_ids()
returns setof uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  return query
    select rr.id
    from public.tabular_review_rows rr
    where rr.review_id in (select authz.editable_review_ids())
      and not (rr.id in (select authz.hidden_review_row_ids()));
end;
$$;

-- A team organization (not personal, not deleted) the caller belongs to.
create or replace function authz.team_org_member(p_org_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.organizations o
    where o.id = p_org_id
      and o.kind = 'team'
      and o.deleted_at is null
  ) and authz.org_role(p_org_id) is not null;
$$;

-- p_org_id when it names a team organization, otherwise null (no
-- organization, or a personal one): the review's workspace (teamOrgIdOf).
create or replace function authz.team_org_of(p_org_id uuid)
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select o.id
  from public.organizations o
  where o.id = p_org_id
    and o.kind <> 'personal';
$$;

-- Assistant chats in reviews the caller can open (read is collaborative).
create or replace function authz.review_chat_ids()
returns setof uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  return query
    select c.id
    from public.tabular_review_chats c
    where c.review_id in (select authz.review_ids());
end;
$$;

-- The caller's own chats in reviews they may change: where they post turns.
create or replace function authz.own_editable_review_chat_ids()
returns setof uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  return query
    select c.id
    from public.tabular_review_chats c
    where c.user_id = authz.uid()
      and c.review_id in (select authz.editable_review_ids());
end;
$$;

-- Whether a message belongs to a chat (memory_input_message_id must point
-- into the same thread).
create or replace function authz.review_chat_message_in_chat(
  p_message_id uuid,
  p_chat_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.tabular_review_chat_messages m
    where m.id = p_message_id
      and m.chat_id = p_chat_id
  );
$$;

revoke all on function
  authz.editable_review_ids(),
  authz.review_row_role(uuid, uuid, uuid, uuid, timestamptz),
  authz.hidden_review_row_ids(),
  authz.review_row_ids(),
  authz.editable_review_row_ids(),
  authz.team_org_member(uuid),
  authz.team_org_of(uuid),
  authz.review_chat_ids(),
  authz.own_editable_review_chat_ids(),
  authz.review_chat_message_in_chat(uuid, uuid)
from public, anon;

grant execute on function
  authz.editable_review_ids(),
  authz.review_row_role(uuid, uuid, uuid, uuid, timestamptz),
  authz.hidden_review_row_ids(),
  authz.review_row_ids(),
  authz.editable_review_row_ids(),
  authz.team_org_member(uuid),
  authz.team_org_of(uuid),
  authz.review_chat_ids(),
  authz.own_editable_review_chat_ids(),
  authz.review_chat_message_in_chat(uuid, uuid)
to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Triggers on tabular_reviews, now fired by user requests
-- ---------------------------------------------------------------------------
--
-- The shared trigger functions these replace on this table
-- (sync_project_child_org_id, require_active_organization,
-- cleanup_inherited_direct_grants, clear_org_private_item_access,
-- org_archive_deleted_item) are security invoker: as the user they would read
-- projects/organizations FOR KEY SHARE (needs UPDATE rights the user does not
-- hold) or delete from tables the user cannot touch. These are their
-- tabular_reviews branches as security definer functions with a fixed
-- search_path. Each acts only on the row being written, which the policies
-- below have already limited to what the caller may write.

create or replace function public.tabular_reviews_sync_project_org()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  parent_org_id uuid;
begin
  if new.project_id is null then
    return new;
  end if;
  select p.org_id into parent_org_id
  from public.projects p
  where p.id = new.project_id
  for key share;
  if not found then
    raise exception 'Project not found' using errcode = '23503';
  end if;
  new.org_id := parent_org_id;
  return new;
end;
$$;

create or replace function public.tabular_reviews_require_active_org()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and old.org_id is not null then
    perform 1 from public.organizations
    where id = old.org_id and deleted_at is null
    for key share;
    if not found then
      raise exception 'Organization is unavailable' using errcode = '23514';
    end if;
  end if;
  if new.org_id is not null then
    perform 1 from public.organizations
    where id = new.org_id and deleted_at is null
    for key share;
    if not found then
      raise exception 'Organization is unavailable' using errcode = '23514';
    end if;
  end if;
  return new;
end;
$$;

create or replace function public.tabular_reviews_cleanup_direct_grants()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.project_id is not null then
    delete from public.tabular_review_access_grants
    where tabular_review_id = new.id;
  end if;
  return new;
end;
$$;

create or replace function public.tabular_reviews_clear_private_access()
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
    where kind = 'tabular_review' and item_id = old.id;
  end if;
  return coalesce(new, old);
end;
$$;

create or replace function public.tabular_reviews_archive_cleanup()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.org_departure_archives
  where kind = 'tabular_review' and item_id = old.id;
  return old;
end;
$$;

-- What a user's own write to a review may change beyond what the column
-- grants and policies already decide (updateTabularReview / createTabularReview):
--
--   * document_ids: every document added must be one the caller can read and,
--     unless it is a skill's file, in the review's workspace; a document the
--     caller cannot read can be neither added nor removed (hidden sources are
--     preserved for the collaborators who can read them). A move into another
--     workspace takes every document with it, so all of them must belong there.
--   * project_id / org_id: only the review's creator moves it (or, once the
--     creator's account is gone, its owner), and a team organization's review
--     stays in that organization.
--   * skill_id: a skill the caller can open.
--   * updated_at is the server's clock.
--
-- The worker and other trusted callers are not restricted.
create or replace function public.tabular_reviews_user_write_guard()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_new_ids text[];
  v_old_ids text[] := '{}';
  v_added text[];
  v_removed text[];
  v_check_workspace text[];
  v_old_ws uuid;
  v_new_ws uuid;
  v_id text;
begin
  if authz.is_trusted_caller() then
    return new;
  end if;

  if new.document_ids is not null and jsonb_typeof(new.document_ids) <> 'array' then
    raise exception 'document_ids must be an array' using errcode = '22023';
  end if;
  select coalesce(array_agg(distinct e), '{}') into v_new_ids
  from jsonb_array_elements_text(coalesce(new.document_ids, '[]'::jsonb)) e;

  v_new_ws := authz.team_org_of(new.org_id);

  if tg_op = 'INSERT' then
    new.created_at := now();
    new.updated_at := now();
    if new.skill_id is not null and authz.skill_role(new.skill_id) is null then
      raise exception 'skill not available' using errcode = '42501';
    end if;
    v_added := v_new_ids;
    v_removed := '{}';
    v_check_workspace := v_new_ids;
  else
    -- A write that sets updated_at gets the server's time; a lease renewal
    -- (which leaves it alone) keeps it, so a client's expected_updated_at
    -- is not made stale by a running generation's heartbeat.
    if new.updated_at is distinct from old.updated_at then
      new.updated_at := now();
    end if;
    if old.document_ids is not null and jsonb_typeof(old.document_ids) = 'array' then
      select coalesce(array_agg(distinct e), '{}') into v_old_ids
      from jsonb_array_elements_text(old.document_ids) e;
    end if;
    v_old_ws := authz.team_org_of(old.org_id);

    if new.project_id is distinct from old.project_id
       or new.org_id is distinct from old.org_id then
      -- IS NOT TRUE: with no creator (user_id cleared on departure) and no
      -- role the test is null, and a null IF condition would let it through.
      if (
        old.user_id = authz.uid()
        or (old.user_id is null and authz.review_role(old.id) = 'owner')
      ) is not true then
        raise exception 'Only the review''s creator can move a review'
          using errcode = '42501';
      end if;
      if v_old_ws is not null and new.org_id is distinct from v_old_ws then
        raise exception 'This review belongs to an organization and can only be moved to a project in the same organization.'
          using errcode = '42501';
      end if;
      if new.project_id is null and new.org_id is distinct from v_old_ws then
        raise exception 'A standalone review stays in its workspace'
          using errcode = '42501';
      end if;
    end if;

    -- Regrouping deletes the review's rows and rebuilds them from
    -- document_ids as the caller. Rows over a document the caller cannot read
    -- would survive in the old grouping, and that document would get no row
    -- in the new one, so only an editor who can read them all may regroup.
    if new.document_grouping is distinct from old.document_grouping and (
      exists (
        select 1 from public.documents d
        where d.id in (
            select x::uuid from unnest(v_new_ids) x
            where x ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          )
          and authz.document_role(d.id) is null
      )
      or exists (
        select 1 from public.tabular_review_rows rr
        where rr.review_id = old.id
          and rr.id in (select authz.hidden_review_row_ids())
      )
    ) then
      raise exception 'Only an editor who can read every document in the review can change its grouping'
        using errcode = '42501';
    end if;

    select coalesce(array_agg(x), '{}') into v_added
    from unnest(v_new_ids) x where not (x = any (v_old_ids));
    select coalesce(array_agg(x), '{}') into v_removed
    from unnest(v_old_ids) x where not (x = any (v_new_ids));
    v_check_workspace := case
      when v_new_ws is distinct from v_old_ws then v_new_ids
      else v_added
    end;
  end if;

  foreach v_id in array v_added loop
    if v_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       or authz.document_role(v_id::uuid) is null then
      raise exception 'A document in document_ids is not available'
        using errcode = '42501';
    end if;
  end loop;

  foreach v_id in array v_removed loop
    if v_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       or authz.document_role(v_id::uuid) is null then
      raise exception 'A document you cannot read cannot be removed from the review'
        using errcode = '42501';
    end if;
  end loop;

  if exists (
    select 1
    from public.documents d
    left join public.projects p on p.id = d.project_id
    where d.id::text = any (v_check_workspace)
      and d.skill_id is null
      and authz.team_org_of(
        case when d.project_id is not null then p.org_id else d.org_id end
      ) is distinct from v_new_ws
  ) then
    raise exception 'One or more of those documents belong to a different workspace.'
      using errcode = '22023';
  end if;

  return new;
end;
$$;

revoke all on function
  public.tabular_reviews_sync_project_org(),
  public.tabular_reviews_require_active_org(),
  public.tabular_reviews_cleanup_direct_grants(),
  public.tabular_reviews_clear_private_access(),
  public.tabular_reviews_archive_cleanup(),
  public.tabular_reviews_user_write_guard()
from public, anon, authenticated;

drop trigger if exists tabular_reviews_sync_project_org on public.tabular_reviews;

create trigger tabular_reviews_sync_project_org
  before insert or update of project_id, org_id on public.tabular_reviews
  for each row execute function public.tabular_reviews_sync_project_org();

drop trigger if exists require_active_organization on public.tabular_reviews;

create trigger require_active_organization
  before insert or update of org_id on public.tabular_reviews
  for each row execute function public.tabular_reviews_require_active_org();

drop trigger if exists tabular_reviews_cleanup_direct_grants on public.tabular_reviews;

create trigger tabular_reviews_cleanup_direct_grants
  after insert or update of project_id, org_id on public.tabular_reviews
  for each row execute function public.tabular_reviews_cleanup_direct_grants();

drop trigger if exists clear_org_private_item_access on public.tabular_reviews;

create trigger clear_org_private_item_access
  after delete or update on public.tabular_reviews
  for each row execute function public.tabular_reviews_clear_private_access();

drop trigger if exists org_archive_cleanup on public.tabular_reviews;

create trigger org_archive_cleanup
  after delete on public.tabular_reviews
  for each row execute function public.tabular_reviews_archive_cleanup();

-- Named to fire after tabular_reviews_sync_project_org (BEFORE triggers run in
-- name order), so it sees the organization the project assigns.
drop trigger if exists tabular_reviews_user_write_guard on public.tabular_reviews;

create trigger tabular_reviews_user_write_guard
  before insert or update on public.tabular_reviews
  for each row execute function public.tabular_reviews_user_write_guard();

-- The cell revision stamp touches no table; it never needs to be callable.
revoke all on function public.stamp_tabular_cell_revision() from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- tabular_reviews (open)
-- ---------------------------------------------------------------------------
--
-- Server-owned and not writable by users: archived_at (departure archive),
-- active_generation_id / generation_lease_expires_at (the lease, changed only
-- through begin/renew/finish_tabular_review_generation), user_id after
-- creation, created_at, practice, skill_id after creation.

revoke all on public.tabular_reviews from anon, authenticated;
grant select, delete on public.tabular_reviews to authenticated;
grant insert (user_id, title, model, columns_config, document_ids, skill_id,
  document_grouping, project_id, org_id)
  on public.tabular_reviews to authenticated;
grant update (title, model, columns_config, document_ids, document_grouping,
  project_id, org_id, updated_at)
  on public.tabular_reviews to authenticated;

alter table public.tabular_reviews enable row level security;

-- Viewers and up. The second branch admits the caller's own row the
-- statement has just written (insert ... returning), which the set of
-- reviews computed for the statement cannot contain yet.
drop policy if exists tabular_reviews_select_member on public.tabular_reviews;

create policy tabular_reviews_select_member on public.tabular_reviews
  for select to authenticated
  using (
    id in (select authz.review_ids())
    or (
      user_id = (select authz.uid())
      and authz.review_row_role(id, user_id, project_id, org_id, archived_at) is not null
    )
  );

-- createTabularReview: the caller is the creator; in a project they must be
-- an editor there; standalone, Personal or a team organization they belong to.
drop policy if exists tabular_reviews_insert_creator on public.tabular_reviews;

create policy tabular_reviews_insert_creator on public.tabular_reviews
  for insert to authenticated
  with check (
    user_id = (select authz.uid())
    and archived_at is null
    and active_generation_id is null
    and generation_lease_expires_at is null
    and (
      (project_id is not null
        and authz.role_at_least(authz.project_role(project_id), 'editor'))
      or (project_id is null
        and (org_id is null or authz.team_org_member(org_id)))
    )
  );

-- updateTabularReview: content.edit on the review now, and still editor on
-- the row as written (a move needs write access where it lands).
drop policy if exists tabular_reviews_update_editor on public.tabular_reviews;

create policy tabular_reviews_update_editor on public.tabular_reviews
  for update to authenticated
  using (id in (select authz.editable_review_ids()))
  with check (
    authz.role_at_least(
      authz.review_row_role(id, user_id, project_id, org_id, archived_at),
      'editor'
    )
  );

-- deleteTabularReview: container.delete (owner). The creator may also delete
-- a review they can still edit, which createTabularReview's rollback and
-- clearAccountData rely on.
drop policy if exists tabular_reviews_delete_owner on public.tabular_reviews;

create policy tabular_reviews_delete_owner on public.tabular_reviews
  for delete to authenticated
  using (
    authz.review_role(id) = 'owner'
    or (
      user_id = (select authz.uid())
      and authz.role_at_least(authz.review_role(id), 'editor')
    )
  );

-- ---------------------------------------------------------------------------
-- tabular_review_access_grants, tabular_review_legacy_shares (closed)
-- ---------------------------------------------------------------------------
--
-- Permission rows. Read and written only through the functions below.

revoke all on public.tabular_review_access_grants from anon, authenticated;
revoke all on public.tabular_review_legacy_shares from anon, authenticated;
alter table public.tabular_review_access_grants enable row level security;
alter table public.tabular_review_legacy_shares enable row level security;

-- ---------------------------------------------------------------------------
-- tabular_review_rows (open)
-- ---------------------------------------------------------------------------

revoke all on public.tabular_review_rows from anon, authenticated;
grant select, delete on public.tabular_review_rows to authenticated;
grant insert (review_id, label, row_type, folder_id, library_folder_id,
  document_id, sort_index)
  on public.tabular_review_rows to authenticated;
grant update (sort_index) on public.tabular_review_rows to authenticated;

alter table public.tabular_review_rows enable row level security;

drop policy if exists tabular_review_rows_select_member on public.tabular_review_rows;

create policy tabular_review_rows_select_member on public.tabular_review_rows
  for select to authenticated
  using (
    review_id in (select authz.review_ids())
    and not (id in (select authz.hidden_review_row_ids()))
  );

-- A row may name only a document the caller can read (no confused deputy:
-- attaching a document to a review one can edit must not expose it).
drop policy if exists tabular_review_rows_insert_editor on public.tabular_review_rows;

create policy tabular_review_rows_insert_editor on public.tabular_review_rows
  for insert to authenticated
  with check (
    review_id in (select authz.editable_review_ids())
    and (document_id is null or authz.document_role(document_id) is not null)
  );

drop policy if exists tabular_review_rows_update_editor on public.tabular_review_rows;

create policy tabular_review_rows_update_editor on public.tabular_review_rows
  for update to authenticated
  using (
    review_id in (select authz.editable_review_ids())
    and not (id in (select authz.hidden_review_row_ids()))
  )
  with check (review_id in (select authz.editable_review_ids()));

drop policy if exists tabular_review_rows_delete_editor on public.tabular_review_rows;

create policy tabular_review_rows_delete_editor on public.tabular_review_rows
  for delete to authenticated
  using (
    review_id in (select authz.editable_review_ids())
    and not (id in (select authz.hidden_review_row_ids()))
  );

-- ---------------------------------------------------------------------------
-- tabular_review_row_sources (open: read and insert)
-- ---------------------------------------------------------------------------

revoke all on public.tabular_review_row_sources from anon, authenticated;
grant select on public.tabular_review_row_sources to authenticated;
grant insert (row_id, document_id, sort_index)
  on public.tabular_review_row_sources to authenticated;

alter table public.tabular_review_row_sources enable row level security;

drop policy if exists tabular_review_row_sources_select_member on public.tabular_review_row_sources;

create policy tabular_review_row_sources_select_member on public.tabular_review_row_sources
  for select to authenticated
  using (row_id in (select authz.review_row_ids()));

drop policy if exists tabular_review_row_sources_insert_editor on public.tabular_review_row_sources;

create policy tabular_review_row_sources_insert_editor on public.tabular_review_row_sources
  for insert to authenticated
  with check (
    row_id in (select authz.editable_review_row_ids())
    and authz.document_role(document_id) is not null
  );

-- ---------------------------------------------------------------------------
-- tabular_cells (open)
-- ---------------------------------------------------------------------------
--
-- Editors write cells: the synchronous generation, clear-cells and
-- regenerate-cell all run in the request as the user. Viewers cannot.
-- cache_revision is the server's (stamped by trigger); citations and content
-- cannot be set on insert.

revoke all on public.tabular_cells from anon, authenticated;
grant select, delete on public.tabular_cells to authenticated;
grant insert (review_id, row_id, document_id, column_index, status, generation_id)
  on public.tabular_cells to authenticated;
grant update (content, status, generation_id)
  on public.tabular_cells to authenticated;

alter table public.tabular_cells enable row level security;

drop policy if exists tabular_cells_select_member on public.tabular_cells;

create policy tabular_cells_select_member on public.tabular_cells
  for select to authenticated
  using (
    review_id in (select authz.review_ids())
    and not (row_id in (select authz.hidden_review_row_ids()))
  );

-- The cell's row must be a visible row of the same review, carrying the same
-- document.
drop policy if exists tabular_cells_insert_editor on public.tabular_cells;

create policy tabular_cells_insert_editor on public.tabular_cells
  for insert to authenticated
  with check (
    review_id in (select authz.editable_review_ids())
    and not (row_id in (select authz.hidden_review_row_ids()))
    and status in ('pending', 'generating', 'done', 'error')
    and exists (
      select 1
      from public.tabular_review_rows r
      where r.id = tabular_cells.row_id
        and r.review_id = tabular_cells.review_id
        and r.document_id is not distinct from tabular_cells.document_id
    )
  );

drop policy if exists tabular_cells_update_editor on public.tabular_cells;

create policy tabular_cells_update_editor on public.tabular_cells
  for update to authenticated
  using (
    review_id in (select authz.editable_review_ids())
    and not (row_id in (select authz.hidden_review_row_ids()))
  )
  with check (
    review_id in (select authz.editable_review_ids())
    and status in ('pending', 'generating', 'done', 'error')
  );

drop policy if exists tabular_cells_delete_editor on public.tabular_cells;

create policy tabular_cells_delete_editor on public.tabular_cells
  for delete to authenticated
  using (
    review_id in (select authz.editable_review_ids())
    and not (row_id in (select authz.hidden_review_row_ids()))
  );

-- ---------------------------------------------------------------------------
-- tabular_review_chats (open)
-- ---------------------------------------------------------------------------
--
-- Every member of the review reads every thread. A thread is started by an
-- editor and is its creator's: only the creator renames, re-models or deletes
-- it (ensureReviewChatWriteAccess), or the review's owner once the creator's
-- account is gone (creatorScopedAllowed).

revoke all on public.tabular_review_chats from anon, authenticated;
grant select, delete on public.tabular_review_chats to authenticated;
grant insert (review_id, user_id, title, model, reasoning_level)
  on public.tabular_review_chats to authenticated;
grant update (title, model, reasoning_level, updated_at)
  on public.tabular_review_chats to authenticated;

alter table public.tabular_review_chats enable row level security;

drop policy if exists tabular_review_chats_select_member on public.tabular_review_chats;

create policy tabular_review_chats_select_member on public.tabular_review_chats
  for select to authenticated
  using (review_id in (select authz.review_ids()));

drop policy if exists tabular_review_chats_insert_editor on public.tabular_review_chats;

create policy tabular_review_chats_insert_editor on public.tabular_review_chats
  for insert to authenticated
  with check (
    user_id = (select authz.uid())
    and review_id in (select authz.editable_review_ids())
  );

drop policy if exists tabular_review_chats_update_creator on public.tabular_review_chats;

create policy tabular_review_chats_update_creator on public.tabular_review_chats
  for update to authenticated
  using (
    review_id in (select authz.review_ids())
    and (
      user_id = (select authz.uid())
      or (user_id is null and authz.review_role(review_id) = 'owner')
    )
  )
  with check (
    review_id in (select authz.review_ids())
    and (
      user_id = (select authz.uid())
      or (user_id is null and authz.review_role(review_id) = 'owner')
    )
  );

drop policy if exists tabular_review_chats_delete_creator on public.tabular_review_chats;

create policy tabular_review_chats_delete_creator on public.tabular_review_chats
  for delete to authenticated
  using (
    review_id in (select authz.review_ids())
    and (
      user_id = (select authz.uid())
      or (user_id is null and authz.review_role(review_id) = 'owner')
    )
  );

-- ---------------------------------------------------------------------------
-- tabular_review_chat_messages (open: read, insert, update own answers)
-- ---------------------------------------------------------------------------
--
-- The request stores both turns of an exchange in the caller's own thread.
-- memory_eligible_at / memory_app_eligible_at belong to the memory worker.

revoke all on public.tabular_review_chat_messages from anon, authenticated;
grant select on public.tabular_review_chat_messages to authenticated;
grant insert (id, chat_id, author_user_id, role, content, annotations,
  memory_input_message_id)
  on public.tabular_review_chat_messages to authenticated;
grant update (content, annotations)
  on public.tabular_review_chat_messages to authenticated;

alter table public.tabular_review_chat_messages enable row level security;

drop policy if exists tabular_review_chat_messages_select_member on public.tabular_review_chat_messages;

create policy tabular_review_chat_messages_select_member on public.tabular_review_chat_messages
  for select to authenticated
  using (chat_id in (select authz.review_chat_ids()));

drop policy if exists tabular_review_chat_messages_insert_author on public.tabular_review_chat_messages;

create policy tabular_review_chat_messages_insert_author on public.tabular_review_chat_messages
  for insert to authenticated
  with check (
    author_user_id = (select authz.uid())
    and role in ('user', 'assistant')
    and chat_id in (select authz.own_editable_review_chat_ids())
    and (
      memory_input_message_id is null
      or authz.review_chat_message_in_chat(memory_input_message_id, chat_id)
    )
  );

-- markSavedTabularChatTurnStopped: the caller's own stored answer.
drop policy if exists tabular_review_chat_messages_update_author on public.tabular_review_chat_messages;

create policy tabular_review_chat_messages_update_author on public.tabular_review_chat_messages
  for update to authenticated
  using (
    role = 'assistant'
    and author_user_id = (select authz.uid())
    and chat_id in (select authz.own_editable_review_chat_ids())
  )
  with check (
    role = 'assistant'
    and author_user_id = (select authz.uid())
    and chat_id in (select authz.own_editable_review_chat_ids())
  );

-- ---------------------------------------------------------------------------
-- Row reordering (replaces a full-row upsert the column grants refuse)
-- ---------------------------------------------------------------------------

-- Security invoker: runs under the caller's own update policy.
-- p_rows: [{"id": "<row uuid>", "sort_index": <int>}, ...]
create or replace function public.reorder_tabular_review_rows(
  p_review_id uuid,
  p_rows jsonb
)
returns integer
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_count integer;
begin
  update public.tabular_review_rows r
     set sort_index = (x ->> 'sort_index')::integer
    from jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) x
   where r.review_id = p_review_id
     and r.id = (x ->> 'id')::uuid;
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

revoke all on function public.reorder_tabular_review_rows(uuid, jsonb) from public, anon;
grant execute on function public.reorder_tabular_review_rows(uuid, jsonb) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Direct access grants (closed table, guarded functions)
-- ---------------------------------------------------------------------------
--
-- The SQL twins of src/lib/contentAccess.ts for kind 'tabular_review' plus the
-- gates in src/modules/tabular/tabular.reviews.ts. Errors:
--   42501  the caller may not do this (not the acting user, or below the role)
--   P0002  review not found / not visible to the caller
--   22023  validation; the message is the application's own detail text
--   23514  'access_inherited': the review is in a project

-- The caller's role on a review (the review row is read with the definer's
-- rights). p_user_id / p_user_email are trusted only for the secret key.
create or replace function public.tabular_review_actor_role(
  p_user_id uuid,
  p_user_email text,
  p_review_id uuid
)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform authz.assert_actor(p_user_id, p_user_email);
  if not authz.is_trusted_caller() then
    return authz.review_role(p_review_id);
  end if;
  return (
    select case when r.archived_at is not null then null
      else public.review_access_role(
        r.id, r.user_id, r.project_id, r.org_id,
        p_user_id::text, lower(coalesce(p_user_email, ''))
      ) end
    from public.tabular_reviews r
    where r.id = p_review_id
  );
end;
$$;

-- listContentGrants: everyone who can open the review sees its roster
-- (GET /:id/people); GET /:id/access additionally requires access.manage in
-- the application.
create or replace function public.list_tabular_review_grants(
  p_user_id uuid,
  p_user_email text,
  p_review_id uuid
)
returns setof public.tabular_review_access_grants
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if public.tabular_review_actor_role(p_user_id, p_user_email, p_review_id) is null then
    raise exception 'Review not found' using errcode = 'P0002';
  end if;
  return query
    select g.*
    from public.tabular_review_access_grants g
    where g.tabular_review_id = p_review_id
    order by g.created_at asc;
end;
$$;

-- getContentGrantRole: the grant naming the caller's own address.
create or replace function public.get_tabular_review_grant_role(
  p_user_id uuid,
  p_user_email text,
  p_review_id uuid
)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_email text;
begin
  perform authz.assert_actor(p_user_id, p_user_email);
  v_email := case
    when authz.is_trusted_caller() then lower(trim(coalesce(p_user_email, '')))
    else authz.email()
  end;
  if v_email = '' then
    return null;
  end if;
  return (
    select g.role
    from public.tabular_review_access_grants g
    where g.tabular_review_id = p_review_id
      and g.email = v_email
      and g.role in ('owner', 'editor', 'viewer')
    limit 1
  );
end;
$$;

-- hasDirectContentGrants: whether the review has any collaborator. Only for
-- someone who can open it.
create or replace function public.tabular_review_has_grants(
  p_user_id uuid,
  p_user_email text,
  p_review_id uuid
)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if public.tabular_review_actor_role(p_user_id, p_user_email, p_review_id) is null then
    raise exception 'Review not found' using errcode = 'P0002';
  end if;
  return exists (
    select 1 from public.tabular_review_access_grants g
    where g.tabular_review_id = p_review_id
  );
end;
$$;

-- upsertContentGrant + grantTabularReviewAccess: owner only, standalone
-- reviews only, a registered recipient who is not the caller or the creator,
-- and a member of the review's team organization when it has one.
create or replace function public.upsert_tabular_review_grant(
  p_user_id uuid,
  p_user_email text,
  p_review_id uuid,
  p_email text,
  p_role text
)
returns public.tabular_review_access_grants
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_role text;
  v_review public.tabular_reviews%rowtype;
  v_caller_email text;
  v_email text := lower(trim(coalesce(p_email, '')));
  v_creator_email text;
  v_recipient uuid;
  v_team_org uuid;
  v_grant public.tabular_review_access_grants%rowtype;
begin
  v_role := public.tabular_review_actor_role(p_user_id, p_user_email, p_review_id);
  if v_role is null then
    raise exception 'Review not found' using errcode = 'P0002';
  end if;
  if not authz.role_at_least(v_role, 'owner') then
    raise exception 'Only a review owner can change who has access.'
      using errcode = '42501';
  end if;
  select * into v_review from public.tabular_reviews where id = p_review_id;
  if v_review.project_id is not null then
    raise exception 'access_inherited'
      using errcode = '23514',
        detail = 'Project-owned reviews inherit access from their project.';
  end if;

  v_caller_email := case
    when authz.is_trusted_caller() then lower(trim(coalesce(p_user_email, '')))
    else authz.email()
  end;
  if v_email <> '' and v_caller_email <> '' and v_email = v_caller_email then
    raise exception 'You cannot share a tabular review with yourself.'
      using errcode = '22023';
  end if;
  if p_role = 'deny' then
    raise exception 'Deny is only available for organization members'
      using errcode = '22023';
  end if;
  if v_email = '' or position('@' in v_email) = 0 then
    raise exception 'A valid email address is required' using errcode = '22023';
  end if;
  if p_role is null or p_role not in ('owner', 'editor', 'viewer') then
    raise exception 'role must be owner, editor or viewer' using errcode = '22023';
  end if;

  if v_review.user_id is not null then
    select lower(p.email) into v_creator_email
    from public.user_profiles p
    where p.user_id = v_review.user_id;
    if v_creator_email is not null and v_creator_email = v_email then
      raise exception 'The tabular review creator already has owner access'
        using errcode = '22023';
    end if;
  end if;

  select p.user_id into v_recipient
  from public.user_profiles p
  where p.email = v_email
  limit 1;
  if v_recipient is null then
    raise exception '% does not belong to a Mike user.', v_email
      using errcode = '22023';
  end if;

  select o.id into v_team_org
  from public.organizations o
  where o.id = v_review.org_id and o.kind <> 'personal';
  if v_team_org is not null and not exists (
    select 1 from public.org_members m
    where m.org_id = v_team_org and m.user_id = v_recipient
  ) then
    raise exception '% is not a member of this organization.', v_email
      using errcode = '22023';
  end if;

  insert into public.tabular_review_access_grants as g
    (tabular_review_id, email, role, created_by, updated_at)
  values (p_review_id, v_email, p_role, p_user_id, now())
  on conflict (tabular_review_id, email) do update
    set role = excluded.role,
        created_by = excluded.created_by,
        updated_at = excluded.updated_at
  returning g.* into v_grant;
  return v_grant;
end;
$$;

-- deleteContentGrant + revokeTabularReviewAccess: owner only, standalone only.
-- Returns whether a grant was removed.
create or replace function public.delete_tabular_review_grant(
  p_user_id uuid,
  p_user_email text,
  p_review_id uuid,
  p_email text
)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_role text;
  v_project_id uuid;
  v_email text := lower(trim(coalesce(p_email, '')));
  v_count integer;
begin
  v_role := public.tabular_review_actor_role(p_user_id, p_user_email, p_review_id);
  if v_role is null then
    raise exception 'Review not found' using errcode = 'P0002';
  end if;
  if not authz.role_at_least(v_role, 'owner') then
    raise exception 'Only a review owner can change who has access.'
      using errcode = '42501';
  end if;
  select r.project_id into v_project_id
  from public.tabular_reviews r where r.id = p_review_id;
  if v_project_id is not null then
    raise exception 'access_inherited'
      using errcode = '23514',
        detail = 'Project-owned reviews inherit access from their project.';
  end if;
  if v_email = '' then
    return false;
  end if;
  delete from public.tabular_review_access_grants g
  where g.tabular_review_id = p_review_id and g.email = v_email;
  get diagnostics v_count = row_count;
  return v_count > 0;
end;
$$;

-- removeContentGrantsForEmail (account deletion): a user may drop grants made
-- to their own confirmed address; the secret key may drop any address's.
create or replace function public.remove_tabular_review_grants_for_email(
  p_email text
)
returns integer
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_email text := lower(trim(coalesce(p_email, '')));
  v_count integer;
begin
  if v_email = '' then
    return 0;
  end if;
  if not authz.is_trusted_caller() and v_email <> authz.email() then
    raise exception 'caller is not the acting user' using errcode = '42501';
  end if;
  delete from public.tabular_review_access_grants g where g.email = v_email;
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

revoke all on function
  public.tabular_review_actor_role(uuid, text, uuid),
  public.list_tabular_review_grants(uuid, text, uuid),
  public.get_tabular_review_grant_role(uuid, text, uuid),
  public.tabular_review_has_grants(uuid, text, uuid),
  public.upsert_tabular_review_grant(uuid, text, uuid, text, text),
  public.delete_tabular_review_grant(uuid, text, uuid, text),
  public.remove_tabular_review_grants_for_email(text)
from public, anon;

grant execute on function
  public.tabular_review_actor_role(uuid, text, uuid),
  public.list_tabular_review_grants(uuid, text, uuid),
  public.get_tabular_review_grant_role(uuid, text, uuid),
  public.tabular_review_has_grants(uuid, text, uuid),
  public.upsert_tabular_review_grant(uuid, text, uuid, text, text),
  public.delete_tabular_review_grant(uuid, text, uuid, text),
  public.remove_tabular_review_grants_for_email(text)
to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Generation lease
-- ---------------------------------------------------------------------------
--
-- Request paths (generate, clear-cells, regenerate-cell) call these as the
-- user; the extraction worker calls renew/finish with the secret key. A user
-- needs editor rights on the review, and holds a lease for at most the
-- application's 300 seconds per claim or renewal.

create or replace function public.begin_tabular_review_generation(
  target_review_id uuid,
  expected_updated_at timestamptz,
  target_generation_id uuid,
  lease_seconds integer default 300
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_review public.tabular_reviews%rowtype;
  v_role text;
  v_max_lease integer := 3600;
begin
  if not authz.is_trusted_caller() then
    v_role := authz.review_role(target_review_id);
    if v_role is null then
      return 'not_found';
    end if;
    if not authz.role_at_least(v_role, 'editor') then
      raise exception 'Only a review editor can run this review'
        using errcode = '42501';
    end if;
    v_max_lease := 300;
  end if;

  select *
    into current_review
    from public.tabular_reviews
   where id = target_review_id
   for update;

  if not found then
    return 'not_found';
  end if;

  if current_review.active_generation_id is not null
     and current_review.generation_lease_expires_at > now() then
    return 'running';
  end if;

  if current_review.updated_at is distinct from expected_updated_at then
    return 'stale';
  end if;

  update public.tabular_reviews
     set updated_at = now(),
         active_generation_id = target_generation_id,
         generation_lease_expires_at = now()
           + make_interval(secs => greatest(60, least(lease_seconds, v_max_lease)))
   where id = target_review_id;

  return 'started';
end;
$$;

create or replace function public.renew_tabular_review_generation(
  target_review_id uuid,
  target_generation_id uuid,
  lease_seconds integer default 300
)
returns boolean
language sql
security definer
set search_path = ''
as $$
  update public.tabular_reviews
     set generation_lease_expires_at = now()
       + make_interval(secs => greatest(60, least(
           lease_seconds,
           case when authz.is_trusted_caller() then 3600 else 300 end
         )))
   where id = target_review_id
     and active_generation_id = target_generation_id
     and (
       authz.is_trusted_caller()
       or authz.role_at_least(authz.review_role(target_review_id), 'editor')
     )
  returning true;
$$;

create or replace function public.finish_tabular_review_generation(
  target_review_id uuid,
  target_generation_id uuid
)
returns boolean
language sql
security definer
set search_path = ''
as $$
  update public.tabular_reviews
     set updated_at = now(),
         active_generation_id = null,
         generation_lease_expires_at = null
   where id = target_review_id
     and active_generation_id = target_generation_id
     and (
       authz.is_trusted_caller()
       or authz.role_at_least(authz.review_role(target_review_id), 'editor')
     )
  returning true;
$$;

revoke all on function
  public.begin_tabular_review_generation(uuid, timestamptz, uuid, integer),
  public.renew_tabular_review_generation(uuid, uuid, integer),
  public.finish_tabular_review_generation(uuid, uuid)
from public, anon;

grant execute on function
  public.begin_tabular_review_generation(uuid, timestamptz, uuid, integer),
  public.renew_tabular_review_generation(uuid, uuid, integer),
  public.finish_tabular_review_generation(uuid, uuid)
to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Listing functions: bound to the caller, readable without table rights
-- ---------------------------------------------------------------------------
--
-- Same signatures, result shapes and volatility as before. They become
-- security definer (review_list_access reads grant and membership tables the
-- caller cannot) and first assert that p_user_id / p_user_email are the
-- caller's own.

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
  p_workspace text default null::text,
  p_owner_user_id text default null::text
)
returns table(
  id uuid, project_id uuid, user_id text, title text, columns_config jsonb,
  document_ids jsonb, skill_id uuid, created_at timestamptz,
  updated_at timestamptz, is_owner boolean, access_role text,
  document_count integer
)
language plpgsql
stable
security definer
set search_path = ''
as $$
#variable_conflict use_column
begin
  perform authz.assert_actor(p_user_id, p_user_email);
  return query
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
end;
$$;

create or replace function public.get_tabular_reviews_overview(
  p_user_id text,
  p_user_email text default null::text,
  p_project_id text default null::text
)
returns table(
  id uuid, project_id uuid, user_id text, title text, columns_config jsonb,
  document_ids jsonb, skill_id uuid, created_at timestamptz,
  updated_at timestamptz, is_owner boolean, access_role text,
  document_count integer
)
language plpgsql
stable
set search_path = ''
as $$
#variable_conflict use_column
begin
  perform authz.assert_actor(p_user_id, p_user_email);
  return query
  select *
  from public.get_tabular_reviews_overview(
    p_user_id, p_user_email, p_project_id, 'all', 2147483647, 0,
    null, 'created', 'desc'
  );
end;
$$;

create or replace function public.get_tabular_review_ids_overview(
  p_user_id text,
  p_user_email text,
  p_project_id text,
  p_scope text,
  p_search_term text,
  p_limit integer,
  p_offset integer,
  p_workspace text default null::text,
  p_owner_user_id text default null::text
)
returns table(id uuid, user_id text)
language plpgsql
stable
security definer
set search_path = ''
as $$
#variable_conflict use_column
begin
  perform authz.assert_actor(p_user_id, p_user_email);
  return query
  select tr.id, tr.user_id::text as user_id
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
  order by tr.created_at desc, tr.id asc
  limit greatest(coalesce(p_limit, 1000), 1)
  offset greatest(coalesce(p_offset, 0), 0);
end;
$$;

create or replace function public.get_tabular_review_history_status(
  p_user_id text,
  p_user_email text,
  p_review_ids uuid[]
)
returns table(
  id uuid, is_running boolean, is_complete boolean,
  updated_at timestamptz, title text, project_id uuid, org_id uuid
)
language plpgsql
stable
security definer
set search_path = ''
as $$
#variable_conflict use_column
begin
  perform authz.assert_actor(p_user_id, p_user_email);
  return query
  select tr.id,
    coalesce(tr.active_generation_id is not null and tr.generation_lease_expires_at > now(), false) as is_running,
    not coalesce(tr.active_generation_id is not null and tr.generation_lease_expires_at > now(), false)
      and jsonb_array_length(coalesce(tr.columns_config, '[]'::jsonb)) > 0
      and exists (select 1 from public.tabular_review_rows r where r.review_id = tr.id)
      and not exists (
        select 1
        from public.tabular_review_rows r
        cross join jsonb_array_elements(coalesce(tr.columns_config, '[]'::jsonb)) col
        where r.review_id = tr.id
          and not exists (
            select 1 from public.tabular_cells c
            where c.review_id = tr.id and c.row_id = r.id
              and c.column_index = (col->>'index')::integer
              and c.status = 'done' and c.content is not null
          )
      ) as is_complete, tr.updated_at, tr.title, tr.project_id, tr.org_id
  from public.tabular_reviews tr
  where tr.id = any(p_review_ids)
    and public.review_access_role(
      tr.id, tr.user_id, tr.project_id, tr.org_id, p_user_id, p_user_email
    ) is not null;
end;
$$;

revoke all on function
  public.get_tabular_reviews_overview(text, text, text, text, integer, integer, text, text, text, text, text),
  public.get_tabular_reviews_overview(text, text, text),
  public.get_tabular_review_ids_overview(text, text, text, text, text, integer, integer, text, text),
  public.get_tabular_review_history_status(text, text, uuid[])
from public, anon;

grant execute on function
  public.get_tabular_reviews_overview(text, text, text, text, integer, integer, text, text, text, text, text),
  public.get_tabular_reviews_overview(text, text, text),
  public.get_tabular_review_ids_overview(text, text, text, text, text, integer, integer, text, text),
  public.get_tabular_review_history_status(text, text, uuid[])
to authenticated, service_role;

-- The access rules themselves take any user id: reachable only through the
-- authz verdicts and the guarded functions above.
revoke all on function
  public.review_access_role(uuid, uuid, uuid, uuid, text, text),
  public.review_list_access(text, text, text, text)
from public, anon, authenticated;

notify pgrst, 'reload schema';
