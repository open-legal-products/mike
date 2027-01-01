#!/usr/bin/env bash
# Run Mike's database stack on plain Postgres: no Docker, no Supabase image. For
# developing and testing the database drivers; see docs/plain-postgres.md.
#
#   scripts/pg-direct-stack.sh up [option]      # create it if needed, start it
#   scripts/pg-direct-stack.sh down             # stop it, keep the data
#   scripts/pg-direct-stack.sh status           # exits 1 unless it is running
#   scripts/pg-direct-stack.sh reset            # stop it and delete its data
#   scripts/pg-direct-stack.sh env [--owner]    # print the connection settings
#
# `up` starts Postgres, runs backend/scripts/plain-postgres-prelude.sql, starts
# GoTrue (whose migrations create auth.users), installs backend/schema.sql on
# a new database, applies pending migrations, and starts PostgREST and a small
# gateway that serves /auth/v1 and /rest/v1 on one port as Supabase does. The
# same database can then be reached through supabase-js and directly.
#   --no-rest leaves PostgREST out (and stops one already running), to prove
#   nothing depends on it. The gateway stays: sign-in goes through it.
#   --builtin-auth starts Postgres and nothing else, for a backend that signs
#   people in itself (AUTH_DRIVER=builtin): backend/scripts/builtin-auth.sql
#   creates auth.users in GoTrue's place. The choice is made when the stack is
#   created and remembered; `reset` it to change it.
#
# `up` is safe to repeat. On a running stack it applies new migrations; after
# an interrupted first start it picks up where that one stopped.
#
# What the backend needs is in <data dir>/stack.env, which `env` prints:
#   set -a; . .pg-direct/stack.env; set +a
# The schema owner's connection, for migrations, setup and tests, is in
# owner.env beside it (`env --owner`), so that starting the backend with the
# first file does not hand it the second. Both are mode 600; the keys and
# passwords in them are random and belong to that one data directory.
#
# Environment:
#   PG_DIRECT_DATA_DIR   all state (default: .pg-direct in this checkout)
#   PG_DIRECT_PORT_BASE  Postgres's port; GoTrue, PostgREST and the gateway
#                        take the next three (default 24810). Remembered in the
#                        data directory. All of them listen on 127.0.0.1 only.
#   PG_DIRECT_BIN_DIR    directory holding pg/bin/postgres and, unless
#                        --builtin-auth, gotrue, gotrue-migrations and
#                        postgrest (default: the desktop app's
#                        desktop/local-stack/bin, in this checkout or the main
#                        one; `npm run local:fetch` in desktop/ puts Postgres
#                        there and nothing else, as the desktop app runs
#                        neither GoTrue nor PostgREST)
#   PG_DIRECT_PSQL       psql to use (default: from PATH, then Homebrew libpq)
#   PG_DIRECT_SMTP_PORT  a mail catcher on 127.0.0.1. GoTrue then mails links and
#                        confirms accounts by them, as in docker-compose.yml.
#                        Read when GoTrue is started
#
# Needs Node, curl and psql. The bundled Postgres has no psql of its own.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
AUTH=supabase  # or builtin, from the data directory
HELPER="$ROOT/scripts/lib/pg-direct-stack.mjs"
DATA="${PG_DIRECT_DATA_DIR:-$ROOT/.pg-direct}"
MARKER=.pg-direct-stack
DB_NAME=mike
DEFAULT_PORT_BASE=24810

# Everything written here is private to the user who runs it.
umask 077

# Settings meant for another database (PGSERVICE, PGSSLMODE, PGOPTIONS, …)
# must not reach the psql and migrate.sh calls below.
for name in ${!PG@}; do
    case "$name" in PG_DIRECT_*) ;; *) unset "$name" ;; esac
done

LOCKED=0
STARTED=""     # what this run started, so a failed `up` can stop exactly that

log() { printf '%s\n' "$*"; }
die() { printf 'pg-direct-stack: %s\n' "$*" >&2; exit 1; }

usage() {
    awk 'NR > 1 && /^set -euo/ { exit } NR > 1 { sub(/^# ?/, ""); print }' "${BASH_SOURCE[0]}"
    exit "${1:-0}"
}

# --- Processes --------------------------------------------------------------
# A pid file holds the pid and that process's start time, so a number the
# system has since given to another program is never mistaken for ours.

process_start() { LC_ALL=C TZ=UTC ps -o lstart= -p "$1" 2>/dev/null; }

record_process() { { echo "$1"; process_start "$1"; } >"$2"; }

recorded_pid() {
    local pid="" start=""
    [ -f "$1" ] || return 1
    { read -r pid; IFS= read -r start; } <"$1" || true
    [ -n "$pid" ] && [ -n "$start" ] && [ "$(process_start "$pid")" = "$start" ] || return 1
    echo "$pid"
}

# Postgres keeps its own pid file; its command line names the data directory.
postgres_pid() {
    local pid=""
    [ -f "$DATA/pgdata/postmaster.pid" ] || return 1
    read -r pid <"$DATA/pgdata/postmaster.pid" || true
    [ -n "$pid" ] || return 1
    case "$(ps -ww -o command= -p "$pid" 2>/dev/null)" in
        */postgres\ *"$DATA/pgdata"*) echo "$pid" ;;
        *) return 1 ;;
    esac
}

service_pid() {
    if [ "$1" = postgres ]; then postgres_pid; else recorded_pid "$DATA/run/$1.pid"; fi
}

running() { service_pid "$1" >/dev/null; }

stop_service() {
    local name=$1 pid tries=0
    pid="$(service_pid "$name")" || return 0
    if [ "$name" = postgres ]; then
        find_binaries
        "$PG_BIN/pg_ctl" stop -D "$DATA/pgdata" -m fast -w -t 60 >/dev/null ||
            die "postgres (pid $pid) did not stop; see $DATA/log/postgres.log"
        return 0
    fi
    kill "$pid" 2>/dev/null || true
    while running "$name"; do
        tries=$((tries + 1))
        [ "$tries" -ne 50 ] || kill -9 "$pid" 2>/dev/null || true
        [ "$tries" -lt 100 ] || die "$name (pid $pid) did not stop"
        sleep 0.1
    done
    rm -f "$DATA/run/$name.pid"
}

stop_all() {
    local name
    for name in gateway postgrest gotrue postgres; do stop_service "$name"; done
}

# Runs function $2 in the background as service $1. The function sets the
# environment and execs, so the recorded pid is the service itself and no
# secret appears in a command line.
launch() {
    (
        trap '' HUP
        cd "$DATA"
        "$2"
    ) </dev/null >>"$DATA/log/$1.log" 2>&1 &
    record_process $! "$DATA/run/$1.pid"
    disown $!
    STARTED="$1 $STARTED"
}

# A service must not pick up settings from the shell that started the stack.
# Not `unset`: this script's own variables may share a name with one of them.
only_system_env() {
    local name
    for name in $(compgen -e); do
        case "$name" in
            PATH | HOME | TMPDIR | LANG | LC_* | TZ | USER | LOGNAME) ;;
            *) export -n "$name" ;;
        esac
    done
}

# wait_for <what> <seconds> <service> <command...>: retry the command until it
# succeeds, giving up early if the service it depends on has exited.
wait_for() {
    local what=$1 limit=$2 service=$3 since=$SECONDS
    shift 3
    until "$@" >/dev/null 2>&1; do
        running "$service" || die "$service exited while waiting for $what; see $DATA/log/$service.log"
        [ $((SECONDS - since)) -lt "$limit" ] ||
            die "gave up waiting for $what after ${limit}s; see $DATA/log/$service.log"
        sleep 0.2
    done
}

answers() {
    [ "$(curl -s --noproxy '*' -m 2 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$1$2")" = "$3" ]
}

# PostgREST answers the secret key and nobody without one: the request gate
# (authz.check_request) refuses everything else. The key goes on stdin, so it
# is not in a process list.
rest_answers() {
    [ "$(printf 'header = "Authorization: Bearer %s"\n' "$SERVICE_ROLE_KEY" |
        curl -s --noproxy '*' -m 2 -K - -o /dev/null -w '%{http_code}' "http://127.0.0.1:$REST_PORT/")" = 200 ]
}

# --- State ------------------------------------------------------------------

absolute_data_dir() {
    DATA="$(cd "$DATA" && pwd -P)"
    [ ! -f "$DATA/auth-driver" ] || AUTH="$(cat "$DATA/auth-driver")"
}

# For commands that act on a stack that already exists.
open_data_dir() {
    [ -f "$DATA/$MARKER" ] || return 1
    absolute_data_dir
}

create_data_dir() {
    mkdir -p "$DATA"
    absolute_data_dir
    if [ ! -f "$DATA/$MARKER" ]; then
        [ -z "$(ls -A "$DATA")" ] ||
            die "$DATA is not empty and was not created by this script; set PG_DIRECT_DATA_DIR to another directory"
        chmod 700 "$DATA"
        echo "Created by scripts/pg-direct-stack.sh; its reset command deletes this directory." >"$DATA/$MARKER"
    fi
    mkdir -p "$DATA/log" "$DATA/run"
}

# choose_auth <1 when asked for the built-in sign-in>. An older stack has no
# record, and its accounts are GoTrue's.
choose_auth() {
    [ "$1" = 1 ] && [ "$AUTH" != builtin ] || return 0
    [ ! -f "$DATA/port-base" ] ||
        die "the accounts of this stack are GoTrue's; reset it, or set PG_DIRECT_DATA_DIR to another directory"
    AUTH=builtin
    echo "$AUTH" >"$DATA/auth-driver"
}

take_lock() {
    local mine="$DATA/lock.$$" pid
    record_process $$ "$mine"
    # ln fails when the name exists, and the file never exists half written.
    until ln "$mine" "$DATA/lock" 2>/dev/null; do
        if pid="$(recorded_pid "$DATA/lock")"; then
            rm -f "$mine"
            die "another command (pid $pid) is working on $DATA"
        fi
        rm -f "$DATA/lock"
    done
    rm -f "$mine"
    LOCKED=1
}

finish() {
    local status=$? name
    trap - EXIT
    if [ "$status" -ne 0 ] && [ -n "$STARTED" ]; then
        echo "pg-direct-stack: stopping what this run started" >&2
        for name in $STARTED; do (stop_service "$name") || true; done
    fi
    [ "$LOCKED" = 0 ] || rm -f "$DATA/lock"
    exit "$status"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Reads KEY=value lines into shell variables without evaluating them.
load_values() {
    local key value
    while IFS='=' read -r key value; do
        case "$key" in '' | *[!A-Z_]*) continue ;; esac
        printf -v "$key" '%s' "$value"
    done <"$1"
}

use_ports() {
    DB_PORT=$1
    AUTH_PORT=$(($1 + 1))
    REST_PORT=$(($1 + 2))
    GATEWAY_PORT=$(($1 + 3))
}

choose_ports() {
    local saved="" base
    [ ! -f "$DATA/port-base" ] || saved="$(cat "$DATA/port-base")"
    base="${PG_DIRECT_PORT_BASE:-${saved:-$DEFAULT_PORT_BASE}}"
    case "$base" in '' | *[!0-9]*) die "PG_DIRECT_PORT_BASE must be a port number" ;; esac
    [ "$base" -ge 1024 ] && [ "$base" -le 65532 ] || die "PG_DIRECT_PORT_BASE must be between 1024 and 65532"
    if [ -n "$saved" ] && [ "$base" != "$saved" ]; then
        for name in postgres gotrue postgrest gateway; do
            ! running "$name" || die "this stack is running on ports from $saved; run down before moving it to $base"
        done
    fi
    echo "$base" >"$DATA/port-base"
    use_ports "$base"
}

# Connecting is the test: another user's listener does not show in lsof.
require_free_port() {
    local name=$1 port=$2 holder
    ! running "$name" || return 0
    (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null || return 0
    holder="$(lsof -nP -iTCP:"$port" -sTCP:LISTEN -Fpc 2>/dev/null | tr -d '\n' | sed 's/^p\([0-9]*\)c\([^f]*\).*/ by \2 (pid \1)/' || true)"
    die "port $port, needed for $name, is already in use$holder; stop that or set PG_DIRECT_PORT_BASE"
}

load_secrets() {
    local name
    if [ ! -f "$DATA/secrets.env" ]; then
        # The database was created with these passwords: never replace them.
        [ ! -d "$DATA/pgdata" ] || die "$DATA/secrets.env is missing, and its database cannot be opened without it; run reset"
        NODE_OPTIONS='' node "$HELPER" secrets >"$DATA/secrets.env.new"
        mv "$DATA/secrets.env.new" "$DATA/secrets.env"
    fi
    # A stack from before the built-in sign-in had logins of its own.
    # ... and one from before requests could act as their user had no login for that.
    for name in MIKE_AUTH_PASSWORD MIKE_ACCOUNTS_PASSWORD MIKE_USER_PASSWORD; do
        grep -q "^$name=" "$DATA/secrets.env" ||
            echo "$name=$(NODE_OPTIONS='' node -p 'crypto.randomBytes(24).toString("hex")')" >>"$DATA/secrets.env"
    done
    load_values "$DATA/secrets.env"
}

find_binaries() {
    local common
    BIN="${PG_DIRECT_BIN_DIR:-$ROOT/desktop/local-stack/bin}"
    if [ -z "${PG_DIRECT_BIN_DIR:-}" ] && [ ! -x "$BIN/pg/bin/postgres" ] &&
        common="$(git -C "$ROOT" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)"; then
        BIN="$(dirname "$common")/desktop/local-stack/bin"
    fi
    PG_BIN="$BIN/pg/bin"
    local file files=("$PG_BIN/initdb" "$PG_BIN/pg_ctl" "$PG_BIN/postgres")
    [ "$AUTH" = builtin ] || files+=("$BIN/gotrue" "$BIN/postgrest")
    for file in "${files[@]}"; do
        [ -x "$file" ] || die "$file not found; set PG_DIRECT_BIN_DIR, or for Postgres run 'npm run local:fetch' in desktop/ (it fetches nothing else)"
    done
}

find_tools() {
    local dir
    find_binaries
    command -v node >/dev/null 2>&1 || die "node is required"
    command -v curl >/dev/null 2>&1 || die "curl is required"
    PSQL="${PG_DIRECT_PSQL:-$(command -v psql || true)}"
    for dir in /opt/homebrew/opt/libpq/bin /usr/local/opt/libpq/bin; do
        [ -n "$PSQL" ] || [ ! -x "$dir/psql" ] || PSQL="$dir/psql"
    done
    [ -n "$PSQL" ] && [ -x "$PSQL" ] ||
        die "psql is required (brew install libpq, or your distribution's client package) or set PG_DIRECT_PSQL"
}

# --- Database ---------------------------------------------------------------

# owner_psql <database> <psql args...>, as the bootstrap superuser.
owner_psql() {
    local database=$1
    shift
    PGHOST=127.0.0.1 PGPORT="$DB_PORT" PGUSER=postgres PGPASSWORD="$OWNER_PASSWORD" \
        PGDATABASE="$database" PGCONNECT_TIMEOUT=5 PGOPTIONS='-c client_min_messages=warning' \
        "$PSQL" -X -q -v ON_ERROR_STOP=1 "$@"
}

query() { owner_psql "$DB_NAME" -At -c "$1"; }

start_postgres() {
    local pid="" attempt
    if [ ! -d "$DATA/pgdata" ]; then
        log "Creating the Postgres cluster"
        # Built under another name and renamed: initdb writes PG_VERSION early,
        # so a directory left by an interrupted run looks finished and is not.
        # ICU gives the same ordering and case rules on every machine.
        rm -rf "$DATA/pgdata.new"
        echo "$OWNER_PASSWORD" >"$DATA/owner-password.tmp"
        "$PG_BIN/initdb" -D "$DATA/pgdata.new" -U postgres -E UTF8 \
            --locale=en_US.UTF-8 --locale-provider=icu --icu-locale=en-US \
            --auth=scram-sha-256 --pwfile="$DATA/owner-password.tmp" \
            >"$DATA/log/initdb.log" 2>&1 || die "initdb failed; see $DATA/log/initdb.log"
        rm -f "$DATA/owner-password.tmp"
        mv "$DATA/pgdata.new" "$DATA/pgdata"
    fi
    ! running postgres || return 0
    log "Starting Postgres on 127.0.0.1:$DB_PORT"
    # Postgres ignores the pid file of a dead process, but refuses to start if
    # another program has since been given that number.
    if [ -f "$DATA/pgdata/postmaster.pid" ]; then
        read -r pid <"$DATA/pgdata/postmaster.pid" || true
        if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then rm -f "$DATA/pgdata/postmaster.pid"; fi
    fi
    # The retry is for a killed server, whose last backends take a moment to
    # notice and let go of its shared memory.
    for attempt in 1 2 3; do
        if "$PG_BIN/pg_ctl" start -D "$DATA/pgdata" -l "$DATA/log/postgres.log" -w -t 120 \
            -o "-p $DB_PORT -c listen_addresses=127.0.0.1 -c unix_socket_directories=''" >/dev/null 2>&1; then
            STARTED="$STARTED postgres"
            return 0
        fi
        sleep 1
    done
    die "postgres did not start; see $DATA/log/postgres.log"
}

ensure_database() {
    [ "$(owner_psql postgres -At -c "select count(*) from pg_database where datname = '$DB_NAME'")" = 1 ] ||
        owner_psql postgres -c "create database $DB_NAME"
}

run_prelude() {
    # On stdin, not as -v arguments, which every user can read in `ps`.
    {
        printf "\\set auth_driver '%s'\n" "$AUTH"
        printf "\\set gotrue_password '%s'\n" "$GOTRUE_PASSWORD"
        printf "\\set mike_app_password '%s'\n" "$MIKE_APP_PASSWORD"
        printf "\\set mike_auth_password '%s'\n" "$MIKE_AUTH_PASSWORD"
        printf "\\set mike_accounts_password '%s'\n" "$MIKE_ACCOUNTS_PASSWORD"
        printf "\\set authenticator_password '%s'\n" "$AUTHENTICATOR_PASSWORD"
        printf "\\set mike_user_password '%s'\n" "$MIKE_USER_PASSWORD"
        cat "$ROOT/backend/scripts/plain-postgres-prelude.sql"
    } | owner_psql "$DB_NAME" -f - || die "plain-postgres-prelude.sql failed"
}

# What GoTrue's migrations do otherwise.
install_builtin_auth() {
    owner_psql "$DB_NAME" -f "$ROOT/backend/scripts/builtin-auth.sql" || die "builtin-auth.sql failed"
}

# none:     no tables yet
# partial:  tables, but no filled ledger, which schema.sql writes last
# complete: schema.sql finished; migrate.sh can take it from here
schema_state() {
    local found rows
    found="$(query "select (select count(*) from pg_class where relnamespace = to_regnamespace('public') and relkind = 'r') || ' ' || (to_regclass('public.schema_migrations') is not null)")" || return 1
    case "$found" in
        '0 '*) echo none ;;
        *' false') echo partial ;;
        *)
            rows="$(query "select count(*) from public.schema_migrations")" || return 1
            if [ "$rows" = 0 ]; then echo partial; else echo complete; fi
            ;;
    esac
}

# schema.sql is not repeatable, so a half-loaded one cannot be finished, only
# started again. This script loads it in one transaction and never leaves one,
# but a stack test or a person running plain `psql -f` can.
discard_partial_schema() {
    local state
    state="$(schema_state)" || die "could not inspect the database"
    [ "$state" = partial ] || return 0
    [ ! -f "$DATA/installed" ] ||
        die "the database has tables but no migration ledger, although its installation had finished. Record what it has applied with 'backend/scripts/migrate.sh baseline', or run reset"
    log "Discarding a half-loaded schema from an interrupted first start"
    owner_psql "$DB_NAME" --single-transaction \
        -c 'drop schema public cascade' \
        -c 'create schema public authorization pg_database_owner' \
        -c 'grant usage on schema public to public'
}

install_schema() {
    local state
    state="$(schema_state)" || die "could not inspect the database"
    if [ "$state" = none ]; then
        log "Installing backend/schema.sql"
        owner_psql "$DB_NAME" --single-transaction -f "$ROOT/backend/schema.sql" >"$DATA/log/schema.log" 2>&1 ||
            die "schema.sql failed and was rolled back; see $DATA/log/schema.log"
    fi
    log "Applying pending migrations"
    DATABASE_URL="postgres://postgres@127.0.0.1:$DB_PORT/$DB_NAME" PGPASSWORD="$OWNER_PASSWORD" \
        PATH="$(dirname "$PSQL"):$PATH" bash "$ROOT/backend/scripts/migrate.sh" up
    touch "$DATA/installed"
    # A PostgREST that was already running caches the schema.
    [ "$AUTH" = builtin ] || query "notify pgrst, 'reload schema'"
}

# --- Services ---------------------------------------------------------------

# The settings follow docker-compose.yml, except that accounts are confirmed
# without mail unless there is a mail catcher to send it to.
exec_gotrue() {
    only_system_env
    export GOTRUE_API_HOST=127.0.0.1 GOTRUE_API_PORT="$AUTH_PORT" PORT="$AUTH_PORT"
    export API_EXTERNAL_URL="http://127.0.0.1:$GATEWAY_PORT"
    export GOTRUE_DB_DRIVER=postgres GOTRUE_DB_NAMESPACE=auth
    export GOTRUE_DB_DATABASE_URL="postgres://supabase_auth_admin:$GOTRUE_PASSWORD@127.0.0.1:$DB_PORT/$DB_NAME"
    export GOTRUE_DB_MIGRATIONS_PATH="$BIN/gotrue-migrations"
    # Its default is a new connection for almost every request, and a burst of
    # those uses up the machine's local ports.
    export GOTRUE_DB_MAX_POOL_SIZE=10 GOTRUE_DB_MAX_IDLE_POOL_SIZE=10
    export GOTRUE_SITE_URL=http://localhost:3000 GOTRUE_URI_ALLOW_LIST='*'
    export GOTRUE_JWT_SECRET="$JWT_SECRET" GOTRUE_JWT_EXP=3600 GOTRUE_JWT_AUD=authenticated
    export GOTRUE_JWT_DEFAULT_GROUP_NAME=authenticated GOTRUE_JWT_ADMIN_ROLES=service_role
    export GOTRUE_PASSWORD_MIN_LENGTH=10 GOTRUE_DISABLE_SIGNUP=false
    export GOTRUE_EXTERNAL_EMAIL_ENABLED=true GOTRUE_EXTERNAL_PHONE_ENABLED=false
    export GOTRUE_MAILER_AUTOCONFIRM=true
    if [ -n "${PG_DIRECT_SMTP_PORT:-}" ]; then
        export GOTRUE_MAILER_AUTOCONFIRM=false
        export GOTRUE_SMTP_HOST=127.0.0.1 GOTRUE_SMTP_PORT="$PG_DIRECT_SMTP_PORT"
    fi
    export GOTRUE_SMTP_ADMIN_EMAIL=admin@mike.local GOTRUE_SMTP_SENDER_NAME=Mike
    export GOTRUE_MAILER_URLPATHS_CONFIRMATION=/auth/v1/verify
    export GOTRUE_MAILER_URLPATHS_RECOVERY=/auth/v1/verify
    export GOTRUE_MAILER_URLPATHS_INVITE=/auth/v1/verify
    export GOTRUE_MAILER_URLPATHS_EMAIL_CHANGE=/auth/v1/verify
    exec "$BIN/gotrue"
}

exec_postgrest() {
    only_system_env
    export PGRST_DB_URI="postgres://authenticator:$AUTHENTICATOR_PASSWORD@127.0.0.1:$DB_PORT/$DB_NAME"
    export PGRST_DB_SCHEMAS=public PGRST_DB_ANON_ROLE=anon PGRST_JWT_SECRET="$JWT_SECRET"
    export PGRST_SERVER_HOST=127.0.0.1 PGRST_SERVER_PORT="$REST_PORT"
    exec "$BIN/postgrest"
}

exec_gateway() {
    only_system_env
    export ANON_KEY SERVICE_ROLE_KEY GATEWAY_PORT AUTH_PORT REST_PORT
    exec node "$HELPER" gateway
}

auth_ready() {
    [ "$(query "select to_regclass('auth.users') is not null")" = t ] && answers "$AUTH_PORT" /health 200
}

write_builtin_env_files() {
    local at="127.0.0.1:$DB_PORT/$DB_NAME"
    cat >"$DATA/stack.env.new" <<EOT
# Written by scripts/pg-direct-stack.sh up. Secrets for one local test stack.
DB_DRIVER=postgres
AUTH_DRIVER=builtin
MIKE_DATABASE_URL=postgres://mike_app:$MIKE_APP_PASSWORD@$at
MIKE_AUTH_DATABASE_URL=postgres://mike_auth:$MIKE_AUTH_PASSWORD@$at
MIKE_ACCOUNTS_DATABASE_URL=postgres://mike_accounts:$MIKE_ACCOUNTS_PASSWORD@$at
# Used only with DB_ACCESS_MODE=user: the login a request's statements run on.
MIKE_USER_DATABASE_URL=postgres://mike_user:$MIKE_USER_PASSWORD@$at
AUTH_SESSION_SECRET=$AUTH_SESSION_SECRET
USER_API_KEYS_ENCRYPTION_SECRET=$USER_API_KEYS_ENCRYPTION_SECRET
# The web app, which is what connects to the backend here.
TRUST_PROXY_HOPS=1
EOT
    cat >"$DATA/owner.env.new" <<EOT
# Written by scripts/pg-direct-stack.sh up. Never for a running backend.
# The owner of the schema: migrations, setup and accounts (npm run auth:admin).
DATABASE_URL=postgres://postgres:$OWNER_PASSWORD@$at
# Read by the backend's database suites, which skip themselves unless all four
# are set. Only the last leads anywhere: there is no Supabase here.
SUPABASE_TEST_URL=http://127.0.0.1:1
SUPABASE_TEST_SERVICE_ROLE_KEY=unused
SUPABASE_TEST_ANON_KEY=unused
SUPABASE_TEST_DB_URL=postgres://postgres:$OWNER_PASSWORD@$at
EOT
    mv "$DATA/owner.env.new" "$DATA/owner.env"
    mv "$DATA/stack.env.new" "$DATA/stack.env"
}

write_env_files() {
    local at="127.0.0.1:$DB_PORT/$DB_NAME" gateway="http://127.0.0.1:$GATEWAY_PORT"
    cat >"$DATA/stack.env.new" <<EOT
# Written by scripts/pg-direct-stack.sh up. Secrets for one local test stack.
# Said here because backend/.env, or this shell, may say otherwise.
AUTH_DRIVER=supabase
SUPABASE_URL=$gateway
SUPABASE_SECRET_KEY=$SERVICE_ROLE_KEY
SUPABASE_PUBLISHABLE_KEY=$ANON_KEY
MIKE_DATABASE_URL=postgres://mike_app:$MIKE_APP_PASSWORD@$at
# Used only with DB_ACCESS_MODE=user: the login a request's statements run on.
MIKE_USER_DATABASE_URL=postgres://mike_user:$MIKE_USER_PASSWORD@$at
EOT
    cat >"$DATA/owner.env.new" <<EOT
# Written by scripts/pg-direct-stack.sh up. Never for a running backend.
# The owner of the schema: migrations and setup.
DATABASE_URL=postgres://postgres:$OWNER_PASSWORD@$at
# Read by the backend's *.supabase.test.ts suites and SQL test scripts.
SUPABASE_TEST_URL=$gateway
SUPABASE_TEST_SERVICE_ROLE_KEY=$SERVICE_ROLE_KEY
SUPABASE_TEST_ANON_KEY=$ANON_KEY
SUPABASE_TEST_DB_URL=postgres://postgres:$OWNER_PASSWORD@$at
# Lets the request-gate suite re-sign a session as one that used its second factor.
SUPABASE_TEST_JWT_SECRET=$JWT_SECRET
EOT
    mv "$DATA/owner.env.new" "$DATA/owner.env"
    mv "$DATA/stack.env.new" "$DATA/stack.env"
}

# --- Commands ---------------------------------------------------------------

cmd_up() {
    local rest=1 builtin=0
    while [ $# -gt 0 ]; do
        case "$1" in
            --no-rest) rest=0 ;;
            --builtin-auth) builtin=1 ;;
            *) die "unknown option for up: $1" ;;
        esac
        shift
    done
    create_data_dir
    take_lock
    choose_auth "$builtin"
    find_tools
    choose_ports
    require_free_port postgres "$DB_PORT"
    if [ "$AUTH" != builtin ]; then
        require_free_port gotrue "$AUTH_PORT"
        require_free_port postgrest "$REST_PORT"
        require_free_port gateway "$GATEWAY_PORT"
    fi
    load_secrets

    start_postgres
    ensure_database
    discard_partial_schema
    log "Preparing roles and the auth schema"
    run_prelude

    if [ "$AUTH" = builtin ]; then
        install_builtin_auth
        install_schema
        # So that the database can find a session from its token itself, for a
        # backend that acts as its users.
        owner_psql "$DB_NAME" -c "select authz.register_session_secret('$AUTH_SESSION_SECRET')" >/dev/null ||
            die "could not register the session secret"
        write_builtin_env_files
        log "Ready, with Postgres alone. Settings are in $DATA/stack.env"
        return 0
    fi

    if ! running gotrue; then
        log "Starting GoTrue on 127.0.0.1:$AUTH_PORT"
        launch gotrue exec_gotrue
    fi
    wait_for "GoTrue to create auth.users" 60 gotrue auth_ready

    install_schema
    # So that the database can verify GoTrue's tokens itself, for a backend
    # that acts as its users on the direct driver.
    owner_psql "$DB_NAME" -c "select authz.register_jwt_secret('$JWT_SECRET')" >/dev/null ||
        die "could not register the JWT secret"

    if [ "$rest" = 0 ]; then
        stop_service postgrest
    elif ! running postgrest; then
        log "Starting PostgREST on 127.0.0.1:$REST_PORT"
        launch postgrest exec_postgrest
    fi
    [ "$rest" = 0 ] || wait_for "PostgREST" 60 postgrest rest_answers

    if ! running gateway; then
        log "Starting the gateway on 127.0.0.1:$GATEWAY_PORT"
        launch gateway exec_gateway
    fi
    # It answers 401 to a request without a key.
    wait_for "the gateway" 20 gateway answers "$GATEWAY_PORT" / 401

    write_env_files
    log "Ready. Settings are in $DATA/stack.env"
}

cmd_down() {
    open_data_dir || { log "No stack in $DATA"; return 0; }
    take_lock
    stop_all
    log "Stopped. The data is kept in $DATA"
}

cmd_reset() {
    open_data_dir || { log "No stack in $DATA"; return 0; }
    take_lock
    stop_all
    # The marker goes last, so an interrupted reset can be run again.
    find "$DATA" -mindepth 1 -maxdepth 1 ! -name "$MARKER" ! -name lock -exec rm -rf {} +
    rm -rf "$DATA"
    LOCKED=0
    log "Deleted $DATA"
}

cmd_status() {
    local name port pid ok=0 services
    open_data_dir || { log "No stack in $DATA"; return 1; }
    use_ports "$(cat "$DATA/port-base" 2>/dev/null || echo "$DEFAULT_PORT_BASE")"
    services="postgres:$DB_PORT"
    [ "$AUTH" = builtin ] || services="$services gotrue:$AUTH_PORT postgrest:$REST_PORT gateway:$GATEWAY_PORT"
    for name in $services; do
        port="${name#*:}"
        name="${name%:*}"
        if pid="$(service_pid "$name")"; then
            printf '%-10s running  pid %-7s 127.0.0.1:%s\n' "$name" "$pid" "$port"
        else
            printf '%-10s stopped\n' "$name"
            # `up --no-rest` leaves PostgREST out on purpose.
            [ "$name" = postgrest ] || ok=1
        fi
    done
    return "$ok"
}

cmd_env() {
    local file=stack.env
    case "${1:-}" in
        '') ;;
        --owner) file=owner.env ;;
        *) die "unknown option for env: $1" ;;
    esac
    open_data_dir && [ -f "$DATA/$file" ] || die "no settings yet; run up first"
    cat "$DATA/$file"
}

command="${1:-}"
[ $# -eq 0 ] || shift
case "$command" in
    up) cmd_up "$@" ;;
    down) cmd_down ;;
    reset) cmd_reset ;;
    status) cmd_status ;;
    env) cmd_env "$@" ;;
    -h | --help | help) usage 0 ;;
    *) usage 1 >&2 ;;
esac
