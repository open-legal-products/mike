-- Migration date: 2026-12-22
--
-- Move an account's grants with its email address only when it had confirmed
-- the old one, and move personal playbook shares too.
--
-- handle_user_email_updated (20261008_01) carries every grant made out to the
-- old address over to the new one. It did not ask whether the account had ever
-- proved it owned the old address, so changing the address of an unconfirmed
-- account gave it what had been shared with whoever really has that address,
-- and took it from them. It was also written before playbook_shares existed,
-- so those stayed behind for whoever has the old address next.
--
-- With Supabase Auth, change an unconfirmed account's address and confirm it in
-- two calls. Its admin API, asked for both at once, first confirms the address
-- the account has, which then counts as its own, and its shares move along.
--
-- What it goes by is old.email_confirmed_at, and it takes for granted that an
-- account with a confirmed address keeps having one. Supabase Auth leaves an
-- account confirmed when its address is changed. SQL that changes the address
-- and clears email_confirmed_at with it, by hand, moves the shares to an
-- address nobody has checked; changing that once more leaves them there.
--
-- It also checks that it is auth.users it runs on, as the other functions there
-- do from 20261222_02, which says why.
--
-- Grants already moved by the old function are not moved back: nothing records
-- which they were. Safe to re-run: create or replace. The trigger that calls
-- it is unchanged.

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
  -- This runs as its owner, so only for a row of auth.users: anyone allowed to
  -- attach it to a table of their own could have it act on a row they made up.
  if tg_table_schema <> 'auth' or tg_table_name <> 'users' then
    raise exception 'this function only runs as a trigger of auth.users' using errcode = '42501';
  end if;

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
  --
  -- Only an address the account had confirmed was its own to begin with. One
  -- it merely signed up with, or was given, may be somebody else's: the grants
  -- made out to that address are theirs, and stay for them.
  if old_email = '' or old_email = new_email or old.email_confirmed_at is null then
    return new;
  end if;

  if new_email = '' then
    delete from public.project_access_grants where email = old_email;
    delete from public.chat_access_grants where email = old_email;
    delete from public.tabular_review_access_grants where email = old_email;
    delete from public.skill_shares where shared_with_email = old_email;
    delete from public.playbook_shares where shared_with_email = old_email;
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

  update public.playbook_shares as kept
     set role = moved.role
    from public.playbook_shares as moved
   where moved.shared_with_email = old_email
     and kept.shared_with_email = new_email
     and kept.playbook_id = moved.playbook_id
     and (case moved.role when 'owner' then 2 when 'editor' then 1 else 0 end)
       > (case kept.role when 'owner' then 2 when 'editor' then 1 else 0 end);
  delete from public.playbook_shares as moved
   where moved.shared_with_email = old_email
     and exists (
       select 1 from public.playbook_shares as kept
        where kept.playbook_id = moved.playbook_id
          and kept.shared_with_email = new_email
     );
  update public.playbook_shares
     set shared_with_email = new_email
   where shared_with_email = old_email;

  return new;
end;
$$;
