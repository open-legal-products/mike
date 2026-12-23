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
-- A trigger attached before this would go on firing: this stops at one that is
-- on a table the schema does not put it on.
--
-- TRIGGER on a table such functions write is the same thing from the other
-- side: code attached there runs as the owner. 20260805_01 took TRIGGER,
-- TRUNCATE and REFERENCES from service_role on every table; three made since
-- were granted `all`. That part lasts only where nothing grants more once the
-- migrations have run. Compose's db-init, backend/scripts/vercel-start.sh and
-- the desktop app give service_role every table privilege again after them, on
-- all tables, these three included. The part about the functions holds there too.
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

-- handle_user_email_updated has the same check, from 20261222_04.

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

-- Firing a trigger does not ask for EXECUTE again, so one that somebody had
-- attached would outlast the revoke. The schema never made it, and what it is
-- for is not known here: name it and stop, rather than drop it or let it run.
-- This goes by function and table alone. It does not look at a trigger's name,
-- event, timing or condition, so a second one on a table that has the function
-- by right is not noticed. Making one takes TRIGGER on that table.
do $$
declare
  unknown text;
begin
  with put(name, on_table) as (values
    ('handle_new_user', 'auth.users'),
    ('handle_user_email_updated', 'auth.users'),
    ('initialize_new_user_memory', 'auth.users'),
    ('org_members_protect_last_owner', 'public.org_members'),
    ('capture_upload_session_user_email', 'public.upload_sessions'),
    ('touch_chat_from_message', 'public.chat_messages'),
    ('fence_memory_conversation_delete', 'public.chats'),
    ('fence_memory_conversation_delete', 'public.word_chats'),
    ('fence_memory_conversation_delete', 'public.tabular_review_chats'),
    ('cleanup_removed_org_member_overrides', 'public.org_members'),
    ('queue_document_version_cleanup', 'public.document_versions'),
    ('queue_playbook_storage_cleanup', 'public.playbooks'),
    ('queue_playbook_storage_cleanup', 'public.playbook_sources'),
    ('document_text_revision_changed', 'public.document_versions'),
    ('document_text_changed', 'public.document_versions'),
    ('document_text_job_failed', 'public.db_jobs')
  )
  select string_agg(format('%I on %s, which runs %s()', t.tgname, t.tgrelid::regclass, p.proname), '; ')
  into unknown
  from pg_trigger t
  join pg_proc p on p.oid = t.tgfoid and p.pronamespace = 'public'::regnamespace
  where not t.tgisinternal
    and p.proname in (select name from put)
    and not exists (select from put where put.name = p.proname and to_regclass(put.on_table) = t.tgrelid);
  if unknown is not null then
    raise exception 'a trigger this schema did not make runs as the owner of the database: %', unknown
      using errcode = '55000', hint = 'Find out who made it, drop it, and run the migrations again.';
  end if;
end $$;

revoke all on public.chat_subagent_runs, public.org_departure_archives, public.org_departure_events
  from service_role;
grant select, insert, update, delete
  on public.chat_subagent_runs, public.org_departure_archives, public.org_departure_events
  to service_role;
