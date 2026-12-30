-- Migration date: 2026-12-30
--
-- A policy no longer refuses by raising. authz.uid() raises for a confined
-- login that has no note, and for a note limited to one thing asked about
-- another. In a policy that refusal is itself an answer: Postgres works out
-- `(select authz.uid())` once, before any row, wherever it becomes the key of
-- an index scan or of a join, and only ever per row elsewhere. Which of the
-- two a statement gets is the planner's choice, made from the table's
-- statistics and the statement's own constants, so "refused" against "no
-- rows" told a login with no session something about rows it may not see.
--
--   1. authz.row_uid() and authz.row_email(): what authz.uid() and
--      authz.email() answer, and null or '' where those raise. Every policy
--      asks these. The restrictive policy request_has_identity already shows
--      such a transaction no row; now nothing in front of it can raise.
--   2. authz.org_ids() and authz.deleted_owned_org_ids() ask the same: four
--      policies compare a column with ARRAY(select ...) of them, which is
--      worked out before any row as well.
--   3. Adding a row is refused before anything else looks at it. A row
--      trigger (the project of a new chat must exist) and a WITH CHECK both
--      run before request_has_identity, and what they raised depended on
--      whether the project or organization named was there.
--
-- Functions, and authz.uid() wherever it is called outside a policy, refuse
-- as before. Safe to re-run.

-- p_refuse says what the asker does with a refusal: raises it, or goes on
-- with nobody.
drop function if exists authz.caller_uid(text);
create or replace function authz.caller_uid(p_path text, p_refuse boolean)
returns uuid
language plpgsql
stable
set search_path = ''
as $$
declare
  v_identity jsonb := authz.verified_identity();
begin
  if v_identity is null then
    if authz.login_is_confined() then
      if p_refuse then
        return authz.no_identity();
      end if;
      return null;
    end if;
    return coalesce(
      nullif(current_setting('request.jwt.claim.sub', true), ''),
      nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub'
    )::uuid;
  end if;
  if v_identity ? 'scope' and (p_path is null or v_identity ->> 'scope' is distinct from p_path) then
    if p_refuse then
      raise exception '%', coalesce(v_identity ->> 'owes', 'mfa_verification_required')
        using errcode = '42501';
    end if;
    return null;
  end if;
  return (v_identity ->> 'sub')::uuid;
end;
$$;
revoke all on function authz.caller_uid(text, boolean) from public, anon;
grant execute on function authz.caller_uid(text, boolean) to authenticated, service_role;

create or replace function authz.uid()
returns uuid
language plpgsql
stable
set search_path = ''
as $$
begin
  return authz.caller_uid(null, true);
end;
$$;

create or replace function authz.uid_in(p_path text)
returns uuid
language plpgsql
stable
set search_path = ''
as $$
begin
  return authz.caller_uid(p_path, true);
end;
$$;

-- Whose rows a policy shows: authz.uid(), or authz.uid_in(p_path), and null
-- where that would raise. Null equals no row's owner, so the policy shows
-- nothing and says nothing.
create or replace function authz.row_uid(p_path text default null)
returns uuid
language plpgsql
stable
set search_path = ''
as $$
begin
  return authz.caller_uid(p_path, false);
end;
$$;
revoke all on function authz.row_uid(text) from public, anon;
grant execute on function authz.row_uid(text) to authenticated, service_role;

create or replace function authz.email_of(p_user_id uuid)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  return coalesce(
    (
      select lower(u.email)
      from auth.users u
      where u.id = p_user_id
        and u.email is not null
        and u.email_confirmed_at is not null
    ),
    ''
  );
end;
$$;
revoke all on function authz.email_of(uuid) from public, anon, authenticated, service_role;

create or replace function authz.email()
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  return authz.email_of(authz.uid());
end;
$$;

-- The same for a policy: '' where authz.email() would raise.
create or replace function authz.row_email()
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  return authz.email_of(authz.row_uid());
end;
$$;
revoke all on function authz.row_email() from public, anon;
grant execute on function authz.row_email() to authenticated, service_role;

create or replace function authz.org_ids()
returns setof uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  return query
    select m.org_id
    from public.org_members m
    join public.organizations o on o.id = m.org_id
    where m.user_id = authz.row_uid()
      and o.deleted_at is null;
end;
$$;

create or replace function authz.deleted_owned_org_ids()
returns setof uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  return query
    select m.org_id
    from public.org_members m
    join public.organizations o on o.id = m.org_id
    where m.user_id = authz.row_uid()
      and m.role = 'owner'
      and o.deleted_at is not null;
end;
$$;

-- Every policy that asks who is there asks the form that does not raise.
-- Written from the catalog's own text of each, so that none is left out and
-- nothing else about it changes.
do $$
declare
  v_policy record;
  v_using text;
  v_check text;
begin
  for v_policy in
    select p.polname, p.polrelid::regclass as tbl,
           pg_catalog.pg_get_expr(p.polqual, p.polrelid) as using_text,
           pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid) as check_text
    from pg_catalog.pg_policy p
    join pg_catalog.pg_class c on c.oid = p.polrelid
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and coalesce(pg_catalog.pg_get_expr(p.polqual, p.polrelid), '')
          || coalesce(pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid), '')
          ~ 'authz\.(uid|uid_in|email)\('
    order by 2, 1
  loop
    select max(f.text) filter (where e.clause = 'using'), max(f.text) filter (where e.clause = 'check')
      into v_using, v_check
    from (values ('using', v_policy.using_text), ('check', v_policy.check_text)) e(clause, text),
      lateral (select
        regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(
          e.text,
          -- A sub-select is printed with the name of what it selects.
          'authz\.uid\(\) AS uid\M', 'authz.row_uid() AS row_uid', 'g'),
          'authz\.uid_in\(([^()]*)\) AS uid_in\M', 'authz.row_uid(\1) AS row_uid', 'g'),
          'authz\.email\(\) AS email\M', 'authz.row_email() AS row_email', 'g'),
          'authz\.uid(_in)?\(', 'authz.row_uid(', 'g'),
          'authz\.email\(', 'authz.row_email(', 'g') as text) f;
    execute format(
      'alter policy %I on %s%s%s',
      v_policy.polname, v_policy.tbl,
      case when v_using is not null then format(' using (%s)', v_using) else '' end,
      case when v_check is not null then format(' with check (%s)', v_check) else '' end);
  end loop;
end;
$$;

-- Refuses a statement that adds rows where policies apply to it, unless its
-- transaction has an identity: by authz.uid()'s own refusal, before any row
-- trigger or WITH CHECK has looked at what the row names. A function that
-- acts as the owner has asked who is calling itself, and no policy applies to
-- what it adds.
create or replace function authz.refuse_insert_without_identity()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if pg_catalog.row_security_active(tg_relid) then
    perform authz.uid();
  end if;
  return null;
end;
$$;
revoke all on function authz.refuse_insert_without_identity() from public, anon;

-- On every table the signed-in role may add rows to.
do $$
declare
  v_table regclass;
begin
  for v_table in
    select c.oid::regclass
    from pg_catalog.pg_class c
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r', 'p')
      and (pg_catalog.has_table_privilege('authenticated', c.oid, 'insert')
           or pg_catalog.has_any_column_privilege('authenticated', c.oid, 'insert'))
    order by c.relname
  loop
    execute format(
      'create or replace trigger request_has_identity before insert on %s
         for each statement execute function authz.refuse_insert_without_identity()',
      v_table);
  end loop;
end;
$$;

notify pgrst, 'reload schema';
