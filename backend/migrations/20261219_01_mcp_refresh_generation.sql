-- Migration date: 2026-12-19
-- Reserve discovery before network work; apply one complete catalogue atomically.
-- Drain every legacy direct refresh writer before enabling this path.
alter table public.user_mcp_connectors
  add column if not exists refresh_generation uuid not null default gen_random_uuid();

create or replace function public.invalidate_mcp_refresh_configuration()
returns trigger language plpgsql security invoker set search_path = public, pg_temp as $$
begin
  if row(new.user_id, new.org_id, new.name, new.server_url, new.auth_type,
         new.encrypted_auth_config, new.auth_config_iv, new.auth_config_tag)
     is distinct from
     row(old.user_id, old.org_id, old.name, old.server_url, old.auth_type,
         old.encrypted_auth_config, old.auth_config_iv, old.auth_config_tag) then
    new.refresh_generation := gen_random_uuid();
  end if;
  return new;
end;
$$;
drop trigger if exists invalidate_mcp_refresh_configuration on public.user_mcp_connectors;
create trigger invalidate_mcp_refresh_configuration before update on public.user_mcp_connectors
for each row execute function public.invalidate_mcp_refresh_configuration();

create or replace function public.invalidate_mcp_refresh_grant()
returns trigger language plpgsql security invoker set search_path = public, pg_temp as $$
begin
  if tg_op <> 'UPDATE' then
    update public.user_mcp_connectors set refresh_generation = gen_random_uuid()
      where id = case when tg_op = 'DELETE' then old.connector_id else new.connector_id end;
  elsif row(new.connector_id, new.grant_id, coalesce(new.authorization_server, ''),
            new.token_endpoint, new.client_id, coalesce(new.resource, ''))
     is distinct from row(old.connector_id, old.grant_id, coalesce(old.authorization_server, ''),
            old.token_endpoint, old.client_id, coalesce(old.resource, '')) then
    -- Reassignment invalidates both discoveries; acquire both parents in a
    -- stable order before changing either fence.
    perform id from public.user_mcp_connectors
      where id in (old.connector_id, new.connector_id) order by id for update;
    update public.user_mcp_connectors set refresh_generation = gen_random_uuid()
      where id in (old.connector_id, new.connector_id);
  end if;
  return null;
end;
$$;
drop trigger if exists invalidate_mcp_refresh_grant on public.user_mcp_oauth_tokens;
create trigger invalidate_mcp_refresh_grant after insert or update or delete on public.user_mcp_oauth_tokens
for each row execute function public.invalidate_mcp_refresh_grant();

create or replace function public.reserve_mcp_tool_refresh(p_user_id uuid, p_connector_id uuid)
returns jsonb language plpgsql security invoker set search_path = public, pg_temp as $$
declare connector public.user_mcp_connectors%rowtype;
begin
  update public.user_mcp_connectors set refresh_generation = gen_random_uuid()
    where id = p_connector_id and user_id = p_user_id returning * into connector;
  if not found then raise exception 'MCP connector not found' using errcode = 'P0002'; end if;
  return to_jsonb(connector);
end;
$$;

create or replace function public.apply_mcp_tool_refresh(p_user_id uuid, p_connector_id uuid, p_generation uuid, p_tools jsonb)
returns text language plpgsql security invoker set search_path = public, pg_temp as $$
declare connector public.user_mcp_connectors%rowtype;
begin
  select * into connector from public.user_mcp_connectors
    where id = p_connector_id and user_id = p_user_id for update;
  if not found then raise exception 'MCP connector not found' using errcode = 'P0002'; end if;
  if connector.refresh_generation is distinct from p_generation then return 'superseded'; end if;
  if jsonb_typeof(p_tools) is distinct from 'array' then
    raise exception 'Invalid MCP catalogue' using errcode = '22023';
  end if;
  if exists (select 1 from jsonb_array_elements(p_tools) t
      where jsonb_typeof(t) is distinct from 'object'
        or jsonb_typeof(t->'tool_name') is distinct from 'string'
        or jsonb_typeof(t->'openai_tool_name') is distinct from 'string'
        or coalesce(t->>'tool_name','') = '' or coalesce(t->>'openai_tool_name','') = '')
     or exists (select 1 from jsonb_array_elements(p_tools) t group by t->>'tool_name' having count(*) > 1) then
    raise exception 'Invalid MCP catalogue names' using errcode = '22023';
  end if;
  -- Validate TypeScript allocations against ALL retained reservations under lock.
  if exists (select 1 from public.user_mcp_connector_tools old
      join jsonb_array_elements(p_tools) t on old.tool_name = t->>'tool_name'
      where old.connector_id = p_connector_id and old.openai_tool_name <> t->>'openai_tool_name') then
    raise exception 'MCP alias ownership changed' using errcode = '22023';
  end if;
  insert into public.user_mcp_connector_tools
    (connector_id,tool_name,openai_tool_name,title,description,input_schema,output_schema,annotations,requires_confirmation,available,last_seen_at)
  select p_connector_id,t->>'tool_name',t->>'openai_tool_name',t->>'title',t->>'description',
    coalesce(t->'input_schema','{}'::jsonb),nullif(t->'output_schema','null'::jsonb),
    coalesce(t->'annotations','{}'::jsonb),coalesce((t->>'requires_confirmation')::boolean,false),true,now()
  from jsonb_array_elements(p_tools) t
  on conflict (connector_id,tool_name) do update set
    title=excluded.title,description=excluded.description,input_schema=excluded.input_schema,
    output_schema=excluded.output_schema,annotations=excluded.annotations,
    requires_confirmation=excluded.requires_confirmation,available=true,last_seen_at=excluded.last_seen_at;
  update public.user_mcp_connector_tools old
    set available=false,enabled=false,approval_epoch=gen_random_uuid()
    where old.connector_id=p_connector_id and old.available is distinct from false
      and not exists(select 1 from jsonb_array_elements(p_tools) t where t->>'tool_name'=old.tool_name);
  -- Consume the token, so the same successful payload cannot be replayed.
  update public.user_mcp_connectors set refresh_generation=gen_random_uuid() where id=p_connector_id;
  return 'applied';
end;
$$;

revoke all on function public.invalidate_mcp_refresh_configuration() from public, anon, authenticated;
revoke all on function public.invalidate_mcp_refresh_grant() from public, anon, authenticated;
revoke all on function public.reserve_mcp_tool_refresh(uuid,uuid) from public, anon, authenticated;
revoke all on function public.apply_mcp_tool_refresh(uuid,uuid,uuid,jsonb) from public, anon, authenticated;
grant execute on function public.invalidate_mcp_refresh_configuration() to service_role;
grant execute on function public.invalidate_mcp_refresh_grant() to service_role;
grant execute on function public.reserve_mcp_tool_refresh(uuid,uuid) to service_role;
grant execute on function public.apply_mcp_tool_refresh(uuid,uuid,uuid,jsonb) to service_role;
