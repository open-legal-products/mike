-- Migration date: 2026-12-29
-- An anonymous Data API request is answered as it was before the request gate.
--
-- PostgREST calls authz.check_request() as the role a request runs as. The
-- gate refused the anonymous role, and 20261216_21 then took the schema from
-- it, so an anonymous request failed before the gate was even asked:
-- "permission denied for schema authz". That changed something for installs
-- that never turned DB_ACCESS_MODE=user on: `GET /rest/v1/` with the
-- publishable key alone, which answered 200 with the API's description,
-- answered 401. The gateway of a Compose install on the bundled Supabase
-- asks exactly that to see whether PostgREST is up, and went unhealthy.
--
-- The anonymous role holds no table and no function of Mike's, before the
-- gate or since: every table is revoked from it and has row-level security
-- with no policy for it. So the gate has nothing to keep from it, and lets
-- it through to be answered by those privileges, as it always was. A
-- signed-in request is what the policies are for, and is still refused
-- unless it carries a registered gate secret.

grant usage on schema authz to anon;

create or replace function authz.check_request()
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_role text := authz.request_role();
  v_headers text;
  v_secret text;
begin
  -- The secret key bypasses row-level security, and nobody anonymous holds
  -- anything: neither has something here to be kept from.
  if v_role = 'service_role' or v_role = 'anon' then
    return;
  end if;

  if v_role = 'authenticated' then
    v_headers := nullif(current_setting('request.headers', true), '');
    if v_headers is not null then
      v_secret := v_headers::json ->> 'x-mike-backend';
    end if;
    if v_secret is null or not exists (
      select 1
      from authz.gate_keys g
      where g.key_sha256 = encode(sha256(convert_to(v_secret, 'UTF8')), 'hex')
    ) then
      raise exception 'direct access to the database API is not allowed'
        using errcode = '42501';
    end if;

    -- Through the backend. The sign-in rules follow.
    perform authz.enforce_sign_in_rules(
      current_setting('request.method', true),
      current_setting('request.path', true));
    return;
  end if;

  raise exception 'direct access to the database API is not allowed'
    using errcode = '42501';
end;
$$;

revoke all on function authz.check_request() from public;
grant execute on function authz.check_request() to anon, authenticated, service_role;

notify pgrst, 'reload schema';
