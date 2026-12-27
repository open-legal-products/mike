-- Migration date: 2026-12-09
--
-- Model usage on API keys, kept as daily totals for Settings > Usage and an
-- organization's Usage page. The backend adds up the tokens of every model
-- call in memory and writes them every few seconds in one call:
--
--   api_key_usage_daily        one row per person, workspace, UTC day,
--                              model, provider, key source and feature, with
--                              additive request and token counts
--   record_api_key_usage()     adds one batch into those rows
--
-- Only the backend reads or writes the rows (service role). It shows a
-- person their own usage, and an organization's owners and admins the usage
-- of everyone in it. Rows go with their account or organization.
--
-- Safe to re-run: create ... if not exists, create or replace, and grants
-- that are restated.

create table if not exists public.api_key_usage_daily (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  -- The team organization the work was in; null for the Personal workspace.
  org_id uuid references public.organizations(id) on delete cascade,
  day date not null,
  model text not null check (length(model) between 1 and 200),
  provider text not null check (length(provider) between 1 and 60),
  -- Whose key the call ran on: the person's own, their organization's, or
  -- the deployment's (its environment).
  key_source text not null check (key_source in ('user', 'org', 'env')),
  -- Where in the app the call was made: chat, tabular review, titles, ...
  surface text not null check (length(surface) between 1 and 60),
  requests bigint not null default 0 check (requests >= 0),
  -- Input excludes the prompt read from or written to a provider's cache,
  -- which the two cache columns count.
  input_tokens bigint not null default 0 check (input_tokens >= 0),
  output_tokens bigint not null default 0 check (output_tokens >= 0),
  cache_read_tokens bigint not null default 0 check (cache_read_tokens >= 0),
  cache_write_tokens bigint not null default 0 check (cache_write_tokens >= 0),
  updated_at timestamptz not null default now()
);

-- The row's identity; also serves a person's own reads (user, workspace, day).
create unique index if not exists api_key_usage_daily_key
  on public.api_key_usage_daily (
    user_id,
    (coalesce(org_id, '00000000-0000-0000-0000-000000000000'::uuid)),
    day, model, provider, key_source, surface
  );

-- An organization's reads, every member's rows over a range of days.
create index if not exists api_key_usage_daily_org_day
  on public.api_key_usage_daily (org_id, day)
  where org_id is not null;

alter table public.api_key_usage_daily enable row level security;
revoke all on public.api_key_usage_daily from public, anon, authenticated;
grant select on public.api_key_usage_daily to service_role;

-- Adds a batch of daily totals: a JSON array of objects with the columns
-- above (user_id, org_id, day, model, provider, key_source, surface,
-- requests and the four token counts). A personal organization's id is
-- stored as the Personal workspace (null). Rows whose account or
-- organization has gone since the call are skipped.
create or replace function public.record_api_key_usage(p_rows jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_rows is null or jsonb_typeof(p_rows) <> 'array' then
    raise exception 'record_api_key_usage expects a JSON array'
      using errcode = '22023';
  end if;

  insert into public.api_key_usage_daily as u (
    user_id, org_id, day, model, provider, key_source, surface, requests,
    input_tokens, output_tokens, cache_read_tokens, cache_write_tokens
  )
  select
    r.user_id,
    case when o.kind = 'team' then o.id end,
    r.day, r.model, r.provider, r.key_source, r.surface,
    sum(greatest(coalesce(r.requests, 0), 0)),
    sum(greatest(coalesce(r.input_tokens, 0), 0)),
    sum(greatest(coalesce(r.output_tokens, 0), 0)),
    sum(greatest(coalesce(r.cache_read_tokens, 0), 0)),
    sum(greatest(coalesce(r.cache_write_tokens, 0), 0))
  from jsonb_to_recordset(p_rows) as r(
    user_id uuid,
    org_id uuid,
    day date,
    model text,
    provider text,
    key_source text,
    surface text,
    requests bigint,
    input_tokens bigint,
    output_tokens bigint,
    cache_read_tokens bigint,
    cache_write_tokens bigint
  )
  join auth.users a on a.id = r.user_id
  left join public.organizations o on o.id = r.org_id
  -- A named organization that no longer exists drops its rows rather than
  -- filing them under Personal.
  where (r.org_id is null or o.id is not null)
    and r.day is not null
  group by
    r.user_id, case when o.kind = 'team' then o.id end,
    r.day, r.model, r.provider, r.key_source, r.surface
  -- One order for every writer, so concurrent batches cannot deadlock.
  order by 1, 2, 3, 4, 5, 6, 7
  on conflict (
    user_id,
    (coalesce(org_id, '00000000-0000-0000-0000-000000000000'::uuid)),
    day, model, provider, key_source, surface
  )
  do update set
    requests = u.requests + excluded.requests,
    input_tokens = u.input_tokens + excluded.input_tokens,
    output_tokens = u.output_tokens + excluded.output_tokens,
    cache_read_tokens = u.cache_read_tokens + excluded.cache_read_tokens,
    cache_write_tokens = u.cache_write_tokens + excluded.cache_write_tokens,
    updated_at = now();
end;
$$;

revoke all on function public.record_api_key_usage(jsonb) from public, anon, authenticated;
grant execute on function public.record_api_key_usage(jsonb) to service_role;
