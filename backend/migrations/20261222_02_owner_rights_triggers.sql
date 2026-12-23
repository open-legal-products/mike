-- Migration date: 2026-12-22
--
-- Code that runs as the owner of the database runs only where this schema put
-- it. Nothing a client can see changes.
--
-- A security-definer trigger function acts as its owner, on whatever row it is
-- handed. Attaching one to a table takes EXECUTE on it, which Postgres gives
-- everybody by default, and TRIGGER on the table, which a role has on its own
-- temporary tables. So a role allowed nothing else could have fired
-- handle_user_email_updated with an old and a new address of its choosing, and
-- moved one person's grants to another. Firing a trigger takes no EXECUTE, so
-- nobody needs it: not the backend, and not Supabase Auth, whose inserts fire
-- three of these. Those three now also check that it is auth.users they are on.
--
-- TRIGGER on a table such functions write is the same thing from the other
-- side: code attached there runs as the owner. 20260805_01 took TRIGGER,
-- TRUNCATE and REFERENCES from service_role on every table; three made since
-- were granted `all`.
--
-- Safe to re-run: create or replace, revoke and grant.

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  -- This runs as its owner, so only for a row of auth.users: anyone allowed to
  -- attach it to a table of their own could have it act on a row they made up.
  if tg_table_schema <> 'auth' or tg_table_name <> 'users' then
    raise exception 'this function only runs as a trigger of auth.users' using errcode = '42501';
  end if;

  begin
    insert into public.user_profiles (
      user_id,
      email,
      display_name,
      organisation
    )
    values (
      new.id,
      lower(new.email),
      nullif(left(btrim(coalesce(
        new.raw_user_meta_data ->> 'display_name',
        new.raw_user_meta_data ->> 'full_name',
        new.raw_user_meta_data ->> 'name',
        ''
      )), 200), ''),
      nullif(left(btrim(coalesce(new.raw_user_meta_data ->> 'organisation', '')), 200), '')
    )
    on conflict (user_id) do update
      set email = excluded.email,
          display_name = coalesce(
            nullif(btrim(user_profiles.display_name), ''),
            excluded.display_name
          ),
          organisation = coalesce(
            nullif(btrim(user_profiles.organisation), ''),
            excluded.organisation
          ),
          updated_at = now();
  exception when others then
    -- Never block signup if the profile insert fails.
    null;
  end;
  begin
    perform public.ensure_personal_organization(new.id);
  exception when others then
    -- Nor if this does: the backend creates a missing one when it needs it.
    null;
  end;
  return new;
end;
$$;

create or replace function public.initialize_new_user_memory()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  -- This runs as its owner, so only for a row of auth.users: anyone allowed to
  -- attach it to a table of their own could have it act on a row they made up.
  if tg_table_schema <> 'auth' or tg_table_name <> 'users' then
    raise exception 'this function only runs as a trigger of auth.users' using errcode = '42501';
  end if;

  insert into public.memory_files(scope, user_id, enabled)
  values ('user', new.id, true)
  on conflict do nothing;
  return new;
end;
$$;

-- handle_user_email_updated has the same check, from 20261221_01.

revoke all on function
  public.handle_new_user(),
  public.handle_user_email_updated(),
  public.initialize_new_user_memory(),
  public.org_members_protect_last_owner(),
  public.capture_upload_session_user_email(),
  public.touch_chat_from_message(),
  public.fence_memory_conversation_delete(),
  public.cleanup_removed_org_member_overrides(),
  public.queue_document_version_cleanup(),
  public.queue_playbook_storage_cleanup(),
  public.document_text_revision_changed(),
  public.document_text_changed(),
  public.document_text_job_failed()
from public, anon, authenticated, service_role;

revoke all on public.chat_subagent_runs, public.org_departure_archives, public.org_departure_events
  from service_role;
grant select, insert, update, delete
  on public.chat_subagent_runs, public.org_departure_archives, public.org_departure_events
  to service_role;
