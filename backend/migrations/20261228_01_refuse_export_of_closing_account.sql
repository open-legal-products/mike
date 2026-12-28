-- Migration date: 2026-12-28
--
-- No export is queued for an account whose deletion has been requested.
--
-- The deletion ends the exports it finds before it erases anything. A request
-- let in just before the deletion could still queue one afterwards, and its
-- file, a copy of the person's data, would be left in storage with nothing
-- pointing at it. Safe to re-run.

create or replace function public.refuse_export_of_closing_account()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  owner_id uuid := (new.payload->>'userId')::uuid;
  requested_at timestamptz;
begin
  -- Waits for a request_account_deletion under way, which locks this row, and
  -- makes one that comes later wait until this export can be seen.
  select account_deletion_requested_at into requested_at
    from public.user_profiles where user_id = owner_id for share;
  -- An account without a profile has nowhere to note the request: its deletion
  -- is known by the job alone.
  if requested_at is not null
     or (not found and (
       not exists (select 1 from auth.users where id = owner_id)
       or exists (select 1 from public.db_jobs
                  where dedupe_key = 'account.delete:' || owner_id
                    and status in ('pending', 'running')))) then
    raise exception 'The account is being deleted' using errcode = '55000';
  end if;
  return new;
end;
$$;

revoke all on function public.refuse_export_of_closing_account() from public, anon, authenticated;

drop trigger if exists refuse_export_of_closing_account on public.db_jobs;
create trigger refuse_export_of_closing_account
  before insert on public.db_jobs
  for each row when (new.kind = 'export.build')
  execute function public.refuse_export_of_closing_account();
