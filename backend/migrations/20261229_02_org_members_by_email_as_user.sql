-- Migration date: 2026-12-29
--
-- Sharing with a member of an organization, for a request that acts as its
-- user (DB_ACCESS_MODE=user).
--
-- org_members_by_email (20261222_03) answers whether an address is really the
-- member's it leads to, and only the secret key could call it. A request that
-- reaches the database as its signed-in user asks the same question when it
-- shares a project, skill or playbook, so the function is opened to signed-in
-- callers, for an organization the caller belongs to: a member already sees
-- who the other members are. Anyone else is told nothing. With the secret key
-- or a direct connection it answers as before.
--
-- Safe to re-run: create or replace, revoke and grant.

create or replace function public.org_members_by_email(p_org_id uuid, p_emails text[])
returns table (email text, user_id uuid, role text, confirmed boolean)
language plpgsql stable security definer set search_path = ''
as $$
-- Not `language sql`, which Postgres would check against auth.users when this
-- file is loaded: what that table has is the sign-in's business, not this one's.
begin
  -- A signed-in caller is answered about an organization it belongs to, and
  -- about no other.
  if not authz.is_trusted_caller() and authz.org_role(p_org_id) is null then
    return;
  end if;
  return query
  select p.email, m.user_id, m.role, u.email_confirmed_at is not null and lower(u.email) = p.email
  from public.user_profiles p
  join public.org_members m on m.user_id = p.user_id and m.org_id = p_org_id
  join auth.users u on u.id = p.user_id
  where p.email = any (p_emails);
end;
$$;

revoke all on function public.org_members_by_email(uuid, text[])
  from public, anon;
grant execute on function public.org_members_by_email(uuid, text[])
  to authenticated, service_role;
