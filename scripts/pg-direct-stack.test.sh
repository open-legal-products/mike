#!/usr/bin/env bash
# End-to-end proof that Mike's schema, GoTrue and the backend's runtime login
# work on plain Postgres. Runs scripts/pg-direct-stack.sh for real.
#
#   bash scripts/pg-direct-stack.test.sh
#
# Exits non-zero if any check fails. Uses throwaway data directories and ports
# from PG_DIRECT_TEST_PORT_BASE (default 26810) and removes both at the end;
# the stack in .pg-direct is not touched. After a failure the directory is
# kept, stopped, for its logs. Takes the same PG_DIRECT_BIN_DIR and
# PG_DIRECT_PSQL as the stack script, and needs full git history: the upgrade
# check starts from the schema baseline in .github/workflows/schema-drift.yml.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
STACK="$ROOT/scripts/pg-direct-stack.sh"
PRELUDE="$ROOT/backend/scripts/plain-postgres-prelude.sql"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/pg-direct-test.XXXXXX")"
WORK="$(cd "$WORK" && pwd -P)"
export PG_DIRECT_DATA_DIR="$WORK/stack"
export PG_DIRECT_PORT_BASE="${PG_DIRECT_TEST_PORT_BASE:-26810}"
FAILED=0

pass() { printf '  ok    %s\n' "$1"; }
fail() { printf '  FAIL  %s\n' "$1"; FAILED=1; }
# is <what> <actual> <expected>
is() { if [ "$2" = "$3" ]; then pass "$1"; else fail "$1 (expected '$3', got '$2')"; fi; }
# has <what> <text> <part>
has() { case "$2" in *"$3"*) pass "$1" ;; *) fail "$1 (no '$3' in: $(printf '%s' "$2" | tail -n 3))" ;; esac; }
lacks() { case "$2" in *"$3"*) fail "$1 (found '$3')" ;; *) pass "$1" ;; esac; }

cleanup() {
    local status=$?
    trap - EXIT
    [ -z "${LISTENER:-}" ] || kill "$LISTENER" 2>/dev/null || true
    [ ! -f "$WORK/standby/postmaster.pid" ] || "$PG_CTL" stop -D "$WORK/standby" -m immediate -w >/dev/null || true
    if [ -d "$PG_DIRECT_DATA_DIR" ]; then
        bash "$STACK" down >/dev/null 2>&1 || echo "Could not stop the stack in $PG_DIRECT_DATA_DIR" >&2
    fi
    if [ "$status" = 0 ]; then rm -rf "$WORK"; else echo "Logs are in $WORK" >&2; fi
    exit "$status"
}
trap cleanup EXIT

PSQL="${PG_DIRECT_PSQL:-$(command -v psql || true)}"
for dir in /opt/homebrew/opt/libpq/bin /usr/local/opt/libpq/bin; do
    [ -n "$PSQL" ] || [ ! -x "$dir/psql" ] || PSQL="$dir/psql"
done
[ -n "$PSQL" ] || { echo "psql is required" >&2; exit 1; }
BASELINE="$(sed -n 's/^  BASELINE_REF: //p' "$ROOT/.github/workflows/schema-drift.yml")"
git -C "$ROOT" cat-file -e "$BASELINE:backend/schema.sql" 2>/dev/null ||
    { echo "This checkout lacks commit $BASELINE; fetch the full history" >&2; exit 1; }

# sql <connection string> <statement>: the result, or the error text.
sql() { "$PSQL" "$1" -X -At -v ON_ERROR_STOP=1 -c "$2" 2>&1 || true; }
load_settings() { set -a; . "$PG_DIRECT_DATA_DIR/stack.env"; . "$PG_DIRECT_DATA_DIR/owner.env"; set +a; }
fingerprint() { "$PSQL" "$DATABASE_URL" -XAtq -v ON_ERROR_STOP=1 -f "$ROOT/backend/scripts/schema-fingerprint.sql" >"$1"; }
migrate() { PATH="$(dirname "$PSQL"):$PATH" bash "$ROOT/backend/scripts/migrate.sh" "$@"; }
# refusals: what the backend's own checks of its logins at startup say against
# the settings in the environment, a line for each that refuses.
refusals() {
    (cd "$ROOT/backend" && SENTRY_DISABLED=true node_modules/.bin/tsx - 2>&1 <<'TS'
const checks = [
  ["./src/lib/db/index.ts", "verifyDatabase"],
  ["./src/lib/auth/verify.ts", "verifyAuth"],
  ["./src/lib/auth/session.ts", "verifySignIn"],
];
// What refuses, and not what else a start logs.
const say = console.log;
console.log = () => {};
(async () => {
  for (const [file, name] of checks) {
    const { [name]: check } = await import(`${process.cwd()}/${file}`);
    await check().catch((error: Error) => say(error.message.replace(/\s+/g, " ")));
  }
  await (await import(`${process.cwd()}/src/lib/db/index.ts`)).closeDb();
})();
TS
    )
}
port_open() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
private_mode() { stat -c %a "$1" 2>/dev/null || stat -f %Lp "$1"; }

# api <key> <method> <path> [json]: the body, then the status on its own line.
# The key goes in on stdin, so it does not show in the process list.
api() {
    printf 'header = "apikey: %s"\nheader = "Authorization: Bearer %s"\n' "$1" "$1" |
        curl -sS --noproxy '*' -m 20 -K - -X "$2" -H 'Content-Type: application/json' \
            ${4:+--data "$4"} -w '\n%{http_code}' "$SUPABASE_URL$3"
}
status_of() { printf '%s\n' "$1" | tail -n 1; }
body_field() { sed '$d' <<<"$1" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(String(JSON.parse(s)[process.argv[1]]??"")))' "$2"; }

service_pids() {
    local file
    for file in "$PG_DIRECT_DATA_DIR"/run/*.pid "$PG_DIRECT_DATA_DIR/pgdata/postmaster.pid"; do
        [ ! -f "$file" ] || head -n 1 "$file"
    done
}
none_alive() { local pid; for pid in $1; do ! kill -0 "$pid" 2>/dev/null || return 1; done; }
ports_closed() { local n; for n in 0 1 2 3; do ! port_open $((PG_DIRECT_PORT_BASE + n)) || return 1; done; }

MIGRATIONS="$(find "$ROOT/backend/migrations" -name '*.sql' | wc -l | tr -d ' ')"

# ---------------------------------------------------------------------------
echo "Fresh start:"
OUT="$(bash "$STACK" up 2>&1)" || { echo "$OUT"; fail "up exited non-zero"; exit 1; }
has "up installs the schema" "$OUT" "Installing backend/schema.sql"
has "a fresh schema leaves migrate.sh nothing to do" "$OUT" "Up to date."
bash "$STACK" status >/dev/null && pass "status reports it running" || fail "status reports it running"
load_settings
is "stack.env and owner.env are private" "$(private_mode "$PG_DIRECT_DATA_DIR/stack.env") $(private_mode "$PG_DIRECT_DATA_DIR/owner.env")" "600 600"
is "stack.env says that accounts are GoTrue's" "$(sed -n 's/^AUTH_DRIVER=//p' "$PG_DIRECT_DATA_DIR/stack.env")" supabase
OWNER_PASSWORD="$(sed -n 's/^OWNER_PASSWORD=//p' "$PG_DIRECT_DATA_DIR/secrets.env")"
if [ -n "$OWNER_PASSWORD" ] && grep -qF "$OWNER_PASSWORD" "$PG_DIRECT_DATA_DIR/owner.env"; then pass "owner.env has the owner's password"; else fail "owner.env has the owner's password"; fi
if bash "$STACK" env --owner | grep -qF "$OWNER_PASSWORD"; then pass "env --owner prints it"; else fail "env --owner prints it"; fi
# Not lacks: that would print the password it found.
if bash "$STACK" env | grep -qF "$OWNER_PASSWORD"; then fail "and stack.env, which starts a backend, does not"; else pass "and stack.env, which starts a backend, does not"; fi
cut -d= -f2- "$PG_DIRECT_DATA_DIR/secrets.env" >"$WORK/secrets"
if grep -qF -f "$WORK/secrets" <<<"$OUT"; then fail "up prints no secret"; else pass "up prints no secret"; fi
if ps -axww -o command= | grep -qF -f "$WORK/secrets"; then fail "no secret in a command line"; else pass "no secret in a command line"; fi
fingerprint "$WORK/fresh.txt"
is "the ledger lists every migration" "$(sql "$DATABASE_URL" 'select count(*) from public.schema_migrations')" "$MIGRATIONS"

# ---------------------------------------------------------------------------
echo "The runtime login, mike_app:"
is "connects as itself" "$(sql "$MIKE_DATABASE_URL" 'select current_user')" mike_app
is "has BYPASSRLS and no administrator attribute" \
    "$(sql "$DATABASE_URL" "select rolbypassrls, rolsuper, rolcreaterole, rolcreatedb, rolreplication from pg_roles where rolname = 'mike_app'")" "t|f|f|f|f"
is "owns no table, function or schema" \
    "$(sql "$DATABASE_URL" "select (select count(*) from pg_class where relowner = r.oid) + (select count(*) from pg_proc where proowner = r.oid) + (select count(*) from pg_namespace where nspowner = r.oid) from pg_roles r where rolname = 'mike_app'")" 0
is "works in UTC, resolving names in public" "$(sql "$MIKE_DATABASE_URL" "select current_setting('timezone'), current_setting('search_path')")" "UTC|public"
is "row-level security is on for every table" \
    "$(sql "$DATABASE_URL" "select count(*) from pg_class where relnamespace = 'public'::regnamespace and relkind in ('r', 'p') and not relrowsecurity")" 0
is "can read and write every table but the migration ledger" \
    "$(sql "$DATABASE_URL" "select string_agg(relname, ',') from pg_class c where relnamespace = 'public'::regnamespace and relkind in ('r', 'p') and exists (select from unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE']) p where not has_table_privilege('mike_app', c.oid, p))")" schema_migrations

# Every function the backend calls: literal names, and the two passed by constant.
RPCS="$(find "$ROOT/backend/src" -name '*.ts' ! -name '*.test.ts' ! -path '*/__tests__/*' -exec \
    perl -0777 -ne 'while (/(?:\.rpc\(\s*|_FUNCTION\s*=\s*)["\x27`]([a-z0-9_]+)["\x27`]/g) { print "$1\n" }' {} + | sort -u)"
[ "$(wc -l <<<"$RPCS")" -gt 50 ] && pass "found the backend's rpc calls ($(wc -l <<<"$RPCS" | tr -d ' ') names)" || fail "found the backend's rpc calls"
# not_executable <names> [login]: those it (mike_app) cannot run, or that do not exist.
not_executable() {
    sql "$DATABASE_URL" "
        select string_agg(name, ',') from unnest(string_to_array('$(paste -sd, - <<<"$1")', ',')) name
        where not exists (select from pg_proc where pronamespace = 'public'::regnamespace and proname = name)
           or exists (select from pg_proc p where pronamespace = 'public'::regnamespace and proname = name
                      and not has_function_privilege('${2:-mike_app}', p.oid, 'EXECUTE'))"
}
# signin_functions <login>: the built-in sign-in's functions it can run.
signin_functions() {
    sql "$DATABASE_URL" "
        select string_agg(proname, ',' order by proname collate \"C\") from pg_proc p
        where (pronamespace = 'auth'::regnamespace or proname like 'builtin%') and has_function_privilege('$1', p.oid, 'EXECUTE')"
}
# The built-in sign-in's own exist only where it is installed, further down.
is "can execute every function the backend calls" "$(not_executable "$(grep -v '^builtin_auth_' <<<"$RPCS")")" ""
is "and none of the built-in sign-in's exist" "$(sql "$DATABASE_URL" "select count(*) from pg_proc where proname like 'builtin%'")" 0

# ---------------------------------------------------------------------------
echo "Sign-up through the gateway:"
PASSWORD="$(node -p 'require("node:crypto").randomBytes(12).toString("hex")')"
CREATED="$(api "$SUPABASE_SECRET_KEY" POST /auth/v1/admin/users "{\"email\":\"proof@example.test\",\"password\":\"$PASSWORD\",\"email_confirm\":true,\"user_metadata\":{\"display_name\":\"Proof\"}}")"
is "GoTrue creates a user" "$(status_of "$CREATED")" 200
USER_ID="$(body_field "$CREATED" id)"
is "the auth.users trigger created the profile" \
    "$(sql "$MIKE_DATABASE_URL" "select email, display_name from public.user_profiles where user_id = '$USER_ID'")" "proof@example.test|Proof"
# Built outside the nested $(...) calls: bash 3.2 mangles escaped quotes there.
LOGIN="{\"email\":\"proof@example.test\",\"password\":\"$PASSWORD\"}"
SIGNED_IN="$(api "$SUPABASE_PUBLISHABLE_KEY" POST '/auth/v1/token?grant_type=password' "$LOGIN")"
is "the user can sign in" "$(status_of "$SIGNED_IN")" 200
is "the gateway refuses a request without a key" \
    "$(curl -s --noproxy '*' -o /dev/null -w '%{http_code}' "$SUPABASE_URL/auth/v1/health")" 401

# ---------------------------------------------------------------------------
echo "Reads and writes as mike_app:"
PROJECT="$(sql "$MIKE_DATABASE_URL" "with p as (insert into public.projects (user_id, name) values ('$USER_ID', 'Proof matter') returning id) select id from p")"
is "insert and select on projects" "$(sql "$MIKE_DATABASE_URL" "select name from public.projects where id = '$PROJECT'")" "Proof matter"
is "update" "$(sql "$MIKE_DATABASE_URL" "with p as (update public.projects set name = 'Renamed' where id = '$PROJECT' returning name) select name from p")" Renamed
is "a security definer function runs" "$(sql "$MIKE_DATABASE_URL" "
    select prosecdef, public.ensure_personal_organization('$USER_ID') = (select id from public.organizations where personal_user_id = '$USER_ID')
    from pg_proc where oid = 'public.ensure_personal_organization(uuid)'::regprocedure")" "t|t"
sql "$MIKE_DATABASE_URL" "insert into public.db_jobs (kind, dedupe_key, run_at) values ('proof', 'proof', now() + interval '1 day')" >/dev/null
is "an ordinary function runs with the caller's rights" "$(sql "$MIKE_DATABASE_URL" "
    select prosecdef, public.cancel_db_jobs(array['proof']) from pg_proc where oid = 'public.cancel_db_jobs(text[])'::regprocedure")" "f|1"
is "holds nothing beyond rows: no TRIGGER, TRUNCATE or REFERENCES on any table" \
    "$(sql "$DATABASE_URL" "select count(*) from pg_class c where relnamespace = 'public'::regnamespace and relkind in ('r', 'p') and has_table_privilege('mike_app', c.oid, 'TRIGGER, TRUNCATE, REFERENCES')")" 0
is "and no trigger function that acts as the owner" \
    "$(sql "$DATABASE_URL" "select count(*) from pg_proc p where pronamespace = 'public'::regnamespace and prosecdef and prorettype = 'trigger'::regtype and has_function_privilege('mike_app', p.oid, 'EXECUTE')")" 0
export DB_DRIVER=postgres
is "which is what the backend asks of it before it starts" "$(refusals)" ""
has "cannot read the migration ledger" "$(sql "$MIKE_DATABASE_URL" 'select * from public.schema_migrations')" "permission denied for table schema_migrations"
has "cannot read auth.users" "$(sql "$MIKE_DATABASE_URL" 'select * from auth.users')" "permission denied for schema auth"
has "cannot create a table" "$(sql "$MIKE_DATABASE_URL" 'create table public.proof (id int)')" "permission denied for schema public"
has "cannot switch row-level security off" "$(sql "$MIKE_DATABASE_URL" 'alter table public.projects disable row level security')" "must be owner of table projects"

# The same statements as roles that lack one part of what mike_app has. If
# these succeeded, the checks above would prove nothing.
echo "Roles without those privileges are refused:"
sql "$DATABASE_URL" "create role proof_none login password 'proof'; create role proof_member login password 'proof' in role service_role" >/dev/null
NONE_URL="${MIKE_DATABASE_URL/\/\/mike_app:*@///proof_none:proof@}"
MEMBER_URL="${MIKE_DATABASE_URL/\/\/mike_app:*@///proof_member:proof@}"
has "no grants: select denied" "$(sql "$NONE_URL" 'select * from public.projects')" "permission denied for table projects"
has "no grants: security definer function denied" "$(sql "$NONE_URL" "select public.ensure_personal_organization('$USER_ID')")" "permission denied for function ensure_personal_organization"
has "no grants: ordinary function denied" "$(sql "$NONE_URL" "select public.cancel_db_jobs(array['proof'])")" "permission denied for function cancel_db_jobs"
is "service_role membership without BYPASSRLS sees no rows" "$(sql "$MEMBER_URL" 'select count(*) from public.projects')" 0
has "service_role membership without BYPASSRLS cannot insert" \
    "$(sql "$MEMBER_URL" "insert into public.projects (user_id, name) values ('$USER_ID', 'x')")" "violates row-level security policy"

echo "Objects a later migration creates:"
sql "$DATABASE_URL" "create table public.proof_later (id bigserial primary key, note text); alter table public.proof_later enable row level security" >/dev/null
is "are usable by mike_app without a grant of their own" \
    "$(sql "$MIKE_DATABASE_URL" "with p as (insert into public.proof_later (note) values ('x') returning id) select id from p")" 1
sql "$DATABASE_URL" "drop table public.proof_later; drop role proof_none; drop role proof_member" >/dev/null

# ---------------------------------------------------------------------------
echo "The same database through PostgREST:"
ROW="$(api "$SUPABASE_SECRET_KEY" GET "/rest/v1/projects?select=name&id=eq.$PROJECT")"
is "the service key reads the row mike_app wrote" "$ROW" $'[{"name":"Renamed"}]\n200'
lacks "the publishable key does not" "$(api "$SUPABASE_PUBLISHABLE_KEY" GET "/rest/v1/projects?select=name&id=eq.$PROJECT")" Renamed
REST_PID="$(cat "$PG_DIRECT_DATA_DIR/run/postgrest.pid" | head -n 1)"
bash "$STACK" up --no-rest >/dev/null 2>&1 || fail "up --no-rest exited non-zero"
none_alive "$REST_PID" && pass "up --no-rest stops PostgREST" || fail "up --no-rest stops PostgREST"
is "then /rest/v1 is unavailable" "$(status_of "$(api "$SUPABASE_SECRET_KEY" GET /rest/v1/projects)")" 502
is "and /auth/v1 still works" "$(status_of "$(api "$SUPABASE_SECRET_KEY" GET /auth/v1/health)")" 200
is "and mike_app still reads" "$(sql "$MIKE_DATABASE_URL" "select name from public.projects where id = '$PROJECT'")" Renamed

# ---------------------------------------------------------------------------
echo "Stop and start again:"
bash "$STACK" up >/dev/null 2>&1 || fail "up exited non-zero"
PIDS="$(service_pids)"
is "four services are running" "$(wc -w <<<"$PIDS" | tr -d ' ')" 4
cat "$PG_DIRECT_DATA_DIR/stack.env" "$PG_DIRECT_DATA_DIR/owner.env" >"$WORK/before.env"
bash "$STACK" down >/dev/null || fail "down exited non-zero"
none_alive "$PIDS" && pass "down stops every process" || fail "down stops every process"
ports_closed && pass "and closes every port" || fail "and closes every port"
is "nothing else runs from the data directory" "$(ps -axww -o command= | grep -F "$PG_DIRECT_DATA_DIR" | grep -vcF grep || true)" 0
bash "$STACK" status >/dev/null && fail "status exits non-zero when stopped" || pass "status exits non-zero when stopped"
OUT="$(bash "$STACK" up 2>&1)" || { echo "$OUT"; fail "the second up exited non-zero"; exit 1; }
lacks "the second up does not reinstall the schema" "$OUT" Installing
has "migrate.sh finds nothing pending" "$OUT" "Up to date."
cat "$PG_DIRECT_DATA_DIR/stack.env" "$PG_DIRECT_DATA_DIR/owner.env" | cmp -s "$WORK/before.env" - && pass "keys and passwords are unchanged" || fail "keys and passwords are unchanged"
is "the data is still there" "$(sql "$MIKE_DATABASE_URL" "select name from public.projects where id = '$PROJECT'")" Renamed
OUT="$(bash "$STACK" up --builtin-auth 2>&1)" && fail "up --builtin-auth refuses a stack with GoTrue's accounts" || has "up --builtin-auth refuses a stack with GoTrue's accounts" "$OUT" "the accounts of this stack are GoTrue's"
OUT="$("$PSQL" "$DATABASE_URL" -X -q -v ON_ERROR_STOP=1 -f "$ROOT/backend/scripts/builtin-auth.sql" 2>&1)" && fail "and so does builtin-auth.sql" || has "and so does builtin-auth.sql" "$OUT" "GoTrue"
is "which leaves the account alone" "$(sql "$DATABASE_URL" 'select email from auth.users')" proof@example.test

# ---------------------------------------------------------------------------
# What the drift workflow compares, on plain Postgres: `up` against schema.sql
# loaded by hand, and against the pinned old schema upgraded by migrations.
echo "Schema fingerprint:"
rebuild_public() {
    "$PSQL" "$DATABASE_URL" -X -q -v ON_ERROR_STOP=1 --single-transaction -c 'set client_min_messages = warning' \
        -c 'drop schema public cascade' -c 'create schema public authorization pg_database_owner' \
        -c 'grant usage on schema public to public'
    {
        sed -n -e "s/^GOTRUE_PASSWORD=\(.*\)/\\\\set gotrue_password '\1'/p" \
            -e "s/^MIKE_APP_PASSWORD=\(.*\)/\\\\set mike_app_password '\1'/p" \
            -e "s/^AUTHENTICATOR_PASSWORD=\(.*\)/\\\\set authenticator_password '\1'/p" "$PG_DIRECT_DATA_DIR/secrets.env"
        cat "$PRELUDE"
    } | "$PSQL" "$DATABASE_URL" -X -q -f -
}
same_schema() {
    fingerprint "$2"
    if [ -s "$2" ] && diff -u "$WORK/fresh.txt" "$2" >"$2.diff"; then pass "$1"; else fail "$1 (see $2.diff)"; fi
}
[ "$(wc -l <"$WORK/fresh.txt")" -gt 5000 ] && pass "is not empty ($(wc -l <"$WORK/fresh.txt" | tr -d ' ') lines)" || fail "is not empty"
rebuild_public
"$PSQL" "$DATABASE_URL" -X -q -v ON_ERROR_STOP=1 -f "$ROOT/backend/schema.sql" >"$WORK/schema.log" 2>&1
same_schema "up equals schema.sql loaded by hand" "$WORK/by-hand.txt"
rebuild_public
git -C "$ROOT" show "$BASELINE:backend/schema.sql" >"$WORK/baseline.sql"
"$PSQL" "$DATABASE_URL" -X -q -v ON_ERROR_STOP=1 -f "$WORK/baseline.sql" >"$WORK/baseline.log" 2>&1
migrate baseline "$(git -C "$ROOT" ls-tree --name-only "$BASELINE" backend/migrations/ | sed 's#.*/##' | LC_ALL=C sort | tail -n 1)" >/dev/null
OUT="$(bash "$STACK" up 2>&1)" || { fail "up exited non-zero on an old schema"; echo "$OUT" | tail -n 5; }
has "up upgrades an old schema by migration ($(grep -c '^Applying 2' <<<"$OUT" || true) files)" "$OUT" "Applying 20260625_01"
same_schema "and arrives at the same schema" "$WORK/upgraded.txt"
is "with a login the backend starts with" "$(refusals)" ""
# As db-init in docker-compose.yml does for an install that goes through PostgREST,
# and backend/scripts/vercel-start.sh, after every migration run; and the two ways
# back that docs/plain-postgres.md gives.
blanket_grants() {
    sql "$DATABASE_URL" "grant all privileges on all tables in schema public to service_role; grant all privileges on all sequences in schema public to service_role" >/dev/null
}
blanket_grants
has "which it does not after Compose's blanket grants" "$(refusals)" "it has TRIGGER, TRUNCATE or REFERENCES on"
"$PSQL" "$DATABASE_URL" -X -q -f "$ROOT/backend/scripts/direct-driver-grants.sql" >/dev/null 2>&1 || fail "direct-driver-grants.sql failed"
is "and does again after direct-driver-grants.sql" "$(refusals)" ""
blanket_grants
REVOKE="$(sed -n '/^revoke trigger, truncate, references on all tables/,/;$/p; /^revoke all on public.schema_migrations/p; /^revoke update on all sequences/p' "$ROOT/docs/plain-postgres.md")"
sql "$DATABASE_URL" "$REVOKE" >/dev/null
is "and does again after the revoke in docs/plain-postgres.md" "$(refusals)" ""
has "which closes the ledger as well" "$(sql "$MIKE_DATABASE_URL" 'select * from public.schema_migrations')" "permission denied for table schema_migrations"

# ---------------------------------------------------------------------------
# A stand-in for psql kills the whole stack, as a power cut would, at the
# moment `up` asks it to install schema.sql.
echo "Interrupted first start:"
cat >"$WORK/crashing-psql" <<'WRAPPER'
#!/usr/bin/env bash
case "$*" in *backend/schema.sql*) ;; *) exec "$REAL_PSQL" "$@" ;; esac
for schema in "$@"; do :; done
case "$CRASH" in
    before-schema) ;;
    uncommitted)
        # Everything loaded, in the transaction `up` opened, but not committed.
        "$REAL_PSQL" "$@" -c 'select pg_sleep(60)' &
        until [ "$("$REAL_PSQL" -X -At -c "select count(*) from pg_stat_activity where query = 'select pg_sleep(60)'")" = 1 ]; do sleep 0.1; done
        ;;
    before-ledger)
        # Loaded without a transaction, up to the statement that fills the ledger.
        sed '/^insert into public.schema_migrations (filename) values/,$d' "$schema" | "$REAL_PSQL" -X -q -v ON_ERROR_STOP=1 -f -
        ;;
esac
touch "$CRASHED"
kill -9 "$PPID" "$(head -n 1 "$PG_DIRECT_DATA_DIR/run/gotrue.pid")" "$(head -n 1 "$PG_DIRECT_DATA_DIR/pgdata/postmaster.pid")"
WRAPPER
chmod +x "$WORK/crashing-psql"
for CRASH in before-schema uncommitted before-ledger; do
    bash "$STACK" reset >/dev/null || fail "reset exited non-zero"
    rm -f "$WORK/crashed"
    CRASH="$CRASH" CRASHED="$WORK/crashed" REAL_PSQL="$PSQL" PG_DIRECT_PSQL="$WORK/crashing-psql" \
        bash "$STACK" up >"$WORK/crash-$CRASH.log" 2>&1 &
    { wait $! || true; } 2>/dev/null
    sleep 1
    if [ -f "$WORK/crashed" ] && [ ! -f "$PG_DIRECT_DATA_DIR/installed" ] && none_alive "$(service_pids)"; then
        pass "$CRASH: first start killed"
    else
        fail "$CRASH: first start killed"
    fi
    if OUT="$(bash "$STACK" up 2>&1)"; then
        load_settings
        if [ "$CRASH" = before-ledger ]; then has "$CRASH: the half-loaded schema is discarded" "$OUT" "Discarding a half-loaded schema"; fi
        is "$CRASH: the next up fills the ledger" "$(sql "$DATABASE_URL" 'select count(*) from public.schema_migrations')" "$MIGRATIONS"
        same_schema "$CRASH: and completes the schema" "$WORK/after-$CRASH.txt"
        is "$CRASH: and mike_app can use it" "$(sql "$MIKE_DATABASE_URL" 'select count(*) from public.projects')" 0
    else
        echo "$OUT"
        fail "$CRASH: the next up recovers"
    fi
done
sql "$DATABASE_URL" 'drop table public.schema_migrations' >/dev/null
OUT="$(bash "$STACK" up 2>&1)" && fail "an installed database that lost its ledger is refused" || has "an installed database that lost its ledger is refused" "$OUT" "migrate.sh baseline"

# ---------------------------------------------------------------------------
echo "Refusals and reset:"
bash "$STACK" reset >/dev/null || fail "reset exited non-zero"
[ ! -e "$PG_DIRECT_DATA_DIR" ] && ports_closed && pass "reset deletes the data and stops everything" || fail "reset deletes the data and stops everything"
node -e 'require("node:net").createServer().listen(Number(process.argv[1]), "127.0.0.1")' $((PG_DIRECT_PORT_BASE + 2)) &
LISTENER=$!
until port_open $((PG_DIRECT_PORT_BASE + 2)); do sleep 0.1; done
OUT="$(bash "$STACK" up 2>&1)" && fail "a port in use stops up" || has "a port in use stops up" "$OUT" "port $((PG_DIRECT_PORT_BASE + 2)), needed for postgrest, is already in use"
[ ! -e "$PG_DIRECT_DATA_DIR/pgdata" ] && pass "before it starts anything" || fail "before it starts anything"
kill -0 "$LISTENER" 2>/dev/null && pass "and leaves the other program running" || fail "and leaves the other program running"
kill "$LISTENER"
{ wait "$LISTENER" || true; } 2>/dev/null
LISTENER=""
bash "$STACK" reset >/dev/null || fail "reset exited non-zero"
mkdir "$WORK/theirs" && touch "$WORK/theirs/file"
OUT="$(PG_DIRECT_DATA_DIR="$WORK/theirs" bash "$STACK" up 2>&1)" && fail "up refuses a directory it did not create" || has "up refuses a directory it did not create" "$OUT" "was not created by this script"
PG_DIRECT_DATA_DIR="$WORK/theirs" bash "$STACK" reset >/dev/null 2>&1 || true
[ -f "$WORK/theirs/file" ] && pass "reset does not delete one" || fail "reset does not delete one"

# ---------------------------------------------------------------------------
echo "Postgres alone, for the built-in sign-in:"
only_postgres() {
    port_open "$PG_DIRECT_PORT_BASE" || return 1
    local n; for n in 1 2 3; do ! port_open $((PG_DIRECT_PORT_BASE + n)) || return 1; done
    [ "$(wc -w <<<"$(service_pids)" | tr -d ' ')" = 1 ]
}
OUT="$(bash "$STACK" up --builtin-auth 2>&1)" || { echo "$OUT"; fail "up --builtin-auth exited non-zero"; exit 1; }
only_postgres && pass "nothing but Postgres is running, or listening" || fail "nothing but Postgres is running, or listening"
is "status lists nothing else" "$(bash "$STACK" status | awk '{print $1, $2}')" "postgres running"
cut -d= -f2- "$PG_DIRECT_DATA_DIR/secrets.env" >"$WORK/secrets"
if grep -qF -f "$WORK/secrets" <<<"$OUT"; then fail "up prints no secret"; else pass "up prints no secret"; fi
is "stack.env has what a backend needs, and no Supabase setting" \
    "$(sed -n 's/^\([A-Z_]*\)=.*/\1/p' "$PG_DIRECT_DATA_DIR/stack.env" | LC_ALL=C sort | paste -sd' ' -)" \
    "AUTH_DRIVER AUTH_SESSION_SECRET DB_DRIVER MIKE_ACCOUNTS_DATABASE_URL MIKE_AUTH_DATABASE_URL MIKE_DATABASE_URL MIKE_USER_DATABASE_URL TRUST_PROXY_HOPS USER_API_KEYS_ENCRYPTION_SECRET"
is "owner.env has all that the database suites ask for before they run" \
    "$(sed -n 's/^\(SUPABASE_TEST_[A-Z_]*\)=..*/\1/p' "$PG_DIRECT_DATA_DIR/owner.env" | LC_ALL=C sort | paste -sd' ' -)" \
    "SUPABASE_TEST_ANON_KEY SUPABASE_TEST_DB_URL SUPABASE_TEST_SERVICE_ROLE_KEY SUPABASE_TEST_URL"
unset SUPABASE_URL SUPABASE_SECRET_KEY SUPABASE_PUBLISHABLE_KEY
load_settings
is "the ledger lists every migration" "$(sql "$DATABASE_URL" 'select count(*) from public.schema_migrations')" "$MIGRATIONS"
is "the installed version is the one the backend expects" \
    "$(sql "$MIKE_DATABASE_URL" 'select public.builtin_auth_version()')" \
    "$(sed -n 's/^const BUILTIN_AUTH_VERSION = \([0-9]*\);$/\1/p' "$ROOT/backend/src/lib/auth/verify.ts")"
# What each login may run of the sign-in's, by name: a new function has to be added here.
only_these() { printf '%s\n' builtin_auth_version "$@" | LC_ALL=C sort -u | paste -sd, -; }
is "mike_app can execute every other function the backend calls" "$(not_executable "$(grep -v '^builtin_auth_' <<<"$RPCS")")" ""
is "and of the sign-in's, only its version" "$(signin_functions mike_app)" "$(only_these)"
is "mike_auth can take an address back from a sign-up nobody confirmed" "$(signin_functions mike_auth)" "$(only_these builtin_auth_release_address)"
is "mike_accounts can find and delete an account and make the first, and nothing else" "$(signin_functions mike_accounts)" \
    "$(only_these builtin_auth_get_user builtin_auth_request_deletion builtin_auth_deletion_requested builtin_auth_delete_user builtin_auth_first_account builtin_auth_create_first_account)"
# rows_of <login>: what it can do to the accounts' tables.
rows_of() {
    sql "$DATABASE_URL" "
        select string_agg(c.relname || ':' || held, ' ' order by c.relname collate \"C\") from pg_class c, lateral (
            select string_agg(left(p, 1), '' order by p) as held
            from unnest(array['DELETE', 'INSERT', 'REFERENCES', 'SELECT', 'TRIGGER', 'UPDATE']) p where has_table_privilege('$1', c.oid, p)) x
        where c.relnamespace = 'auth'::regnamespace and c.relkind = 'r' and held is not null"
}
is "mike_auth keeps the rows of the accounts, and cannot delete one" "$(rows_of mike_auth)" \
    "account_deletions:S accounts:ISU sessions:DISU sso_providers:S two_factors:DISU used_totp_codes:DISU users:ISU verifications:DISU"
is "and the other two reach none of them" "$(rows_of mike_app)$(rows_of mike_accounts)" ""
is "none of the three has an administrator attribute or an object of its own, or is a member of a role but mike_app of service_role" "$(sql "$DATABASE_URL" "
    select count(*) from pg_roles r where rolname in ('mike_app', 'mike_auth', 'mike_accounts') and (
        rolsuper or rolcreaterole or rolcreatedb or rolreplication or (rolbypassrls and rolname <> 'mike_app')
        or exists (select from pg_auth_members m where m.member = r.oid and not (r.rolname = 'mike_app' and m.roleid = 'service_role'::regrole))
        or exists (select from pg_shdepend d where d.refclassid = 'pg_authid'::regclass and d.refobjid = r.oid and d.deptype = 'o'))")" 0
for login in MIKE_DATABASE_URL MIKE_ACCOUNTS_DATABASE_URL; do
    has "$login cannot read auth.users" "$(sql "${!login}" 'select * from auth.users')" "permission denied for schema auth"
done
for login in MIKE_AUTH_DATABASE_URL MIKE_ACCOUNTS_DATABASE_URL; do
    has "$login cannot read the application's tables" "$(sql "${!login}" 'select * from public.projects')" "permission denied for table projects"
done
# The login requests act on where DB_ACCESS_MODE=user: it can become
# `authenticated` and is nothing else, so alone it reads no row of anybody's.
is "mike_user bypasses nothing, owns nothing, and is a member of authenticated alone" "$(sql "$DATABASE_URL" "
    select count(*) from pg_roles r where rolname = 'mike_user' and rolcanlogin and not rolinherit and not (
        rolsuper or rolcreaterole or rolcreatedb or rolreplication or rolbypassrls
        or exists (select from pg_auth_members m where m.member = r.oid and m.roleid <> 'authenticated'::regrole)
        or exists (select from pg_shdepend d where d.refclassid = 'pg_authid'::regclass and d.refobjid = r.oid and d.deptype = 'o'))")" 1
is "and may hold sixty connections at once, not every one the server has" "$(sql "$DATABASE_URL" "select rolconnlimit from pg_roles where rolname = 'mike_user'")" 60
has "MIKE_USER_DATABASE_URL cannot read the application's tables" "$(sql "$MIKE_USER_DATABASE_URL" 'select * from public.projects')" "permission denied for table projects"
has "and as authenticated it is nobody before the database has looked a session up, whatever it claims" \
    "$(sql "$MIKE_USER_DATABASE_URL" "begin; set local role authenticated; select set_config('request.jwt.claims', '{\"sub\":\"00000000-0000-4000-8000-000000000001\"}', true) is not null; select authz.uid()")" \
    "direct access to the database is not allowed"
has "nor with a session it made up" \
    "$(sql "$MIKE_USER_DATABASE_URL" "begin; set local role authenticated; select authz.begin_request('session', 'made-up', 'GET', '/projects')")" "session_not_found"
has "and it cannot read auth.sessions" "$(sql "$MIKE_USER_DATABASE_URL" 'select * from auth.sessions')" "permission denied"
is "the backend would start with the three" "$(refusals)" ""
CREATED="$(sql "$DATABASE_URL" "insert into auth.users (email, name) values ('proof@example.test', 'Proof') returning id")"
is "the owner can, and the auth.users trigger creates the profile" \
    "$(sql "$MIKE_DATABASE_URL" "select email, display_name from public.user_profiles")" "proof@example.test|Proof"
# Without the sign-in's own functions, dropped in a transaction that rolls back.
{
    echo "begin;"
    sql "$DATABASE_URL" "select 'drop function ' || oid::regprocedure || ';' from pg_proc where pronamespace = 'public'::regnamespace and proname like 'builtin%'"
    echo "drop trigger builtin_user_row on auth.users; drop trigger builtin_address_changed on auth.users;"
    cat "$ROOT/backend/scripts/schema-fingerprint.sql"
    echo "rollback;"
} | "$PSQL" "$DATABASE_URL" -XAtq -v ON_ERROR_STOP=1 -f - >"$WORK/builtin.txt"
if [ -s "$WORK/builtin.txt" ] && diff -u "$WORK/fresh.txt" "$WORK/builtin.txt" >"$WORK/builtin.txt.diff"; then
    pass "the application's schema is the same as with GoTrue"
else
    fail "the application's schema is the same as with GoTrue (see $WORK/builtin.txt.diff)"
fi
PG_CTL="$(dirname "$(sed 's/ "-D".*//' "$PG_DIRECT_DATA_DIR/pgdata/postmaster.opts")")/pg_ctl"
bash "$STACK" down >/dev/null || fail "down exited non-zero"
ports_closed && pass "down stops it" || fail "down stops it"

# A copy of the server that follows it, as a failover setup has: it answers
# every question the same, advisory locks included, and takes no writes.
STANDBY_PORT=$((PG_DIRECT_PORT_BASE + 4))
cp -R "$PG_DIRECT_DATA_DIR/pgdata" "$WORK/standby"
touch "$WORK/standby/standby.signal"
UP="$(bash "$STACK" up 2>&1)" || { echo "$UP"; fail "the second up exited non-zero"; exit 1; }
only_postgres && pass "a later up needs no option to start Postgres alone" || fail "a later up needs no option to start Postgres alone"
has "and changes nothing" "$UP" "Up to date."
if "$PG_CTL" start -D "$WORK/standby" -l "$WORK/standby.log" -w -t 60 \
    -o "-p $STANDBY_PORT -c listen_addresses=127.0.0.1 -c unix_socket_directories=''" >/dev/null 2>&1; then
    has "a standby answers" "$(sql "${MIKE_DATABASE_URL/:$PG_DIRECT_PORT_BASE\//:$STANDBY_PORT/}" "select 'recovering: ' || pg_is_in_recovery()")" "recovering: true"
    # One at a time: a backend whose data login is refused asks nothing further.
    for login in MIKE_DATABASE_URL MIKE_AUTH_DATABASE_URL MIKE_ACCOUNTS_DATABASE_URL; do
        OUT="$(export "$login=${!login/:$PG_DIRECT_PORT_BASE\//:$STANDBY_PORT/}"; refusals)"
        has "and the backend does not start on it with $login" "$OUT" "it reaches a standby server, which takes no writes; point $login at the primary"
    done
    "$PG_CTL" stop -D "$WORK/standby" -m immediate -w >/dev/null || fail "the standby did not stop"
else
    fail "the standby did not start (see $WORK/standby.log)"
fi
is "the account is still there, unconfirmed" "$(sql "$DATABASE_URL" 'select email, email_confirmed_at is null from auth.users')" "proof@example.test|t"
OUT="$("$PSQL" "$DATABASE_URL" -X -q -v ON_ERROR_STOP=1 -v gotrue_password=x -v mike_app_password=x -v authenticator_password=x -f "$PRELUDE" 2>&1)" &&
    fail "the prelude refuses to prepare it for GoTrue" || has "the prelude refuses to prepare it for GoTrue" "$OUT" "built-in"
bash "$STACK" reset >/dev/null || fail "reset exited non-zero"
[ ! -e "$PG_DIRECT_DATA_DIR" ] && ports_closed && pass "reset deletes it" || fail "reset deletes it"

if [ "$FAILED" = 0 ]; then echo "All checks passed."; else echo "Some checks FAILED." >&2; exit 1; fi
