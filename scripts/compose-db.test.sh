#!/usr/bin/env bash
# Run docker-compose.yml's two kinds of install (docs/plain-postgres.md, "Docker
# Compose") for real:
#
#   1. A new install: plain Postgres, a direct connection, the built-in sign-in,
#      and nothing of Supabase's.
#   2. One made with release 2.3.0, the last from before that, with its files and
#      its image, and then upgraded: Supabase's image and services, as ever.
#   3. The guard: settings that do not fit the data in the volume start nothing.
#   4. The backend's login: closed while a migration that failed is still to run,
#      and left alone by a start that runs none.
#
# On each, somebody signs up through the mailed link, logs in, and has a worker
# run a job; after every change the same account and data have to be there.
#
#   docker build -f backend/Dockerfile -t mike-compose-test/mike-backend:ci .
#   MIKE_IMAGE_REPO=mike-compose-test MIKE_IMAGE_TAG=ci bash scripts/compose-db.test.sh
#
# Needs Docker, Node and openssl, a backend image of this checkout, and GitHub,
# for the release and the skill catalog. The release's published image is for
# amd64: elsewhere build <repo>/mike-backend:2.3.0 from it, and give that repo in
# MIKE_RELEASE_IMAGE_REPO. The test works in a temporary copy, under Compose
# project names of its own and on ports from COMPOSE_DB_TEST_PORT_BASE (default
# 29900), and removes what it made. `-- new` or `-- old` runs one half.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
: "${MIKE_IMAGE_REPO:?name the backend image of this checkout, as above}" "${MIKE_IMAGE_TAG:?}"
export MIKE_IMAGE_REPO MIKE_IMAGE_TAG
RELEASE=2.3.0
[ "${1:-}" != -- ] || shift
half=${1:-both}

WORK="$(mktemp -d "${TMPDIR:-/tmp}/compose-db-test.XXXXXX")"
base=${COMPOSE_DB_TEST_PORT_BASE:-29900}
export DB_PORT=$base GATEWAY_PORT=$((base + 1)) BACKEND_PORT=$((base + 2)) MAILPIT_PORT=$((base + 3)) \
    MAILPIT_SMTP_PORT=$((base + 4)) STORAGE_PORT=$((base + 5)) STORAGE_CONSOLE_PORT=$((base + 6)) REDIS_PORT=$((base + 7))
export SUPABASE_PUBLIC_URL="http://localhost:$GATEWAY_PORT" SENTRY_DISABLED=true
export API_URL="http://localhost:$BACKEND_PORT" MAIL_URL="http://localhost:$MAILPIT_PORT" STATE="$WORK/account.json"
# Any of these in the shell would win over the .env files under test.
unset MIKE_POSTGRES_IMAGE SUPABASE_REPLICAS MIKE_DB_OWNER_PASSWORD MIKE_DB_AUTH_PASSWORD MIKE_DB_APP_PASSWORD MIKE_DB_ACCOUNTS_PASSWORD \
    MIKE_AUTH_DATABASE_URL MIKE_ACCOUNTS_DATABASE_URL AUTH_SESSION_SECRET MIKE_DATABASE_URL DB_DRIVER AUTH_DRIVER DATABASE_URL COMPOSE_FILE COMPOSE_PROFILES

step() { printf '\n== %s\n' "$*"; }
ok() { printf '  ok  %s\n' "$*"; }
fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
compose() { (cd "$WORK/mike" && docker compose "$@"); }

cleanup() {
    local status=$?
    if [ "$status" != 0 ] && [ -n "${COMPOSE_PROJECT_NAME:-}" ]; then
        echo "--- the end of the logs" >&2
        compose logs --no-color --tail 25 db-guard db db-roles auth db-init skill-sync backend >&2 || true
    fi
    for name in "mike-compose-new-$$" "mike-compose-old-$$"; do
        docker compose -p "$name" down -v --remove-orphans >/dev/null 2>&1 || true
    done
    rm -rf "$WORK"
    exit "$status"
}
trap cleanup EXIT

# files_of DIR: what Compose and the scripts read, as an update leaves it: over
# the files there were, and with no .env touched.
files_of() {
    mkdir -p "$WORK/mike/backend" "$WORK/mike/scripts"
    rm -rf "$WORK/mike/docker" "$WORK/mike/supabase" "$WORK/mike/scripts/lib"
    cp -R "$1/docker-compose.yml" "$1/docker" "$1/supabase" "$WORK/mike/"
    cp -R "$1/scripts/generate-secrets.sh" "$1/scripts/lib" "$WORK/mike/scripts/"
}
# new_checkout DIR: that, and .env files made from its templates.
new_checkout() {
    rm -rf "$WORK/mike"
    files_of "$1"
    cp "$1/backend/.env.example" "$WORK/mike/backend/.env"
    # The backend container reads SENTRY_DISABLED from these files, and never
    # from the shell: without this line every run reports the logins this test
    # closes on purpose to the Mike Sentry project, as an install's failures.
    { grep -v '^SENTRY_DISABLED=' "$1/.env.example"; echo SENTRY_DISABLED=true; } >"$WORK/mike/.env"
    # skill-sync reads the catalog from GitHub, which allows few requests from an
    # address that names nobody, and CI's machines share theirs.
    [ -z "${MIKE_SKILLS_GITHUB_TOKEN:-}" ] || printf '\nMIKE_SKILLS_GITHUB_TOKEN=%s\n' "$MIKE_SKILLS_GITHUB_TOKEN" >>"$WORK/mike/backend/.env"
    # The template names the published images and ports of its own; the shell's
    # values above win over these.
}
setup_secrets() { bash "$WORK/mike/scripts/generate-secrets.sh" >/dev/null; }

up() {
    compose up -d --no-build backend >"$WORK/up.log" 2>&1 || { cat "$WORK/up.log" >&2; return 1; }
    for _ in $(seq 120); do
        [ "$(curl -fsS "$API_URL/health" 2>/dev/null)" = '{"ok":true}' ] || { sleep 1; continue; }
        [ "$(compose exec -T backend printenv SENTRY_DISABLED 2>/dev/null)" = true ] || fail "this backend would report the test's failures to Sentry"
        return 0
    done
    fail "the backend did not come up"
}
# up_refused SERVICE PATTERN: it fails, and SERVICE says why.
up_refused() {
    if compose up -d --no-build backend >"$WORK/up.log" 2>&1; then fail "it started"; fi
    compose logs --no-color "$1" >"$WORK/refusal.log" 2>&1
    grep -q "$2" "$WORK/refusal.log" || { cat "$WORK/refusal.log" >&2; fail "$1 did not say: $2"; }
    ok "refused: $(grep "$2" "$WORK/refusal.log" | tail -1 | sed 's/^[^|]*| *//')"
}
sql() { compose exec -T db psql -U postgres -h 127.0.0.1 -tAc "$1"; }
# Over the network, where a password is asked for: not on the database's own loopback.
logs_in() { [ "$(PGPASSWORD=$1 compose exec -T -e PGPASSWORD db psql -w -U mike_app -h db -d postgres -tAc 'select 1' 2>/dev/null)" = 1 ]; }
flow() {
    local sign_in=supabase
    [ "$COMPOSE_PROJECT_NAME" != "mike-compose-new-$$" ] || sign_in=builtin
    SIGN_IN=$sign_in node "$ROOT/scripts/lib/compose-db-flow.mjs" "$1"
}

login_is_closed() {
    ! logs_in "$app_password" || fail "the backend's login works $1"
    [ "$(sql "select rolcanlogin or pg_has_role(oid, 'service_role', 'member') from pg_roles where rolname = 'mike_app'")" = f ] ||
        fail "mike_app kept service_role's rights $1"
}

# with_migrations FILE...: have an image that brings these, from extra/, too.
with_migrations() {
    local service file
    {
        echo 'services:'
        for service in db-roles db-init; do
            printf '  %s:\n    volumes:\n' "$service"
            for file in "$@"; do printf '      - ./extra/%s:/app/migrations/%s:ro\n' "$file" "$file"; done
        done
    } >"$WORK/mike/docker-compose.override.yml"
}
run_db_roles() { compose up --no-build --force-recreate --exit-code-from db-roles db-roles >"$WORK/up.log" 2>&1 || { cat "$WORK/up.log" >&2; fail "db-roles failed"; }; }

# is_connected LOGIN: a backend whose login was closed takes a moment to be back.
is_connected() {
    for _ in $(seq 30); do
        [ "$(sql "select count(*) > 0 from pg_stat_activity where usename = '$1'")" != t ] || return 0
        sleep 1
    done
    fail "nothing is connected as $1"
}

# runs_on DRIVER: what the log says, what connects to Postgres, and whether
# Supabase's services are there at all.
runs_on() {
    local line rest beyond settable tables
    line=$(compose logs --no-color --no-log-prefix backend | grep 'Database driver:' | tail -1)
    [[ "$line" == *"Database driver: $1 "* ]] || fail "the backend's log says: $line"
    ok "$line"
    rest=$(compose ps -a -q rest auth gateway | wc -l | tr -d ' ')
    beyond=$(sql "select count(*) from pg_class c where relnamespace = 'public'::regnamespace and relkind = 'r'
        and has_table_privilege('service_role', c.oid, 'TRIGGER, TRUNCATE, REFERENCES')")
    settable=$(sql "select count(*) from pg_class c where relnamespace = 'public'::regnamespace
        and case when relkind = 'S' then has_sequence_privilege('service_role', c.oid, 'UPDATE') end")
    if [ "$1" = postgres ]; then
        [ "$rest" = 0 ] || fail "there is a container of Supabase's"
        [ "$beyond" = 0 ] || fail "service_role has more than rows on $beyond tables"
        [ "$settable" = 0 ] || fail "service_role can set $settable sequences"
        is_connected mike_app
        [ "$(sql "select count(*) from pg_stat_activity where usename = 'authenticator'")" = 0 ] || fail "PostgREST's login is connected"
        is_connected mike_auth
        [ "$(sql "select has_table_privilege('mike_app', 'auth.sessions', 'SELECT')")" = f ] || fail "the login for the data reads sessions"
        ok "connected as mike_app and mike_auth, no container of Supabase's, no privilege beyond rows"
    else
        [ "$rest" = 3 ] && [ -n "$(compose ps -q --status running rest)" ] || fail "PostgREST is not running"
        tables=$(sql "select count(*) from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r'")
        [ "$beyond" = "$tables" ] || fail "db-init no longer grants an older install everything: $beyond of $tables tables"
        [ "$(sql "select count(*) from pg_roles where rolname = 'mike_app'")" = 0 ] || fail "there is a login for a direct connection"
        ok "PostgREST is running, with the grants it always had ($beyond tables), and no direct login"
    fi
}

if [ "$half" != old ]; then
    export COMPOSE_PROJECT_NAME="mike-compose-new-$$"
    new_checkout "$ROOT"

    step "A new install before setup:secrets"
    up_refused db-guard 'Run: npm run setup:secrets'

    step "A new install"
    setup_secrets
    up
    runs_on postgres
    flow create

    step "Starting it again, with new passwords for the backend"
    for name in MIKE_DB_APP_PASSWORD MIKE_DB_AUTH_PASSWORD MIKE_DB_ACCOUNTS_PASSWORD; do
        sed -i.bak "s/^$name=.*/$name=$(openssl rand -hex 24)/" "$WORK/mike/.env"
    done
    up
    runs_on postgres
    flow check
    app_password=$(sed -n 's/^MIKE_DB_APP_PASSWORD=//p' "$WORK/mike/.env")
    logs_in "$app_password" || fail "the backend's login does not work, or this check does not"

    step "The operator's commands"
    compose run --rm -T auth-admin list >"$WORK/accounts" 2>"$WORK/up.log" || { cat "$WORK/up.log" >&2; fail "auth-admin list failed"; }
    grep -q 'compose-.*@mike.local' "$WORK/accounts" || fail "auth-admin list does not show the account"
    ok "auth-admin lists the accounts"

    step "Running db-roles alone, while a newer image has a migration to run"
    mkdir -p "$WORK/mike/extra"
    echo 'select 1;' >"$WORK/mike/extra/29990101_1.sql"
    with_migrations 29990101_1.sql
    run_db_roles
    logs_in "$app_password" || fail "the running backend was locked out"
    flow check

    # The first migration gives service_role everything on a new table, and the
    # second fails: the login has to be closed until a start gets past it.
    step "An upgrade that fails halfway"
    printf 'create table public.zz_new (id int);\ngrant all on table public.zz_new to service_role;\n' >"$WORK/mike/extra/29990101_1.sql"
    echo 'select 1 / 0;' >"$WORK/mike/extra/29990101_2.sql"
    with_migrations 29990101_1.sql 29990101_2.sql
    for n in first second; do
        up_refused db-init 'division by zero'
        [ "$(sql "select has_table_privilege('service_role', 'public.zz_new', 'TRIGGER')")" = t ] || fail "service_role has no more than rows, so this shows nothing"
        login_is_closed "after the $n failure"
    done
    run_db_roles
    login_is_closed "after running db-roles"
    ok "the backend's login is closed after it, after trying again, and after db-roles"
    echo 'select 1;' >"$WORK/mike/extra/29990101_2.sql"
    up
    runs_on postgres
    logs_in "$app_password" || fail "the login does not work after the migrations"
    rm "$WORK/mike/docker-compose.override.yml"
    flow check

    step "A leftover DB_DRIVER and DB_VOLUME"
    cp "$WORK/mike/backend/.env" "$WORK/backend-env"
    printf 'DB_DRIVER=supabase\nAUTH_DRIVER=supabase\nDB_VOLUME=/elsewhere\n' >>"$WORK/mike/backend/.env"
    up
    runs_on postgres
    cp "$WORK/backend-env" "$WORK/mike/backend/.env"

    step "An .env that lost the settings"
    cp "$WORK/mike/.env" "$WORK/env"
    grep -v '^MIKE_POSTGRES_IMAGE=\|^SUPABASE_REPLICAS=\|^MIKE_DB_' "$WORK/env" >"$WORK/mike/.env"
    up_refused db-guard 'is on plain Postgres, and .env no longer says so'
    cp "$WORK/env" "$WORK/mike/.env"
    up
    flow check
    compose down -v >/dev/null 2>&1

    step "A new install whose first start fails"
    echo 'select 1 / 0;' >"$WORK/mike/extra/29990101_1.sql"
    with_migrations 29990101_1.sql
    up_refused db-init 'division by zero'
    login_is_closed "before a start got through"
    ok "the backend's login was never opened"
    compose down -v >/dev/null 2>&1

    step "A new install whose first start is cut off in the schema"
    echo 'create table public.user_profiles (user_id uuid); select 1 / 0;' >"$WORK/mike/extra/schema.sql"
    printf 'services:\n  db-init:\n    volumes:\n      - ./extra/schema.sql:/app/schema.sql:ro\n' >"$WORK/mike/docker-compose.override.yml"
    up_refused db-init 'division by zero'
    rm "$WORK/mike/docker-compose.override.yml"
    up
    runs_on postgres
    compose down -v >/dev/null 2>&1
fi

if [ "$half" != new ]; then
    export COMPOSE_PROJECT_NAME="mike-compose-old-$$"

    step "An install made with release $RELEASE"
    git clone -q --depth 1 --branch "v$RELEASE" -c advice.detachedHead=false https://github.com/open-legal-products/mike "$WORK/release"
    new_checkout "$WORK/release"
    setup_secrets
    MIKE_IMAGE_REPO=${MIKE_RELEASE_IMAGE_REPO:-ghcr.io/open-legal-products} MIKE_IMAGE_TAG=$RELEASE up
    flow create
    cp "$WORK/mike/.env" "$WORK/env"

    step "Upgrading it"
    files_of "$ROOT"
    setup_secrets
    cmp -s "$WORK/env" "$WORK/mike/.env" || fail "setup:secrets changed an older install's .env"
    up
    runs_on supabase
    flow check

    step "Today's .env.example on that install"
    cp "$ROOT/.env.example" "$WORK/mike/.env"
    setup_secrets
    compose down >/dev/null 2>&1
    up_refused db-guard "already has a database, on Supabase's Postgres image"
    # Mail and storage have nothing to do with it; the database and all that
    # follows from it stay down.
    [ -z "$(compose ps -q --status running db auth db-init gateway backend)" ] || fail "the database was started all the same"

    step "A setting of the direct connection on that install"
    for line in "MIKE_DB_APP_PASSWORD=$(openssl rand -hex 24)" SUPABASE_REPLICAS=0; do
        { cat "$WORK/env"; echo "$line"; } >"$WORK/mike/.env"
        up_refused db-guard "stays on Supabase's sign-in and data API"
    done

    step "Its own .env again"
    cp "$WORK/env" "$WORK/mike/.env"
    up
    runs_on supabase
    flow check
fi

printf '\ncompose-db: all checks passed\n'
