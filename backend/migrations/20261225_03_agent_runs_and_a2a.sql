-- Migration date: 2026-12-25
--
-- Runs that work without anyone watching the chat, and the Agent2Agent (A2A)
-- protocol in both directions:
--
--   a2a_clients           tokens other agents use to start runs in Mike, one
--                         person and workspace each; only a hash is stored
--   agent_run_schedules   prompts that run on a cron schedule
--   user_a2a_agents       remote A2A agents a person lets the assistant
--                         delegate to; credentials encrypted like connectors
--   user_a2a_agent_oauth  an agent's OAuth sign-in: client and tokens, encrypted
--   a2a_oauth_states      sign-ins in progress (state hash, PKCE verifier)
--   agent_runs            one row per run, whatever started it; the run's
--                         transcript is an ordinary chat
--   a2a_remote_tasks      tasks the assistant handed to remote agents; their
--                         results wake the chat when they come back
--
-- chat_messages.origin marks a user-role message nobody typed: an incoming
-- agent's message, or the results of remote agents.
--
-- Everything belongs to one person in one workspace: org_id is a team
-- organization's id, or null for Personal. A row for an organization is tied
-- to the membership (as user_mcp_connectors is) and goes when the person
-- leaves. Only the backend reads or writes these tables (service role).
--
-- A remote agent's permission says whether a message to it waits for
-- approval ('ask', the default) or is sent at once ('allow'). A run keeps
-- the start of its answer as plain text (answer_excerpt) for the Runs list.
--
-- Safe to re-run: create ... if not exists, columns added if missing, and
-- constraints and grants that are restated.

create table if not exists public.a2a_clients (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  org_id uuid,
  -- Runs it starts are filed in this project when set.
  project_id uuid references public.projects(id) on delete cascade,
  name text not null check (length(name) between 1 and 100),
  -- sha256 of the token, hex. The token itself is shown once.
  token_hash text not null unique check (token_hash ~ '^[a-f0-9]{64}$'),
  -- The token's first characters, so the person can tell tokens apart.
  token_prefix text not null check (length(token_prefix) between 8 and 24),
  last_used_at timestamptz,
  created_at timestamptz not null default now(),
  constraint a2a_clients_workspace_member_fkey
    foreign key (org_id, user_id)
    references public.org_members(org_id, user_id) on delete cascade
);

create index if not exists idx_a2a_clients_user_workspace
  on public.a2a_clients(user_id, org_id);
create index if not exists idx_a2a_clients_org
  on public.a2a_clients(org_id) where org_id is not null;

create table if not exists public.agent_run_schedules (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  org_id uuid,
  project_id uuid references public.projects(id) on delete cascade,
  name text not null check (length(name) between 1 and 100),
  prompt text not null check (length(prompt) between 1 and 20000),
  -- Five-field cron expression, read in time_zone (an IANA name).
  cron text not null check (length(cron) between 9 and 120),
  time_zone text not null check (length(time_zone) between 1 and 64),
  -- The chat model for its runs; null uses the person's default.
  model text check (model is null or length(model) between 1 and 200),
  enabled boolean not null default true,
  -- The next time it is due; claimed by moving it forward.
  next_run_at timestamptz,
  last_run_at timestamptz,
  -- The last due time skipped because the previous run had not finished.
  last_skipped_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint agent_run_schedules_workspace_member_fkey
    foreign key (org_id, user_id)
    references public.org_members(org_id, user_id) on delete cascade
);

create index if not exists idx_agent_run_schedules_user_workspace
  on public.agent_run_schedules(user_id, org_id);
create index if not exists idx_agent_run_schedules_org
  on public.agent_run_schedules(org_id) where org_id is not null;
create index if not exists idx_agent_run_schedules_due
  on public.agent_run_schedules(next_run_at) where enabled;

create table if not exists public.user_a2a_agents (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  org_id uuid,
  name text not null check (length(name) between 1 and 100),
  description text check (description is null or length(description) <= 2000),
  -- Where the agent card was read, and the JSON-RPC endpoint it names.
  card_url text not null,
  endpoint_url text not null,
  -- The card's skills: [{ id, name, description }].
  skills jsonb not null default '[]'::jsonb,
  -- What the card says the agent can do to tell Mike a task changed.
  supports_push boolean not null default false,
  supports_streaming boolean not null default false,
  -- none, a bearer token the person pasted (encrypted_auth_config), or an
  -- OAuth sign-in (user_a2a_agent_oauth).
  auth_type text not null default 'none' check (auth_type in ('none', 'bearer', 'oauth')),
  encrypted_auth_config text,
  auth_config_iv text,
  auth_config_tag text,
  enabled boolean not null default true,
  -- Whether a message to the agent waits for approval ('ask') or is sent at
  -- once ('allow').
  permission text not null default 'ask'
    constraint user_a2a_agents_permission_check
    check (permission in ('allow', 'ask')),
  card_fetched_at timestamptz,
  last_used_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint user_a2a_agents_workspace_member_fkey
    foreign key (org_id, user_id)
    references public.org_members(org_id, user_id) on delete cascade
);

create index if not exists idx_user_a2a_agents_user_workspace
  on public.user_a2a_agents(user_id, org_id);
create index if not exists idx_user_a2a_agents_org
  on public.user_a2a_agents(org_id) where org_id is not null;

-- An agent whose card asks for an OAuth sign-in: where Mike signs the person
-- in, the client Mike is there, and the person's tokens. The access token is
-- refreshed shortly before it expires, by one process at a time: a refresh
-- token may be good for one use only.
create table if not exists public.user_a2a_agent_oauth (
  agent_id uuid primary key references public.user_a2a_agents(id) on delete cascade,
  -- The authorization server, as its metadata names itself, and its endpoints.
  issuer text not null check (length(issuer) between 1 and 2048),
  -- Whether the issuer came from discovery metadata; only then is the
  -- authorization response's `iss` (RFC 9207) compared with it.
  issuer_from_metadata boolean not null default false,
  authorization_endpoint text not null check (length(authorization_endpoint) between 1 and 2048),
  token_endpoint text not null check (length(token_endpoint) between 1 and 2048),
  -- RFC 7591 dynamic client registration, when the server offers it.
  registration_endpoint text check (registration_endpoint is null or length(registration_endpoint) <= 2048),
  -- Space-separated, as requested.
  scope text not null default '' check (length(scope) <= 2000),
  -- provided: the client the person entered with the agent (a secret only
  -- for a confidential client); registered: Mike registered itself (RFC 7591).
  client_source text check (client_source is null or client_source in ('provided', 'registered')),
  client_id text check (client_id is null or length(client_id) between 1 and 512),
  encrypted_client_secret text,
  client_secret_iv text,
  client_secret_tag text,
  -- A new id on every sign-in, not on a refresh: approvals are pinned to it.
  grant_id uuid,
  encrypted_access_token text,
  access_token_iv text,
  access_token_tag text,
  encrypted_refresh_token text,
  refresh_token_iv text,
  refresh_token_tag text,
  expires_at timestamptz,
  refresh_lease_until timestamptz,
  signed_in_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- A sign-in in progress: the state sent to the authorization server (hashed)
-- and the PKCE verifier (encrypted), for ten minutes.
create table if not exists public.a2a_oauth_states (
  id uuid primary key default gen_random_uuid(),
  state_hash text not null unique check (state_hash ~ '^[a-f0-9]{64}$'),
  user_id uuid not null references auth.users(id) on delete cascade,
  agent_id uuid not null references public.user_a2a_agents(id) on delete cascade,
  encrypted_state text not null,
  state_iv text not null,
  state_tag text not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create index if not exists idx_a2a_oauth_states_agent
  on public.a2a_oauth_states(agent_id);
create index if not exists idx_a2a_oauth_states_user
  on public.a2a_oauth_states(user_id);

create table if not exists public.agent_runs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  org_id uuid,
  -- The run's transcript. Deleting the chat deletes the run.
  chat_id uuid not null references public.chats(id) on delete cascade,
  -- remote_agents: a run that takes in results remote agents sent back to
  -- a chat that had no open run.
  source text not null check (source in ('schedule', 'a2a', 'remote_agents')),
  schedule_id uuid references public.agent_run_schedules(id) on delete set null,
  a2a_client_id uuid references public.a2a_clients(id) on delete set null,
  -- The caller's A2A contextId; a later message with it continues the chat.
  a2a_context_id text check (a2a_context_id is null or length(a2a_context_id) <= 200),
  prompt text not null check (length(prompt) between 1 and 20000),
  status text not null default 'queued'
    check (status in ('queued', 'running', 'waiting_for_user', 'waiting_for_agents', 'completed', 'failed', 'canceled', 'expired')),
  -- A static code naming why a run failed, never provider or database text.
  error_code text check (error_code is null or length(error_code) <= 60),
  -- The assistant message the run answered in.
  assistant_message_id uuid,
  -- The start of that answer as plain text, for the Runs list.
  answer_excerpt text
    constraint agent_runs_answer_excerpt_length
    check (answer_excerpt is null or char_length(answer_excerpt) <= 300),
  waiting_since timestamptz,
  expires_at timestamptz,
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint agent_runs_workspace_member_fkey
    foreign key (org_id, user_id)
    references public.org_members(org_id, user_id) on delete cascade
);

create index if not exists idx_agent_runs_user_created
  on public.agent_runs(user_id, created_at desc);
create index if not exists idx_agent_runs_org
  on public.agent_runs(org_id) where org_id is not null;
create index if not exists idx_agent_runs_chat
  on public.agent_runs(chat_id);
create index if not exists idx_agent_runs_active
  on public.agent_runs(status, updated_at)
  where status in ('queued', 'running', 'waiting_for_user', 'waiting_for_agents');
create index if not exists idx_agent_runs_schedule
  on public.agent_runs(schedule_id) where schedule_id is not null;
create index if not exists idx_agent_runs_a2a_context
  on public.agent_runs(a2a_client_id, a2a_context_id)
  where a2a_context_id is not null;
-- One open run per chat and per schedule: two starts that race (two A2A
-- messages in one context, "Run now" during the sweep) cannot both insert.
create unique index if not exists agent_runs_one_open_per_chat
  on public.agent_runs(chat_id)
  where status in ('queued', 'running', 'waiting_for_user', 'waiting_for_agents');
create unique index if not exists agent_runs_one_open_per_schedule
  on public.agent_runs(schedule_id)
  where schedule_id is not null
    and status in ('queued', 'running', 'waiting_for_user', 'waiting_for_agents');

-- One open run per incoming agent's context: two first messages in a new
-- context that race each create a chat, so the per-chat index cannot catch
-- them; the second is refused instead of splitting the conversation.
create unique index if not exists agent_runs_one_open_per_a2a_context
  on public.agent_runs(a2a_client_id, a2a_context_id)
  where a2a_context_id is not null
    and status in ('queued', 'running', 'waiting_for_user', 'waiting_for_agents');

-- Limits concurrent starts must not exceed together (the backend checks them
-- first, for a clear answer): 5 runs queued or running per person and 20
-- unfinished runs per incoming agent. An advisory lock per owner makes the
-- count and the insert one step; the backend maps the static messages.
create or replace function public.enforce_agent_run_limits()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if new.status in ('queued', 'running') then
    perform pg_advisory_xact_lock(hashtextextended('agent_runs.user:' || new.user_id::text, 0));
    if (
      select count(*) from public.agent_runs
      where user_id = new.user_id and status in ('queued', 'running')
    ) >= 5 then
      raise exception using errcode = '23514', message = 'run_limit_reached';
    end if;
  end if;
  if new.a2a_client_id is not null then
    perform pg_advisory_xact_lock(hashtextextended('agent_runs.a2a_client:' || new.a2a_client_id::text, 0));
    if (
      select count(*) from public.agent_runs
      where a2a_client_id = new.a2a_client_id
        and status in ('queued', 'running', 'waiting_for_user', 'waiting_for_agents')
    ) >= 20 then
      raise exception using errcode = '23514', message = 'run_limit_reached';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists agent_runs_enforce_limits on public.agent_runs;
create trigger agent_runs_enforce_limits
  before insert on public.agent_runs
  for each row execute function public.enforce_agent_run_limits();

revoke all on function public.enforce_agent_run_limits()
  from public, anon, authenticated;

-- At most 20 schedules per person and workspace, also for creations that race.
create or replace function public.enforce_agent_run_schedule_limit()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  perform pg_advisory_xact_lock(
    hashtextextended('agent_run_schedules:' || new.user_id::text || ':' || coalesce(new.org_id::text, ''), 0)
  );
  if (
    select count(*) from public.agent_run_schedules
    where user_id = new.user_id and org_id is not distinct from new.org_id
  ) >= 20 then
    raise exception using errcode = '23514', message = 'schedule_limit_reached';
  end if;
  return new;
end;
$$;

drop trigger if exists agent_run_schedules_enforce_limit on public.agent_run_schedules;
create trigger agent_run_schedules_enforce_limit
  before insert on public.agent_run_schedules
  for each row execute function public.enforce_agent_run_schedule_limit();

revoke all on function public.enforce_agent_run_schedule_limit()
  from public, anon, authenticated;

create table if not exists public.a2a_remote_tasks (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  org_id uuid,
  -- The chat that waits for the result; it goes with the chat.
  chat_id uuid not null references public.chats(id) on delete cascade,
  agent_id uuid references public.user_a2a_agents(id) on delete set null,
  agent_name text not null check (length(agent_name) between 1 and 100),
  -- The endpoint the task was sent to; it is only ever asked about there.
  endpoint_url text not null check (length(endpoint_url) <= 2048),
  remote_task_id text not null check (length(remote_task_id) between 1 and 256),
  remote_context_id text check (remote_context_id is null or length(remote_context_id) <= 256),
  -- How Mike hears of a change: the agent pushes to Mike's webhook, Mike
  -- holds the agent's task stream open, or (neither offered) Mike polls.
  delivery text not null check (delivery in ('push', 'stream', 'poll')),
  -- sha256 of the push webhook's secret, hex.
  push_secret_hash text check (push_secret_hash is null or push_secret_hash ~ '^[a-f0-9]{64}$'),
  -- The task's last known A2A state, or 'expired'.
  state text not null check (length(state) between 1 and 30),
  -- waiting for the agent, ready to be taken into the chat, or delivered.
  status text not null default 'waiting' check (status in ('waiting', 'ready', 'delivered')),
  result_text text check (result_text is null or length(result_text) <= 40000),
  -- When the watcher looks at the task next, and who holds it until when.
  next_check_at timestamptz not null default now(),
  lease_until timestamptz,
  check_count integer not null default 0,
  expires_at timestamptz not null,
  ready_at timestamptz,
  delivered_at timestamptz,
  delivered_run_id uuid references public.agent_runs(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint a2a_remote_tasks_workspace_member_fkey
    foreign key (org_id, user_id)
    references public.org_members(org_id, user_id) on delete cascade
);

create index if not exists idx_a2a_remote_tasks_user
  on public.a2a_remote_tasks(user_id);
create index if not exists idx_a2a_remote_tasks_org
  on public.a2a_remote_tasks(org_id) where org_id is not null;
create index if not exists idx_a2a_remote_tasks_chat_open
  on public.a2a_remote_tasks(chat_id) where status <> 'delivered';
create index if not exists idx_a2a_remote_tasks_due
  on public.a2a_remote_tasks(next_check_at) where status = 'waiting';
create index if not exists idx_a2a_remote_tasks_delivered
  on public.a2a_remote_tasks(delivered_at) where status = 'delivered';
-- One open row per remote task in a chat: a task answered and sent again
-- gets a new row once the old one is delivered.
create unique index if not exists a2a_remote_tasks_one_open
  on public.a2a_remote_tasks(chat_id, endpoint_url, remote_task_id)
  where status <> 'delivered';

alter table public.chat_messages add column if not exists origin text;
alter table public.chat_messages drop constraint if exists chat_messages_origin_check;
alter table public.chat_messages add constraint chat_messages_origin_check
  check (origin is null or origin in ('a2a', 'remote_results'));

-- Restated so a table that already exists without these columns gets them,
-- with their constraints.
alter table public.user_a2a_agents
  add column if not exists permission text not null default 'ask';
alter table public.user_a2a_agents
  drop constraint if exists user_a2a_agents_permission_check;
alter table public.user_a2a_agents
  add constraint user_a2a_agents_permission_check
  check (permission in ('allow', 'ask'));

alter table public.user_a2a_agent_oauth
  add column if not exists issuer_from_metadata boolean not null default false;

alter table public.agent_runs
  add column if not exists answer_excerpt text;
alter table public.agent_runs
  drop constraint if exists agent_runs_answer_excerpt_length;
alter table public.agent_runs
  add constraint agent_runs_answer_excerpt_length
  check (answer_excerpt is null or char_length(answer_excerpt) <= 300);

alter table public.a2a_clients enable row level security;
alter table public.agent_run_schedules enable row level security;
alter table public.user_a2a_agents enable row level security;
alter table public.user_a2a_agent_oauth enable row level security;
alter table public.a2a_oauth_states enable row level security;
alter table public.agent_runs enable row level security;
alter table public.a2a_remote_tasks enable row level security;

revoke all on public.a2a_clients from anon, authenticated;
revoke all on public.agent_run_schedules from anon, authenticated;
revoke all on public.user_a2a_agents from anon, authenticated;
revoke all on public.user_a2a_agent_oauth from anon, authenticated;
revoke all on public.a2a_oauth_states from anon, authenticated;
revoke all on public.agent_runs from anon, authenticated;
revoke all on public.a2a_remote_tasks from anon, authenticated;

-- Answering a question of a run that was cancelled or expired is refused in
-- the single-use claim itself (see the function's comment).
create or replace function public.append_chat_ask_inputs_response(
  p_chat_id uuid,
  p_message_id uuid,
  p_author_user_id uuid,
  p_ask_event_id text,
  p_response jsonb
)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  target public.chat_messages%rowtype;
begin
  if coalesce(p_ask_event_id, '') = ''
     or (p_response->>'type') is distinct from 'ask_inputs_response'
     or (p_response->>'ask_event_id') is distinct from p_ask_event_id
     or (p_response->>'assistant_message_id') is distinct from p_message_id::text
     or jsonb_typeof(p_response->'responses') is distinct from 'array' then
    raise exception using errcode = '22023', message = 'invalid_ask_inputs_response';
  end if;

  select * into target
  from public.chat_messages
  where id = p_message_id
    and chat_id = p_chat_id
    and role = 'assistant'
  for update;
  if not found then return 'stale'; end if;
  if target.author_user_id is distinct from p_author_user_id then
    return 'forbidden';
  end if;
  if jsonb_typeof(target.content) <> 'array' then return 'stale'; end if;
  if not exists (
    select 1
    from jsonb_array_elements(target.content) event
    where event->>'type' = 'ask_inputs'
      and event->>'event_id' = p_ask_event_id
  ) then
    return 'stale';
  end if;
  if exists (
    select 1
    from jsonb_array_elements(target.content) event
    where event->>'type' = 'ask_inputs_response'
      and event->>'ask_event_id' = p_ask_event_id
  ) then
    return 'stale';
  end if;
  -- A question asked while a run that has since been cancelled or expired
  -- was open stays closed: checked in the claim itself, so an approval is
  -- either claimed before the run closed or refused, never lost between.
  if exists (
    select 1
    from public.agent_runs run
    where run.chat_id = p_chat_id
      and run.status = 'expired'
      and run.created_at <= target.created_at
      and run.finished_at >= target.created_at
  ) then
    return 'run_expired';
  end if;
  if exists (
    select 1
    from public.agent_runs run
    where run.chat_id = p_chat_id
      and run.status = 'canceled'
      and run.created_at <= target.created_at
      and run.finished_at >= target.created_at
  ) then
    return 'run_canceled';
  end if;

  update public.chat_messages
  set content = target.content || jsonb_build_array(p_response)
  where id = target.id;
  return 'appended';
end;
$$;

revoke all on function public.append_chat_ask_inputs_response(uuid, uuid, uuid, text, jsonb)
  from public, anon, authenticated;
