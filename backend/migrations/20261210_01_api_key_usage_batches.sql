-- Migration date: 2026-12-10
--
-- A batch of usage totals is added at most once.
--
-- The backend writes its totals in batches and sends a batch again when the
-- write fails. A write can commit and still look failed (its answer is lost
-- on the way back), and record_api_key_usage() only adds, so the second send
-- counted the same requests and tokens twice.
--
-- Every batch now carries an id that stays the same each time it is sent:
--
--   api_key_usage_batches      the ids of the batches already added
--   record_api_key_usage()     takes the id first; a batch whose id is
--                              already there adds nothing. The id and the
--                              totals commit together, so a batch whose
--                              write failed before commit is added when it
--                              is sent again.
--
-- Only record_api_key_usage() reads or writes the ids.
--
-- Safe to re-run: create ... if not exists, drop ... if exists, create or
-- replace, and grants that are restated.

create table if not exists public.api_key_usage_batches (
  batch_id uuid primary key,
  recorded_at timestamptz not null default now()
);

-- Serves the clearing of old ids.
create index if not exists api_key_usage_batches_recorded_at
  on public.api_key_usage_batches (recorded_at);

alter table public.api_key_usage_batches enable row level security;
revoke all on public.api_key_usage_batches from public, anon, authenticated;

-- The function without a batch id is replaced, not kept beside this one.
drop function if exists public.record_api_key_usage(jsonb);

-- Adds a batch of daily totals, once: `p_batch_id` names the batch, and
-- `p_rows` is a JSON array of objects with the columns of
-- api_key_usage_daily (user_id, org_id, day, model, provider, key_source,
-- surface, requests and the four token counts). A personal organization's id
-- is stored as the Personal workspace (null). Rows whose account or
-- organization has gone since the call are skipped.
create or replace function public.record_api_key_usage(p_batch_id uuid, p_rows jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_batch_id is null then
    raise exception 'record_api_key_usage expects a batch id'
      using errcode = '22023';
  end if;
  if p_rows is null or jsonb_typeof(p_rows) <> 'array' then
    raise exception 'record_api_key_usage expects a JSON array'
      using errcode = '22023';
  end if;

  -- A batch sent again after a write that had committed finds its id here
  -- and adds nothing. One sent again while its first write is still running
  -- waits on this insert until that write commits or rolls back.
  insert into public.api_key_usage_batches (batch_id)
  values (p_batch_id)
  on conflict (batch_id) do nothing;
  if not found then
    return;
  end if;

  -- Ids are needed only while their batch may be sent again, which is
  -- seconds. Old ones are cleared a few at a time, leaving any that another
  -- writer is clearing.
  delete from public.api_key_usage_batches
  where batch_id in (
    select b.batch_id
    from public.api_key_usage_batches b
    where b.recorded_at < now() - interval '1 day'
    order by b.recorded_at
    limit 200
    for update skip locked
  );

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

revoke all on function public.record_api_key_usage(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.record_api_key_usage(uuid, jsonb) to service_role;
