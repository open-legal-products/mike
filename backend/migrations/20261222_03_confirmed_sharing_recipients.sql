-- Migration date: 2026-12-22
--
-- Whether the address a project, skill or playbook is shared with is really
-- the organization member's it leads to.
--
-- The backend looked the address up in user_profiles, which mirrors auth.users
-- and carries an address from the moment it is entered, before anyone has shown
-- that they receive mail there. The share is then recorded against the account
-- it found, so it stayed with that account even when the address turned out to
-- be somebody else's. Everywhere else an address counts as the account's only
-- once it is confirmed (backend/src/lib/auth/confirmedEmail.ts). The backend
-- cannot ask auth.users that itself, so this does, and it gives nothing to a
-- member who has not. Nothing changes for one who has, and access can still be
-- taken from either.
--
-- Safe to re-run: create or replace.

create or replace function public.org_members_by_email(p_org_id uuid, p_emails text[])
returns table (email text, user_id uuid, role text, confirmed boolean)
language plpgsql stable security definer set search_path = ''
as $$
-- Not `language sql`, which Postgres would check against auth.users when this
-- file is loaded: what that table has is the sign-in's business, not this one's.
begin
  return query
  select p.email, m.user_id, m.role, u.email_confirmed_at is not null and lower(u.email) = p.email
  from public.user_profiles p
  join public.org_members m on m.user_id = p.user_id and m.org_id = p_org_id
  join auth.users u on u.id = p.user_id
  where p.email = any (p_emails);
end;
$$;

revoke all on function public.org_members_by_email(uuid, text[])
  from public, anon, authenticated;
grant execute on function public.org_members_by_email(uuid, text[])
  to service_role;
