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
#   5. A new install where requests act as their user (docs/deployment.md,
#      "Acting as the signed-in user"), turned on by the one line MIKE_USER_MODE=1:
#      the API, sign-in, the worker and the storage broker each in a container of
#      their own, and the API started with no login to the data or the accounts,
#      no session secret and no key to the stored files. MIKE_USER_MODE=0 is an
#      install without the line, and any other value starts and stops nothing.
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
# 29900), and removes what it made. `-- new`, `-- old` or `-- user` runs one part.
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
unset MIKE_POSTGRES_IMAGE SUPABASE_REPLICAS MIKE_DB_OWNER_PASSWORD MIKE_DB_AUTH_PASSWORD MIKE_DB_APP_PASSWORD MIKE_DB_ACCOUNTS_PASSWORD MIKE_DB_USER_PASSWORD MIKE_USER_DATABASE_URL \
    MIKE_AUTH_DATABASE_URL MIKE_ACCOUNTS_DATABASE_URL AUTH_SESSION_SECRET MIKE_DATABASE_URL DB_DRIVER AUTH_DRIVER DATABASE_URL COMPOSE_FILE COMPOSE_PROFILES \
    MIKE_USER_MODE WORKERS_MODE DB_ACCESS_MODE SIGN_IN_URL STORAGE_BROKER_URL STORAGE_ACCESS_KEY STORAGE_SECRET_KEY S3_PUBLIC_ENDPOINT_URL R2_PUBLIC_ENDPOINT_URL

step() { printf '\n== %s\n' "$*"; }
ok() { printf '  ok  %s\n' "$*"; }
fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
compose() { (cd "$WORK/mike" && docker compose "$@"); }

cleanup() {
    local status=$?
    if [ "$status" != 0 ] && [ -n "${COMPOSE_PROJECT_NAME:-}" ]; then
        echo "--- the end of the logs" >&2
        compose logs --no-color --tail 25 db-guard db db-roles auth db-init skill-sync user-mode-setup sign-in storage-broker user-mode-worker backend >&2 || true
    fi
    for name in "mike-compose-new-$$" "mike-compose-old-$$" "mike-compose-user-$$"; do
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
    # These installs are nobody's: what goes wrong in them is reported nowhere.
    quiet
    [ -z "${MIKE_SKILLS_GITHUB_TOKEN:-}" ] || printf '\nMIKE_SKILLS_GITHUB_TOKEN=%s\n' "$MIKE_SKILLS_GITHUB_TOKEN" >>"$WORK/mike/backend/.env"
    # The template names the published images and ports of its own; the shell's
    # values above win over these.
}
# quiet: no error reporting from this install. The root .env is read last.
quiet() {
    grep -v '^SENTRY_DISABLED=' "$WORK/mike/.env" >"$WORK/mike/.env.quiet"
    echo 'SENTRY_DISABLED=true' >>"$WORK/mike/.env.quiet"
    mv "$WORK/mike/.env.quiet" "$WORK/mike/.env"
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
    grep -q "$2" "$WORK/refusal.log" || { cat "$WORK/up.log" "$WORK/refusal.log" >&2; fail "$1 did not say: $2"; }
    ok "refused: $(grep "$2" "$WORK/refusal.log" | tail -1 | sed 's/^[^|]*| *//')"
}
sql() { compose exec -T db psql -U postgres -h 127.0.0.1 -tAc "$1"; }
# Over the network, where a password is asked for: not on the database's own loopback.
logs_in() { [ "$(PGPASSWORD=$1 compose exec -T -e PGPASSWORD db psql -w -U mike_app -h db -d postgres -tAc 'select 1' 2>/dev/null)" = 1 ]; }
flow() {
    local sign_in=builtin
    [ "$COMPOSE_PROJECT_NAME" != "mike-compose-old-$$" ] || sign_in=supabase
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

if [ "$half" = both ] || [ "$half" = new ]; then
    export COMPOSE_PROJECT_NAME="mike-compose-new-$$"
    new_checkout "$ROOT"

    step "A new install before setup:secrets"
    up_refused db-guard 'Run: npm run setup:secrets'

    step "A new install"
    setup_secrets
    up
    runs_on postgres
    flow create
    flow files
    # Its password is made with the others, and nothing is made of it.
    [ -n "$(sed -n 's/^MIKE_DB_USER_PASSWORD=//p' "$WORK/mike/.env")" ] || fail "setup:secrets made no password for the login requests act on"
    [ "$(sql "select count(*) from pg_roles where rolname = 'mike_user'")" = 0 ] || fail "the login requests act on exists without MIKE_USER_MODE"
    [ -z "$(compose ps -a -q sign-in storage-broker user-mode-worker user-mode-setup)" ] || fail "a container of MIKE_USER_MODE exists without it"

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

# data_api FILE: what PostgREST answers somebody who is not the backend: nobody,
# and the account's own token, each with the publishable key. Status and message.
data_api() {
    local key token who path
    key=$(sed -n 's/^SUPABASE_PUBLISHABLE_KEY=//p' "$WORK/mike/.env")
    # The gateway gives no token to a browser: the one the web app's cookie
    # holds, which is what somebody would take to the data API themselves.
    token=$(node -e '
        const { cookies } = JSON.parse(require("fs").readFileSync(process.env.STATE, "utf8"));
        const whole = new Map();
        for (const [name, chunk] of [...cookies].sort(([a], [b]) => a.localeCompare(b, "en", { numeric: true }))) {
            const base = name.replace(/\.\d+$/, "");
            whole.set(base, (whole.get(base) ?? "") + decodeURIComponent(chunk));
        }
        for (const value of whole.values()) {
            try {
                const { access_token } = JSON.parse(Buffer.from(value.replace(/^base64-/, ""), "base64url").toString("utf8"));
                if (access_token) process.stdout.write(access_token);
            } catch { /* another cookie */ }
        }')
    [ -n "$token" ] || fail "the web app's cookie holds no access token"
    for who in nobody account; do
        for path in / '/projects?select=id' '/user_profiles?select=user_id' /rpc/get_projects_overview; do
            printf '%s %s ' "$who" "$path"
            curl -s -w ' %{http_code}\n' "$SUPABASE_PUBLIC_URL/rest/v1$path" -H "apikey: $key" \
                -H "Authorization: Bearer $([ $who = nobody ] && echo "$key" || echo "$token")" |
                sed -E 's/^\{"swagger".*\} ([0-9]+)$/description \1/; s/.*"message":"([^"]*)".* ([0-9]+)$/\1 \2/'
        done
    done >"$1"
}

if [ "$half" = both ] || [ "$half" = old ]; then
    export COMPOSE_PROJECT_NAME="mike-compose-old-$$"

    step "An install made with release $RELEASE"
    git clone -q --depth 1 --branch "v$RELEASE" -c advice.detachedHead=false https://github.com/open-legal-products/mike "$WORK/release"
    new_checkout "$WORK/release"
    setup_secrets
    MIKE_IMAGE_REPO=${MIKE_RELEASE_IMAGE_REPO:-ghcr.io/open-legal-products} MIKE_IMAGE_TAG=$RELEASE up
    flow create
    cp "$WORK/mike/.env" "$WORK/env"
    data_api "$WORK/data-api-before"

    step "Upgrading it"
    files_of "$ROOT"
    setup_secrets
    cmp -s "$WORK/env" "$WORK/mike/.env" || fail "setup:secrets changed an older install's .env"
    up
    runs_on supabase
    flow check

    # The upgrade brings the request gate (DB_ACCESS_MODE=user), which this
    # install never asked for: nothing it could reach before is closed, and
    # nothing that was closed is open. A signed-in caller was refused table by
    # table and is now refused by the gate, with the same status.
    step "The data API, for anybody but the backend, before and after"
    data_api "$WORK/data-api-after"
    grep -q '^nobody / description 200$' "$WORK/data-api-after" || { cat "$WORK/data-api-after" >&2; fail "PostgREST no longer describes itself to the gateway"; }
    diff <(grep '^nobody ' "$WORK/data-api-before") <(grep '^nobody ' "$WORK/data-api-after") >&2 || fail "an anonymous request is answered differently"
    diff <(grep '^account /[a-z]' "$WORK/data-api-before" | sed -E 's/.* ([0-9]+)$/\1/') \
        <(grep '^account /[a-z]' "$WORK/data-api-after" | sed -E 's/.* ([0-9]+)$/\1/') >&2 || fail "the account's own token is answered with another status"
    ! grep '^account /[a-z]' "$WORK/data-api-after" | grep -qv ' 40[134]$' || { cat "$WORK/data-api-after" >&2; fail "the account's own token reads something"; }
    [ "$(compose ps --format '{{.Health}}' gateway)" = healthy ] || fail "the gateway is not healthy"
    ok "anonymous requests are answered as before, the account's token is refused as before, the gateway is healthy"
    sed 's/^/      /' "$WORK/data-api-before"; echo "      --- after"; sed 's/^/      /' "$WORK/data-api-after"

    step "Today's .env.example on that install"
    cp "$ROOT/.env.example" "$WORK/mike/.env"
    quiet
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

    step "MIKE_USER_MODE on that install"
    { cat "$WORK/env"; echo MIKE_USER_MODE=1; } >"$WORK/mike/.env"
    up_refused user-mode-setup 'MIKE_USER_MODE is for an install on plain Postgres'
    [ -z "$(compose ps -q --status running sign-in storage-broker user-mode-worker)" ] || fail "something of the mode was started all the same"

    step "Its own .env again"
    cp "$WORK/env" "$WORK/mike/.env"
    up
    runs_on supabase
    flow check

    # docs/deployment.md, "Turning it on": this kind's own way to the mode.
    step "Requests acting as their user on that install"
    echo DB_ACCESS_MODE=user >>"$WORK/mike/.env"
    setup_secrets
    [[ "$(sed -n 's/^SUPABASE_GATE_SECRET=//p' "$WORK/mike/.env")" =~ ^[0-9a-f]{64}$ ]] || fail "setup:secrets made no gate secret"
    up
    compose logs --no-color db-init | grep 'Gate key registered' >/dev/null || fail "db-init did not register the gate secret"
    flow check
    ! compose logs --no-color backend | grep 'refused SUPABASE_GATE_SECRET' >/dev/null || fail "the database refused the gate secret"
    ok "one setting and setup:secrets: db-init registered the gate secret, and the same account reads and writes its data"
    compose down -v >/dev/null 2>&1
fi

# held SERVICE ENTRY: the names, never the values, of what the process a
# container runs as ENTRY was started with.
held() {
    compose exec -T "$1" sh -c 'for p in /proc/[0-9]*; do
        if tr "\0" " " <"$p/cmdline" 2>/dev/null | grep -q "node .*'"$2"'"; then tr "\0" "\n" <"$p/environ"; fi
    done' | sed 's/=.*//' | sort -u
}

# switch VALUE: the one line in .env, or none of it for "".
switch() {
    grep -v '^MIKE_USER_MODE=' "$WORK/mike/.env" >"$WORK/env-without" && cp "$WORK/env-without" "$WORK/mike/.env"
    [ -z "$1" ] || echo "MIKE_USER_MODE=$1" >>"$WORK/mike/.env"
}
containers() { docker ps -a --no-trunc --filter "label=com.docker.compose.project=$COMPOSE_PROJECT_NAME" --format '{{.ID}} {{.State}}' | sort; }
# switch_refused VALUE: Compose names the file it has none of, and no container is made, stopped or replaced.
switch_refused() {
    local before
    before=$(containers)
    switch "$1"
    if compose up -d --no-build backend >"$WORK/up.log" 2>&1; then fail "it started with MIKE_USER_MODE=$1"; fi
    grep -q "MIKE_USER_MODE-is-1-or-0/$1.yml" "$WORK/up.log" || { cat "$WORK/up.log" >&2; fail "Compose did not name the file for MIKE_USER_MODE=$1"; }
    [ "$(containers)" = "$before" ] || fail "MIKE_USER_MODE=$1 changed the containers"
    ok "refused: $(grep "MIKE_USER_MODE-is-1-or-0/$1.yml" "$WORK/up.log" | tail -1)"
}
mode_is_off() {
    [ -z "$(compose ps -a -q sign-in storage-broker user-mode-worker user-mode-setup)" ] || fail "$1, a container of the mode is there"
    held backend 'dist/index\.js' >"$WORK/api-names"
    grep -qx MIKE_DATABASE_URL "$WORK/api-names" && grep -qx AUTH_SESSION_SECRET "$WORK/api-names" && grep -qx S3_SECRET_ACCESS_KEY "$WORK/api-names" ||
        fail "$1, the API was not given its own logins and keys"
    ! grep -qx 'DB_ACCESS_MODE\|SIGN_IN_URL\|STORAGE_BROKER_URL' "$WORK/api-names" || fail "$1, the API has a setting of the mode"
}

if [ "$half" = both ] || [ "$half" = user ]; then
    export COMPOSE_PROJECT_NAME="mike-compose-user-$$"
    new_checkout "$ROOT"
    setup_secrets
    cp "$WORK/mike/.env" "$WORK/env-off"

    step "A value that is neither 1 nor 0"
    switch_refused yes
    [ -z "$(containers)" ] || fail "something was started"

    step "MIKE_USER_MODE=0 on a new install"
    switch 0
    up
    runs_on postgres
    mode_is_off "with MIKE_USER_MODE=0"
    [ "$(sql "select count(*) from pg_roles where rolname = 'mike_user'")" = 0 ] || fail "the login requests act on exists with MIKE_USER_MODE=0"
    ok "the install of no such line: no container of the mode, no login for it, the backend with its own logins and keys"

    step "That install with requests acting as their user"
    cp "$WORK/env-off" "$WORK/mike/.env"
    printf '\nMIKE_USER_MODE=1\n' >>"$WORK/mike/.env"
    [ "$(diff "$WORK/env-off" "$WORK/mike/.env" | grep -c '^[<>] .')" = 1 ] || fail "the mode took more than one line"
    up
    for service in sign-in user-mode-worker storage-broker; do
        [ -n "$(compose ps -q --status running "$service")" ] || fail "$service is not running"
    done
    [ "$(compose ps -a --format '{{.ExitCode}}' user-mode-setup)" = 0 ] || fail "the session secret was not registered"
    ok "one line: sign-in, the worker and the storage broker run in containers of their own"

    step "What the API was started with"
    held backend 'dist/index\.js' >"$WORK/api-names"
    grep -qx MIKE_USER_DATABASE_URL "$WORK/api-names" || { cat "$WORK/api-names" >&2; fail "could not read the API's environment, or it has no login at all"; }
    for name in MIKE_DATABASE_URL MIKE_AUTH_DATABASE_URL MIKE_ACCOUNTS_DATABASE_URL AUTH_SESSION_SECRET AUTH_HANDOFF_ENCRYPTION_SECRET \
        MIKE_DB_OWNER_PASSWORD MIKE_DB_APP_PASSWORD MIKE_DB_AUTH_PASSWORD MIKE_DB_ACCOUNTS_PASSWORD SUPABASE_SECRET_KEY DATABASE_URL PGPASSWORD \
        S3_ACCESS_KEY_ID S3_SECRET_ACCESS_KEY R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY STORAGE_ACCESS_KEY STORAGE_SECRET_KEY DOWNLOAD_SIGNING_SECRET STORAGE_FS_ROOT; do
        ! grep -qx "$name" "$WORK/api-names" || fail "the API holds $name"
    done
    # By value too: the bucket's secret under no name at all. This shell is
    # given the container's own environment, so it has the value to look for.
    found=$(compose exec -T backend sh -c '[ -n "$STORAGE_SECRET_KEY" ] || { echo "no secret to look for"; exit 0; }
        for p in /proc/[0-9]*; do
            if tr "\0" " " <"$p/cmdline" 2>/dev/null | grep -q "node .*dist/index\.js"; then
                tr "\0" "\n" <"$p/environ" | grep -F "$STORAGE_SECRET_KEY" | sed "s/=.*//" | sed "s/^/held as /"
                echo looked
            fi
        done')
    [ -n "$found" ] && ! printf '%s\n' "$found" | grep -qvx looked || fail "the API holds the bucket's secret: $found"
    held sign-in 'dist/signIn\.js' >"$WORK/sign-in-names"
    grep -qx AUTH_SESSION_SECRET "$WORK/sign-in-names" || fail "could not read the sign-in process's environment"
    ! grep -qx MIKE_DATABASE_URL "$WORK/sign-in-names" || fail "the sign-in process holds the login to the data"
    held user-mode-worker 'dist/worker\.js' >"$WORK/worker-names"
    grep -qx MIKE_DATABASE_URL "$WORK/worker-names" || fail "could not read the worker's environment"
    ! grep -qx AUTH_SESSION_SECRET "$WORK/worker-names" || fail "the worker holds the session secret"
    held storage-broker 'dist/storageBroker\.js' >"$WORK/broker-names"
    grep -qx S3_SECRET_ACCESS_KEY "$WORK/broker-names" && grep -qx DOWNLOAD_SIGNING_SECRET "$WORK/broker-names" || fail "could not read the storage broker's environment, or it has no key"
    for name in MIKE_DATABASE_URL MIKE_AUTH_DATABASE_URL MIKE_ACCOUNTS_DATABASE_URL AUTH_SESSION_SECRET MIKE_DB_OWNER_PASSWORD USER_API_KEYS_ENCRYPTION_SECRET; do
        ! grep -qx "$name" "$WORK/broker-names" || fail "the storage broker holds $name"
    done
    ok "the API holds its user login and nothing that reads past row-level security, begins a session or opens a stored file"
    # Sign-in believes what its caller says of the visitor's address, and the
    # broker serves whoever brings a session: only the backend may call either.
    reaches() { compose exec -T "$1" node -e "fetch('$2', { signal: AbortSignal.timeout(4000) }).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"; }
    reaches backend http://storage-broker:3002/healthz && reaches backend http://sign-in:3003/health || fail "the backend does not reach sign-in or the storage broker"
    for target in http://storage-broker:3002/healthz http://sign-in:3003/health; do
        ! reaches user-mode-worker "$target" || fail "the worker reaches $target"
    done
    reaches user-mode-worker http://backend:3001/health || fail "this check shows nothing: the worker reaches nothing at all"
    ok "the backend reaches sign-in and the storage broker; the worker reaches neither"
    is_connected mike_user
    [ "$(sql "select has_database_privilege('mike_user', current_database(), 'TEMP')
        or has_schema_privilege('mike_user', 'auth', 'USAGE') or pg_has_role('mike_user', 'service_role', 'member')")" = f ] ||
        fail "the API's login can do more than act as a user"
    ok "its login makes no temporary objects, reads no accounts and is no member of service_role"
    # Whoever holds that login's URL can exhaust its own share of the server's
    # connections and nobody else's; and how old a session may get is the
    # database's number, registered with the secret.
    [ "$(sql "select rolconnlimit from pg_roles where rolname = 'mike_user'")" = 60 ] || fail "mike_user has no connection limit, or not the default"
    [ "$(sql "select authz.session_max_seconds()")" = 2592000 ] || fail "the database was not told how long a session lasts"
    printf '\nMIKE_DB_USER_CONNECTION_LIMIT=45\nAUTH_SESSION_MAX_DAYS=14\n' >>"$WORK/mike/.env"
    up
    [ "$(sql "select rolconnlimit from pg_roles where rolname = 'mike_user'")" = 45 ] || fail "MIKE_DB_USER_CONNECTION_LIMIT was not applied"
    [ "$(sql "select authz.session_max_seconds()")" = 1209600 ] || fail "AUTH_SESSION_MAX_DAYS was not registered with the database"
    ok "its login holds 60 connections at most, or the number .env gives; the database ends sessions at the age .env gives"

    step "Signing up, a job, a file, and logging in again"
    flow create
    # Now that somebody has signed in: the sign-in process connects when it is asked.
    runs_on postgres
    flow check
    flow files
    [ "$(compose logs --no-color --no-log-prefix storage-broker | grep -c 'Storage broker listening')" -ge 1 ] || fail "the storage broker did not start"

    # The line is the switch. At 0 or without it the containers of the mode are
    # gone and the backend signs people in and reaches the data and the files
    # itself, as an install that never had it does. A value that is neither
    # leaves the running install as it is.
    step "Turning the mode off, and on again"
    switch_refused off
    [ "$(curl -fsS "$API_URL/health")" = '{"ok":true}' ] || fail "the backend stopped answering"
    switch ""
    up
    mode_is_off "without the line"
    switch 0
    up
    mode_is_off "with MIKE_USER_MODE=0"
    flow check
    flow files
    switch 1
    up
    held backend 'dist/index\.js' >"$WORK/api-names"
    ! grep -qx 'MIKE_DATABASE_URL\|S3_SECRET_ACCESS_KEY' "$WORK/api-names" || fail "back in the mode, the API still holds the login to the data or the bucket's key"
    flow check
    flow files
    ok "off, by 0 and by no line: the backend holds its own logins and keys and serves the same account, data and files; on again: it holds none"

    step "The mode with a worker asked for inside the backend"
    echo WORKERS_MODE=thread >>"$WORK/mike/.env"
    up_refused user-mode-setup 'WORKERS_MODE=thread in .env'
    grep -v '^WORKERS_MODE=' "$WORK/mike/.env" >"$WORK/env-without" && cp "$WORK/env-without" "$WORK/mike/.env"
    up

    step "A session ended at the database"
    sql "delete from auth.sessions" >/dev/null
    flow ended

    step "Deleting the account"
    flow delete
    for _ in $(seq 60); do
        [ "$(sql "select count(*) from auth.users where email like 'compose-%@mike.local'")" != 0 ] || break
        sleep 1
    done
    [ "$(sql "select count(*) from auth.users where email like 'compose-%@mike.local'")" = 0 ] || fail "the worker did not remove the account"
    [ "$(sql "select count(*) from public.db_jobs where kind = 'account.delete' and status = 'done'")" = 1 ] || fail "no deletion job finished"
    [ "$(sql "select count(*) from public.db_jobs where status = 'failed'")" = 0 ] || fail "a job failed"
    ok "the worker removed the account, and no job failed"
    compose down -v >/dev/null 2>&1
fi

printf '\ncompose-db: all checks passed\n'
