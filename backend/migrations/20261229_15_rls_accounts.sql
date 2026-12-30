-- Migration date: 2026-12-29

-- Row-level security for the accounts domain: profiles, personal settings,
-- personal provider keys, the CourtListener connector, quick actions, usage
-- totals, the Word sign-in handoff and the CourtListener reference index.
--
-- With DB_ACCESS_MODE=user each request reaches the database as the signed-in
-- user. What a user may touch here:
--
--   user_profiles                    open: own row; a column list of
--                                    preferences is writable, everything the
--                                    server decides (email, deletion fence,
--                                    login MFA, credits, tier, password
--                                    capability) is not
--   user_router_models               read own rows; written through
--                                    replace_user_router_models
--   quick_actions                    open: own rows, pointing at an assistant
--                                    skill the caller can use
--   api_key_usage_daily              read: own rows (Personal and live
--                                    organizations) and, for an organization's
--                                    owners and admins, all of its rows
--   courtlistener_*_index            read: public reference data
--   user_api_keys,
--   user_courtlistener_connections,
--   auth_handoff_tickets             closed: encrypted secrets, reached only
--                                    through the functions below, which hand
--                                    a user's own ciphertext only to that user
--   api_key_usage_batches,
--   schema_migrations                closed
--
-- Other people's profiles are reached only through lookup_profiles_by_ids and
-- lookup_profiles_by_emails, which take exact inputs and return the minimum.
--
-- Depends on 20261229_11_authz_request_identity.sql. Safe to re-run.

-- ---------------------------------------------------------------------------
-- Helpers (schema authz: verdicts about the caller only)
-- ---------------------------------------------------------------------------

-- When the caller has a verified second factor, the session must have used
-- it (aal2). The HTTP layer applies the same rule (requireMfaIfEnrolled) to
-- the routes that reach the functions using this; here it also binds a
-- caller who goes to the data API directly. The trusted path passes.
create or replace function authz.assert_mfa_if_enrolled()
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if authz.is_trusted_caller() then
    return;
  end if;
  if authz.has_verified_factor(authz.uid())
     and coalesce(authz.claim('aal'), '') <> 'aal2' then
    raise exception 'mfa_verification_required' using errcode = '42501';
  end if;
end;
$$;

-- A quick action may point only at an assistant skill the caller can use
-- (checkSkillAccess in quickActions.service.ts).
create or replace function authz.quick_action_skill_usable(p_skill_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.skills s
    where s.id = p_skill_id and s.type = 'assistant'
  ) and authz.skill_role(p_skill_id) is not null;
$$;

-- The organizations whose usage the caller administers.
create or replace function authz.admin_org_ids()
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
    where m.user_id = authz.uid()
      and m.role in ('owner', 'admin')
      and o.deleted_at is null;
end;
$$;

-- Of p_user_ids, the people the caller shares something with: themself, a
-- fellow member of a live organization, someone invited to one of the
-- caller's organizations (or who invited the caller), or the owner of or a
-- grantee on a project, tabular review, skill or chat the caller can reach.
-- Only these get an address and photo from lookup_profiles_by_*. Set based:
-- the caller's reachable projects, reviews and skills are computed once.
create or replace function authz.related_user_ids(p_user_ids uuid[])
returns setof uuid
language plpgsql
stable
security definer
set search_path = ''
-- One plan whatever the ids: planning this costs ten times what running it does.
set plan_cache_mode = 'force_generic_plan'
as $$
begin
  return query
    with me as (
      select authz.uid() as uid, authz.email() as email
    ),
    targets as (
      select p.user_id, lower(nullif(btrim(p.email), '')) as email
      from public.user_profiles p
      where p.user_id = any (p_user_ids)
    ),
    my_orgs as materialized (select o as org_id from authz.org_ids() o),
    my_projects as materialized (select x as project_id from authz.project_ids() x),
    my_reviews as materialized (select x as review_id from authz.review_ids() x),
    my_skills as materialized (select x as skill_id from authz.skill_ids() x)
    select t.user_id
    from targets t cross join me
    where me.uid is not null
      and (
        t.user_id = me.uid
        or exists (
          select 1 from public.org_members m
          where m.user_id = t.user_id
            and m.org_id in (select org_id from my_orgs)
        )
        or exists (
          select 1 from public.org_invitations i
          where i.status = 'pending'
            and i.org_id in (select org_id from my_orgs)
            and lower(i.email) = t.email
        )
        or exists (
          select 1 from public.org_invitations i
          where i.status = 'pending'
            and me.email <> ''
            and lower(i.email) = me.email
            and i.invited_by = t.user_id
        )
        or exists (
          select 1 from public.projects pr
          where pr.user_id = t.user_id
            and pr.id in (select project_id from my_projects)
        )
        or exists (
          select 1 from public.project_access_grants g
          where g.email = t.email
            and g.project_id in (select project_id from my_projects)
        )
        or exists (
          select 1 from public.tabular_reviews r
          where r.user_id = t.user_id
            and r.id in (select review_id from my_reviews)
        )
        or exists (
          select 1 from public.tabular_review_access_grants g
          where g.email = t.email
            and g.tabular_review_id in (select review_id from my_reviews)
        )
        or exists (
          select 1 from public.skills s
          where s.user_id = t.user_id
            and s.id in (select skill_id from my_skills)
        )
        or exists (
          select 1 from public.skill_shares sh
          where sh.skill_id in (select skill_id from my_skills)
            and (sh.shared_by_user_id = t.user_id or lower(sh.shared_with_email) = t.email)
        )
        or exists (
          select 1 from public.chat_access_grants g
          join public.chats c on c.id = g.chat_id
          where c.user_id = me.uid and g.email = t.email
        )
        or exists (
          select 1 from public.chat_access_grants g
          join public.chats c on c.id = g.chat_id
          where me.email <> '' and g.email = me.email and c.user_id = t.user_id
        )
      );
end;
$$;

revoke all on function authz.assert_mfa_if_enrolled() from public, anon;
revoke all on function authz.quick_action_skill_usable(uuid) from public, anon;
revoke all on function authz.admin_org_ids() from public, anon;
revoke all on function authz.related_user_ids(uuid[]) from public, anon;
grant execute on function
  authz.assert_mfa_if_enrolled(),
  authz.quick_action_skill_usable(uuid),
  authz.admin_org_ids(),
  authz.related_user_ids(uuid[])
to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- user_profiles
-- ---------------------------------------------------------------------------
--
-- Server-owned columns (never written by a user): id, user_id (after
-- insert), email (an authorization and lookup input, copied from auth.users
-- by sync_own_profile_email), account_deletion_requested_at (the deletion
-- fence requireAuth reads), mfa_on_login (set_own_mfa_on_login, which needs
-- the second factor), password_set_at (sync_user_password_set, verified
-- against auth.users), tier, message_credits_used, credits_reset_date
-- (reset_own_message_credits), response_style and web_search
-- (merge_user_*), created_at.

alter table public.user_profiles enable row level security;

revoke all on public.user_profiles from anon, authenticated;
grant select on public.user_profiles to authenticated;
grant insert (user_id) on public.user_profiles to authenticated;
grant update (
  display_name,
  profile_photo,
  organisation,
  jurisdiction,
  practice_setting,
  professional_title,
  practice_areas,
  onboarding_version,
  title_model,
  tabular_model,
  memory_curator_model,
  last_selected_chat_model,
  last_selected_reasoning_level,
  subagent_model,
  subagent_reasoning,
  quote_model,
  legal_research_us,
  quick_actions_visible,
  response_details_visible,
  dark_mode,
  project_memory_default,
  custom_instructions,
  updated_at
) on public.user_profiles to authenticated;

drop policy if exists user_profiles_select_own on public.user_profiles;

create policy user_profiles_select_own on public.user_profiles
  for select to authenticated
  using (user_id = (select authz.uid_in('/user_profiles')));

drop policy if exists user_profiles_insert_own on public.user_profiles;

create policy user_profiles_insert_own on public.user_profiles
  for insert to authenticated
  with check (user_id = (select authz.uid()));

drop policy if exists user_profiles_update_own on public.user_profiles;

create policy user_profiles_update_own on public.user_profiles
  for update to authenticated
  using (user_id = (select authz.uid()))
  with check (user_id = (select authz.uid()));

-- Copy the caller's address from auth.users into their own profile row,
-- creating the row if it is missing (syncProfileEmail in lib/userLookup.ts,
-- for user mode; requireAuth calls it on every request).
create or replace function public.sync_own_profile_email()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := authz.uid();
begin
  if v_uid is null then
    raise exception 'sync_own_profile_email needs a signed-in caller'
      using errcode = '42501';
  end if;
  perform authz.sync_profile_email(v_uid);
end;
$$;

revoke all on function public.sync_own_profile_email() from public, anon;
grant execute on function public.sync_own_profile_email() to authenticated, service_role;

-- Name, address and photo of exact user ids (loadCreatorProfiles,
-- loadProfileUsersByEmail). Any id gets its display name; the address and
-- photo only for people related to the caller (authz.related_user_ids). The
-- trusted path gets everything. At most 200 ids per call. Without
-- p_with_photo the photo (up to 700 KB a row) is not read at all.
create or replace function public.lookup_profiles_by_ids(p_user_ids uuid[], p_with_photo boolean default true)
returns table (user_id uuid, display_name text, email text, profile_photo text)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if coalesce(cardinality(p_user_ids), 0) > 200 then
    raise exception 'at most 200 ids per lookup' using errcode = '22023';
  end if;
  if coalesce(cardinality(p_user_ids), 0) = 0 then
    return;
  end if;
  if authz.is_trusted_caller() then
    return query
      select p.user_id, p.display_name, p.email,
             case when p_with_photo then p.profile_photo end
      from public.user_profiles p
      where p.user_id = any (p_user_ids);
    return;
  end if;
  if authz.uid() is null then
    raise exception 'lookup needs a signed-in caller' using errcode = '42501';
  end if;
  return query
    with related as materialized (
      select r as user_id from authz.related_user_ids(p_user_ids) r
    )
    select p.user_id,
           p.display_name,
           case when rel.user_id is not null then p.email end,
           case when p_with_photo and rel.user_id is not null then p.profile_photo end
    from public.user_profiles p
    left join related rel on rel.user_id = p.user_id
    where p.user_id = any (p_user_ids);
end;
$$;

-- People by exact address (findProfileUserByEmail, findMissingUserEmails,
-- loadProfileUsersByEmail). GET /user/lookup already tells any signed-in
-- user whether an address has an account and its display name; this adds
-- the account id. The photo only for people related to the caller. At most
-- 200 addresses per call; matching is case-insensitive and exact.
create or replace function public.lookup_profiles_by_emails(p_emails text[], p_with_photo boolean default true)
returns table (user_id uuid, email text, display_name text, profile_photo text)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_emails text[];
begin
  if coalesce(cardinality(p_emails), 0) > 200 then
    raise exception 'at most 200 addresses per lookup' using errcode = '22023';
  end if;
  select coalesce(array_agg(distinct lower(btrim(e))), '{}')
    into v_emails
  from unnest(coalesce(p_emails, '{}')) e
  where coalesce(btrim(e), '') <> '';
  if cardinality(v_emails) = 0 then
    return;
  end if;
  if authz.is_trusted_caller() then
    return query
      select p.user_id, lower(p.email), p.display_name,
             case when p_with_photo then p.profile_photo end
      from public.user_profiles p
      where lower(p.email) = any (v_emails)
        and p.email is not null and btrim(p.email) <> '';
    return;
  end if;
  if authz.uid() is null then
    raise exception 'lookup needs a signed-in caller' using errcode = '42501';
  end if;
  return query
    with found as materialized (
      select p.user_id, lower(p.email) as email, p.display_name,
             case when p_with_photo then p.profile_photo end as profile_photo
      from public.user_profiles p
      where lower(p.email) = any (v_emails)
        and p.email is not null and btrim(p.email) <> ''
    ),
    related as materialized (
      select r as user_id
      from authz.related_user_ids((select coalesce(array_agg(f.user_id), '{}') from found f)) r
    )
    select f.user_id, f.email, f.display_name,
           case when rel.user_id is not null then f.profile_photo end
    from found f
    left join related rel on rel.user_id = f.user_id;
end;
$$;

revoke all on function public.lookup_profiles_by_ids(uuid[], boolean) from public, anon;
revoke all on function public.lookup_profiles_by_emails(text[], boolean) from public, anon;
grant execute on function public.lookup_profiles_by_ids(uuid[], boolean) to authenticated, service_role;
grant execute on function public.lookup_profiles_by_emails(text[], boolean) to authenticated, service_role;

-- The monthly message-credit reset loadProfile performs when the reset date
-- has passed. Credits are server-owned, so a user cannot reset them at will.
create or replace function public.reset_own_message_credits(p_user_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- authz.assert_actor, asked of the one identity this function may be
  -- called with.
  if not (authz.is_trusted_caller()
          or coalesce(p_user_id = authz.uid_in('/rpc/reset_own_message_credits'), false)) then
    raise exception 'caller is not the acting user' using errcode = '42501';
  end if;
  update public.user_profiles
     set message_credits_used = 0,
         credits_reset_date = now() + interval '30 days',
         updated_at = now()
   where user_id = p_user_id
     and credits_reset_date < now();
end;
$$;

revoke all on function public.reset_own_message_credits(uuid) from public, anon;
grant execute on function public.reset_own_message_credits(uuid) to authenticated, service_role;

-- Turn login MFA on or off (setMfaOnLogin). Needs the second factor when the
-- caller has one (PATCH /user/security/mfa-login carries
-- requireMfaIfEnrolled); turning it on needs a verified TOTP factor, which
-- is read from auth.mfa_factors rather than the Auth admin API. Returns false
-- when there is none; the row is created if missing.
create or replace function public.set_own_mfa_on_login(p_user_id uuid, p_enabled boolean)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform authz.assert_actor(p_user_id);
  perform authz.assert_mfa_if_enrolled();
  if p_enabled is null then
    raise exception 'p_enabled is required' using errcode = '22023';
  end if;
  if p_enabled and not authz.has_verified_factor(p_user_id, true) then
    return false;
  end if;
  insert into public.user_profiles (user_id) values (p_user_id)
  on conflict (user_id) do nothing;
  update public.user_profiles
     set mfa_on_login = p_enabled, updated_at = now()
   where user_id = p_user_id;
  return true;
end;
$$;

revoke all on function public.set_own_mfa_on_login(uuid, boolean) from public, anon;
grant execute on function public.set_own_mfa_on_login(uuid, boolean) to authenticated, service_role;

-- Same signature and result as before; now bound to the caller.
create or replace function public.merge_user_response_style(p_user_id uuid, p_patch jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_result jsonb;
begin
  perform authz.assert_actor(p_user_id);
  update public.user_profiles
     set response_style = jsonb_strip_nulls(response_style || p_patch),
         updated_at = now()
   where user_id = p_user_id
     and jsonb_typeof(p_patch) = 'object'
  returning response_style into v_result;
  return v_result;
end;
$$;

create or replace function public.merge_user_web_search(p_user_id uuid, p_patch jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_result jsonb;
begin
  perform authz.assert_actor(p_user_id);
  update public.user_profiles
     set web_search = jsonb_strip_nulls(web_search || p_patch),
         updated_at = now()
   where user_id = p_user_id
     and jsonb_typeof(p_patch) = 'object'
  returning web_search into v_result;
  return v_result;
end;
$$;

revoke all on function public.merge_user_response_style(uuid, jsonb) from public, anon;
revoke all on function public.merge_user_web_search(uuid, jsonb) from public, anon;
grant execute on function public.merge_user_response_style(uuid, jsonb) to authenticated, service_role;
grant execute on function public.merge_user_web_search(uuid, jsonb) to authenticated, service_role;

create or replace function public.sync_user_password_set(p_user_id uuid)
returns timestamp with time zone
language plpgsql
security definer
set search_path = ''
as $$
declare
  recorded_at timestamptz;
begin
  perform authz.assert_actor(p_user_id);
  update public.user_profiles as profile
  set password_set_at = coalesce(profile.password_set_at, now()),
      updated_at = now()
  where profile.user_id = p_user_id
    and exists (
      select 1
      from auth.users as auth_user
      where auth_user.id = p_user_id
        and auth_user.encrypted_password is not null
        and auth_user.encrypted_password::text <> ''
    )
  returning profile.password_set_at into recorded_at;

  return recorded_at;
end;
$$;

revoke all on function public.sync_user_password_set(uuid) from public, anon;
grant execute on function public.sync_user_password_set(uuid) to authenticated, service_role;

-- Queue the account's deletion (deleteUserAccount). Writes the job queue and
-- hands over organizations, so it runs as definer, bound to the caller and
-- the caller's confirmed address; the job's email deletes grants by address.
-- Needs the second factor when the caller has one (DELETE /user/account
-- carries requireMfaIfEnrolled).
create or replace function public.request_account_deletion(p_user_id uuid, p_user_email text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare job_id uuid;
begin
  perform authz.assert_actor(p_user_id, p_user_email);
  perform authz.assert_mfa_if_enrolled();
  perform 1 from public.user_profiles where user_id=p_user_id for update;
  perform public.prepare_account_org_departures(p_user_id);
  insert into public.db_jobs(kind,payload,dedupe_key,max_attempts)
    values('account.delete',jsonb_build_object('userId',p_user_id,'userEmail',p_user_email),'account.delete:'||p_user_id,20)
    on conflict(dedupe_key) where dedupe_key is not null and status in ('pending','running') do update set dedupe_key=excluded.dedupe_key
    returning id into job_id;
  update public.user_profiles set account_deletion_requested_at=coalesce(account_deletion_requested_at,now()) where user_id=p_user_id;
  return job_id;
end;
$$;

revoke all on function public.request_account_deletion(uuid, text) from public, anon;
grant execute on function public.request_account_deletion(uuid, text) to authenticated, service_role;

-- Trigger functions on auth.users. A trigger fires whatever EXECUTE says;
-- nobody needs to call these directly.
revoke all on function public.handle_new_user() from public, anon, authenticated;
revoke all on function public.handle_user_email_updated() from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- user_router_models: read own rows; replaced only through the function
-- ---------------------------------------------------------------------------

alter table public.user_router_models enable row level security;

revoke all on public.user_router_models from anon, authenticated;
grant select on public.user_router_models to authenticated;

drop policy if exists user_router_models_select_own on public.user_router_models;

create policy user_router_models_select_own on public.user_router_models
  for select to authenticated
  using (user_id = (select authz.uid_in('/user_router_models')));

create or replace function public.replace_user_router_models(
  target_user_id uuid,
  target_router text,
  target_model_ids text[]
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform authz.assert_actor(target_user_id);

  if target_router is null or target_router !~ '^[a-z0-9][a-z0-9_-]{0,63}$' then
    raise exception 'Invalid router slug';
  end if;

  if coalesce(array_length(target_model_ids, 1), 0) > 50 then
    raise exception 'A router can have at most 50 selected models';
  end if;

  -- Serialize concurrent replacements of the same user+router selection.
  perform pg_advisory_xact_lock(
    hashtextextended(target_user_id::text || ':' || target_router, 0)
  );

  delete from public.user_router_models
  where user_id = target_user_id and router = target_router;

  insert into public.user_router_models (
    user_id,
    router,
    model_id,
    sort_order
  )
  select
    target_user_id,
    target_router,
    model_id,
    ordinality - 1
  from unnest(coalesce(target_model_ids, '{}'::text[]))
    with ordinality as selected(model_id, ordinality);
end;
$$;

revoke all on function public.replace_user_router_models(uuid, text, text[]) from public, anon;
grant execute on function public.replace_user_router_models(uuid, text, text[]) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- quick_actions: open, own rows, pointing at a usable assistant skill
-- ---------------------------------------------------------------------------

alter table public.quick_actions enable row level security;

revoke all on public.quick_actions from anon, authenticated;
grant select, delete on public.quick_actions to authenticated;
grant insert (
  user_id, skill_id, name, prompt, document_upload, enabled, sort_order, surface
) on public.quick_actions to authenticated;
grant update (
  skill_id, name, prompt, document_upload, enabled, sort_order, surface, updated_at
) on public.quick_actions to authenticated;

drop policy if exists quick_actions_select_own on public.quick_actions;

create policy quick_actions_select_own on public.quick_actions
  for select to authenticated
  using (user_id = (select authz.uid()));

drop policy if exists quick_actions_insert_own on public.quick_actions;

create policy quick_actions_insert_own on public.quick_actions
  for insert to authenticated
  with check (
    user_id = (select authz.uid())
    and authz.quick_action_skill_usable(skill_id)
  );

drop policy if exists quick_actions_update_own on public.quick_actions;

create policy quick_actions_update_own on public.quick_actions
  for update to authenticated
  using (user_id = (select authz.uid()))
  with check (
    user_id = (select authz.uid())
    and authz.quick_action_skill_usable(skill_id)
  );

drop policy if exists quick_actions_delete_own on public.quick_actions;

create policy quick_actions_delete_own on public.quick_actions
  for delete to authenticated
  using (user_id = (select authz.uid()));

-- ---------------------------------------------------------------------------
-- api_key_usage_daily: read only; written by record_api_key_usage
-- ---------------------------------------------------------------------------

alter table public.api_key_usage_daily enable row level security;
alter table public.api_key_usage_batches enable row level security;

revoke all on public.api_key_usage_daily from anon, authenticated;
revoke all on public.api_key_usage_batches from anon, authenticated;
grant select on public.api_key_usage_daily to authenticated;

-- Own usage in Personal and in organizations the caller still belongs to;
-- every member's usage in an organization the caller owns or administers
-- (viewerScope in usage.service.ts).
drop policy if exists api_key_usage_daily_select_visible on public.api_key_usage_daily;

create policy api_key_usage_daily_select_visible on public.api_key_usage_daily
  for select to authenticated
  using (
    (
      user_id = (select authz.uid())
      and (org_id is null or org_id in (select authz.org_ids()))
    )
    or org_id in (select authz.admin_org_ids())
  );

-- record_api_key_usage stays the worker's and the secret key's: a user could
-- otherwise write any totals for anyone. It is already executable by
-- service_role only; this keeps it that way on a re-run.
revoke all on function public.record_api_key_usage(uuid, jsonb) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- CourtListener reference index: public data, read only
-- ---------------------------------------------------------------------------

alter table public.courtlistener_citation_index enable row level security;
alter table public.courtlistener_opinion_cluster_index enable row level security;

revoke all on public.courtlistener_citation_index from anon, authenticated;
revoke all on public.courtlistener_opinion_cluster_index from anon, authenticated;
grant select on public.courtlistener_citation_index to authenticated;
grant select on public.courtlistener_opinion_cluster_index to authenticated;

drop policy if exists courtlistener_citation_index_select_all on public.courtlistener_citation_index;

create policy courtlistener_citation_index_select_all on public.courtlistener_citation_index
  for select to authenticated
  using (true);

drop policy if exists courtlistener_opinion_cluster_index_select_all on public.courtlistener_opinion_cluster_index;

create policy courtlistener_opinion_cluster_index_select_all on public.courtlistener_opinion_cluster_index
  for select to authenticated
  using (true);

-- ---------------------------------------------------------------------------
-- Closed tables
-- ---------------------------------------------------------------------------

alter table public.user_api_keys enable row level security;
alter table public.user_courtlistener_connections enable row level security;
alter table public.auth_handoff_tickets enable row level security;
alter table public.schema_migrations enable row level security;

revoke all on public.user_api_keys from anon, authenticated;
revoke all on public.user_courtlistener_connections from anon, authenticated;
revoke all on public.auth_handoff_tickets from anon, authenticated;
revoke all on public.schema_migrations from anon, authenticated;

-- ---------------------------------------------------------------------------
-- Personal provider keys (lib/providerCredentials/store.ts, enabled.ts)
-- ---------------------------------------------------------------------------
--
-- The key is encrypted by the backend (AES-256-GCM, a secret the database
-- never sees); these functions store and return the ciphertext of the
-- caller's own rows only.

create or replace function public.user_api_key_rows(p_user_id uuid)
returns table (
  id uuid,
  provider text,
  encrypted_key text,
  iv text,
  auth_tag text,
  settings jsonb,
  enabled boolean
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform authz.assert_actor(p_user_id);
  return query
    select k.id, k.provider, k.encrypted_key, k.iv, k.auth_tag, k.settings, k.enabled
    from public.user_api_keys k
    where k.user_id = p_user_id;
end;
$$;

-- Save or replace a key; a new key is a request to use it, so it is enabled.
create or replace function public.save_user_api_key(
  p_user_id uuid,
  p_provider text,
  p_encrypted_key text,
  p_iv text,
  p_auth_tag text,
  p_settings jsonb
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform authz.assert_actor(p_user_id);
  if coalesce(p_encrypted_key, '') = '' or coalesce(p_iv, '') = '' or coalesce(p_auth_tag, '') = '' then
    raise exception 'an encrypted key, iv and tag are required' using errcode = '22023';
  end if;
  insert into public.user_api_keys as k (
    user_id, provider, encrypted_key, iv, auth_tag, settings, enabled, updated_at
  )
  values (
    p_user_id, p_provider, p_encrypted_key, p_iv, p_auth_tag, p_settings, true, now()
  )
  on conflict (user_id, provider) do update
    set encrypted_key = excluded.encrypted_key,
        iv = excluded.iv,
        auth_tag = excluded.auth_tag,
        settings = excluded.settings,
        enabled = true,
        updated_at = now();
end;
$$;

create or replace function public.delete_user_api_key(p_user_id uuid, p_provider text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform authz.assert_actor(p_user_id);
  delete from public.user_api_keys
  where user_id = p_user_id and provider = p_provider;
end;
$$;

-- Change the setting saved with a key; false when there is no saved key.
create or replace function public.update_user_api_key_settings(
  p_user_id uuid,
  p_provider text,
  p_settings jsonb
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  perform authz.assert_actor(p_user_id);
  if p_settings is null then
    raise exception 'settings are required' using errcode = '22023';
  end if;
  update public.user_api_keys
     set settings = p_settings, updated_at = now()
   where user_id = p_user_id and provider = p_provider;
  get diagnostics v_count = row_count;
  return v_count > 0;
end;
$$;

-- Turn a saved key on or off (setApiKeyEnabledFor). Only a row that still has
-- its key can be turned on; turning on a row whose key the idle cleanup
-- erased removes it. Returns 'updated', 'removed' or 'not_found'.
create or replace function public.set_user_api_key_enabled(
  p_user_id uuid,
  p_provider text,
  p_enabled boolean
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  perform authz.assert_actor(p_user_id);
  if p_enabled is null then
    raise exception 'p_enabled is required' using errcode = '22023';
  end if;
  update public.user_api_keys
     set enabled = p_enabled, updated_at = now()
   where user_id = p_user_id
     and provider = p_provider
     and (not p_enabled or encrypted_key is not null);
  get diagnostics v_count = row_count;
  if v_count > 0 then
    return 'updated';
  end if;
  if p_enabled then
    delete from public.user_api_keys
     where user_id = p_user_id
       and provider = p_provider
       and encrypted_key is null;
    get diagnostics v_count = row_count;
    if v_count > 0 then
      return 'removed';
    end if;
  end if;
  return 'not_found';
end;
$$;

-- ---------------------------------------------------------------------------
-- CourtListener connector (user_courtlistener_connections)
-- ---------------------------------------------------------------------------

-- The caller's connection for one workspace (p_org_id null is Personal).
create or replace function public.courtlistener_connection_row(p_user_id uuid, p_org_id uuid)
returns table (id uuid, enabled boolean, encrypted_key text, iv text, auth_tag text)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform authz.assert_actor(p_user_id);
  return query
    select c.id, c.enabled, c.encrypted_key, c.iv, c.auth_tag
    from public.user_courtlistener_connections c
    where c.user_id = p_user_id
      and c.org_id is not distinct from p_org_id;
end;
$$;

-- Change the switch (p_enabled, null keeps it), the token (p_set_token: the
-- three encrypted parts, or all null to remove it), or both, creating the
-- connection on first use. An organization must be one the caller belongs
-- to (the membership foreign key requires it too).
create or replace function public.save_courtlistener_connection(
  p_user_id uuid,
  p_org_id uuid,
  p_enabled boolean,
  p_set_token boolean,
  p_encrypted_key text,
  p_iv text,
  p_auth_tag text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform authz.assert_actor(p_user_id);
  if p_org_id is not null
     and not authz.is_trusted_caller()
     and p_org_id not in (select authz.org_ids()) then
    raise exception 'not a member of this organization' using errcode = '42501';
  end if;
  if coalesce(p_set_token, false)
     and not ((p_encrypted_key is null and p_iv is null and p_auth_tag is null)
          or (coalesce(p_encrypted_key, '') <> '' and coalesce(p_iv, '') <> '' and coalesce(p_auth_tag, '') <> '')) then
    raise exception 'a token is all three encrypted parts or none' using errcode = '22023';
  end if;
  insert into public.user_courtlistener_connections as c (
    user_id, org_id, enabled, encrypted_key, iv, auth_tag, updated_at
  )
  values (
    p_user_id,
    p_org_id,
    coalesce(p_enabled, true),
    case when coalesce(p_set_token, false) then p_encrypted_key end,
    case when coalesce(p_set_token, false) then p_iv end,
    case when coalesce(p_set_token, false) then p_auth_tag end,
    now()
  )
  on conflict (user_id, org_id) do update
    set enabled = coalesce(p_enabled, c.enabled),
        encrypted_key = case when coalesce(p_set_token, false) then excluded.encrypted_key else c.encrypted_key end,
        iv = case when coalesce(p_set_token, false) then excluded.iv else c.iv end,
        auth_tag = case when coalesce(p_set_token, false) then excluded.auth_tag else c.auth_tag end,
        updated_at = now();
end;
$$;

-- Record that a stored credential of the caller's was used (at most once an
-- hour; recordStoredCredentialUse in lib/storedCredentials.ts). Only the
-- accounts domain's credential tables.
create or replace function public.record_own_credential_use(p_table text, p_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_trusted boolean := authz.is_trusted_caller();
  v_uid uuid := authz.uid();
begin
  if not v_trusted and v_uid is null then
    raise exception 'needs a signed-in caller' using errcode = '42501';
  end if;
  if p_table = 'user_api_keys' then
    update public.user_api_keys
       set last_used_at = now()
     where id = p_id
       and (v_trusted or user_id = v_uid)
       and (last_used_at is null or last_used_at < now() - interval '1 hour');
  elsif p_table = 'user_courtlistener_connections' then
    update public.user_courtlistener_connections
       set last_used_at = now()
     where id = p_id
       and (v_trusted or user_id = v_uid)
       and (last_used_at is null or last_used_at < now() - interval '1 hour');
  else
    raise exception 'unknown credential table' using errcode = '22023';
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- Word add-in sign-in handoff (lib/authHandoff.ts)
-- ---------------------------------------------------------------------------

-- Store a one-shot ticket for the caller's own session (issueAuthHandoff).
-- The session is encrypted by the backend with a secret the database never
-- sees; only the ticket's SHA-256 is stored. Expired tickets are cleared.
create or replace function public.issue_auth_handoff(
  p_user_id uuid,
  p_ticket_hash text,
  p_request_id text,
  p_origin text,
  p_encrypted_session text,
  p_session_iv text,
  p_session_tag text,
  p_ttl_seconds integer
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform authz.assert_actor(p_user_id);
  if p_ticket_hash is null or p_ticket_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'invalid ticket hash' using errcode = '22023';
  end if;
  -- Tidying up must not cost the caller their ticket.
  begin
    delete from public.auth_handoff_tickets where expires_at < now();
  exception when others then
    null;
  end;
  insert into public.auth_handoff_tickets (
    user_id, ticket_hash, request_id, origin,
    encrypted_session, session_iv, session_tag, expires_at
  )
  values (
    p_user_id, p_ticket_hash, p_request_id, p_origin,
    p_encrypted_session, p_session_iv, p_session_tag,
    now() + make_interval(secs => least(300, greatest(30, coalesce(p_ttl_seconds, 120))))
  );
end;
$$;

revoke all on function public.user_api_key_rows(uuid) from public, anon;
revoke all on function public.save_user_api_key(uuid, text, text, text, text, jsonb) from public, anon;
revoke all on function public.delete_user_api_key(uuid, text) from public, anon;
revoke all on function public.update_user_api_key_settings(uuid, text, jsonb) from public, anon;
revoke all on function public.set_user_api_key_enabled(uuid, text, boolean) from public, anon;
revoke all on function public.courtlistener_connection_row(uuid, uuid) from public, anon;
revoke all on function public.save_courtlistener_connection(uuid, uuid, boolean, boolean, text, text, text) from public, anon;
revoke all on function public.record_own_credential_use(text, uuid) from public, anon;
revoke all on function public.issue_auth_handoff(uuid, text, text, text, text, text, text, integer) from public, anon;

grant execute on function
  public.user_api_key_rows(uuid),
  public.save_user_api_key(uuid, text, text, text, text, jsonb),
  public.delete_user_api_key(uuid, text),
  public.update_user_api_key_settings(uuid, text, jsonb),
  public.set_user_api_key_enabled(uuid, text, boolean),
  public.courtlistener_connection_row(uuid, uuid),
  public.save_courtlistener_connection(uuid, uuid, boolean, boolean, text, text, text),
  public.record_own_credential_use(text, uuid),
  public.issue_auth_handoff(uuid, text, text, text, text, text, text, integer)
to authenticated, service_role;

notify pgrst, 'reload schema';
