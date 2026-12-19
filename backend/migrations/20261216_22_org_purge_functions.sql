-- Migration date: 2026-12-16
--
-- An organization owner purges every member's chats, tabular reviews or
-- projects, including work that is private to its author and so invisible to
-- the owner's own session. As the signed-in user (DB_ACCESS_MODE=user) a
-- table delete would remove only what the owner can see, so each purge is an
-- owner-only function, like purge_org_playbooks and wipe_org_memories.
--
-- Each call deletes a bounded batch and returns how many rows it removed;
-- the caller repeats until it returns 0, so no single statement holds locks
-- across a large organization.
--
--   purge_org_chats            now also removes the chats attached to the
--                              organization's tabular reviews, as the
--                              backend's own purge does
--   purge_org_tabular_reviews  new
--   purge_org_projects         new

create or replace function public.purge_org_chats(p_org_id uuid, p_actor_id uuid)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
  v_total integer := 0;
begin
  perform authz.assert_mfa_if_enrolled();
  perform authz.assert_actor(p_actor_id);
  if not authz.is_trusted_caller() and not authz.is_org_owner(p_org_id) then
    raise exception 'only an organization owner can delete its chats' using errcode = '42501';
  end if;
  delete from public.chats c
  where c.id in (
    select c2.id from public.chats c2
    where c2.org_id = p_org_id
       or c2.project_id in (select p.id from public.projects p where p.org_id = p_org_id)
    limit 500
  );
  get diagnostics v_count = row_count;
  v_total := v_total + v_count;
  delete from public.tabular_review_chats t
  where t.id in (
    select t2.id from public.tabular_review_chats t2
    where t2.review_id in (select r.id from public.tabular_reviews r where r.org_id = p_org_id)
    limit 500
  );
  get diagnostics v_count = row_count;
  return v_total + v_count;
end;
$$;

revoke all on function public.purge_org_chats(uuid, uuid) from public, anon;
grant execute on function public.purge_org_chats(uuid, uuid) to authenticated, service_role;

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

notify pgrst, 'reload schema';
