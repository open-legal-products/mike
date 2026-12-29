#!/usr/bin/env bash
# Boot the full local e2e stack and run the Playwright suite.
#
# Local-machine mirror of .github/workflows/e2e.yml: starts the Supabase CLI
# stack (Docker), loads backend/schema.sql + backend/migrations/ (re-granting
# service_role's narrowed privileges afterwards for migration-created tables —
# see docs/e2e-ci.md), points backend/.env and frontend/.env.local at the
# local stack, then runs `npx playwright test`.
#
# Usage, from the repo root:
#   npm run test:e2e:local            # whole suite
#   npm run test:e2e:local -- -g "display name"   # extra args go to Playwright
#
# With --setup-only the script prepares the stack and exits without running
# Playwright — playwright.config.ts uses this in the backend webServer command
# so a plain `npm run test:e2e` also boots against a ready local stack.
#
# The first run rewrites the Supabase and driver lines in your env files; the previous
# (e.g. hosted) versions are kept once as .env.hosted.bak / .env.local.hosted.bak.
# Restore those backups to point back at the hosted project.
set -euo pipefail

SETUP_ONLY=0
if [ "${1:-}" = "--setup-only" ]; then
    SETUP_ONLY=1
    shift
fi

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BACKEND="$ROOT/backend"
FRONTEND="$ROOT/frontend"

if ! docker info >/dev/null 2>&1; then
    echo "Docker is not running — start it first (open -a Docker) and retry." >&2
    exit 1
fi

# Sweep stacks left behind by earlier runs, worktrees, and reviews before
# adding another one (see scripts/stack.sh; MIKE_GC=0 skips it).
if [ "${MIKE_GC:-1}" != 0 ]; then
    bash "$ROOT/scripts/stack.sh" gc
fi

cd "$BACKEND"

if [ ! -f supabase/config.toml ]; then
    npx supabase init --force --with-vscode-settings=false ||
        npx supabase init --force
fi

# Idempotent: if the stack is already up this is a no-op.
npx supabase start

STATUS=$(npx supabase status -o json)
DB_URL=$(jq -r '.DB_URL' <<<"$STATUS")
API_URL=$(jq -r '.API_URL' <<<"$STATUS")
ANON_KEY=$(jq -r '.ANON_KEY' <<<"$STATUS")
SERVICE_KEY=$(jq -r '.SERVICE_ROLE_KEY' <<<"$STATUS")

# schema.sql is not idempotent, so only load it into a virgin database; the
# dated migrations ARE re-runnable and fill any gap schema.sql has (it lags —
# see docs/e2e-ci.md), so apply them every time.
if [ "$(psql "$DB_URL" -tAc "SELECT to_regclass('public.user_profiles') IS NULL")" = "t" ]; then
    echo "Loading schema.sql into fresh database…"
    psql "$DB_URL" -v ON_ERROR_STOP=1 -q -f schema.sql
fi
for m in migrations/*.sql; do
    psql "$DB_URL" -q -f "$m" >/dev/null 2>&1 ||
        echo "warning: migration returned non-zero (already applied?): $m"
done
# schema.sql grants these itself, but only for tables that existed when it
# ran — re-grant after migrations, with the same narrowed set (not ALL).
psql "$DB_URL" -v ON_ERROR_STOP=1 -q <<'SQL'
GRANT USAGE ON SCHEMA public TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO service_role;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO service_role;
NOTIFY pgrst, 'reload schema';
SQL

# Rewrite only the Supabase and driver lines of the env files, preserving everything else
# (API keys, object storage, …). Keep a one-time backup of the pre-local versions.
# set_kv and fill_placeholder_secrets live in scripts/lib/local-secrets.sh so
# scripts/local-secrets.test.sh can exercise them without a stack.
# shellcheck source=lib/local-secrets.sh
. "$ROOT/scripts/lib/local-secrets.sh"

[ -f .env ] || cp .env.example .env
[ -f .env.hosted.bak ] || cp .env .env.hosted.bak
# The template's placeholder secrets are refused at boot (runtimeConfig.ts), so
# a fresh checkout gets the same throwaway values CI uses (.github/workflows/e2e.yml).
# Real values already in .env are left alone; a key missing from an older
# .env is filled rather than aborting the run.
fill_placeholder_secrets .env
set_kv .env SUPABASE_URL "$API_URL"
set_kv .env SUPABASE_PUBLISHABLE_KEY "$ANON_KEY"
set_kv .env SUPABASE_SECRET_KEY "$SERVICE_KEY"
# All of it on that stack. A MIKE_DATABASE_URL in .env or in the shell would have
# the skill sync and the backend write to the database it names; the shell's
# settings win over the file's, so they are set in both.
export DB_DRIVER=supabase AUTH_DRIVER=supabase
set_kv .env DB_DRIVER "$DB_DRIVER"
set_kv .env AUTH_DRIVER "$AUTH_DRIVER"
# The suite fires well over the backend's default 300-requests/15-min general
# cap in one run; once tripped every call 429s and profile/list waits time out.
# Same overrides CI uses — e2e is not testing throttling.
set_kv .env RATE_LIMIT_GENERAL_MAX 100000
set_kv .env RATE_LIMIT_CHAT_MAX 100000
set_kv .env RATE_LIMIT_CHAT_CREATE_MAX 100000
set_kv .env RATE_LIMIT_EXPORT_MAX 100000
set_kv .env RATE_LIMIT_DATA_DELETE_MAX 100000
set_kv .env RATE_LIMIT_UPLOAD_SESSION_MUTATION_MAX 100000
set_kv .env RATE_LIMIT_UPLOAD_SESSION_POLL_MAX 100000
set_kv .env RATE_LIMIT_UPLOAD_SESSION_CREATE_MAX_PER_HOUR 100000

# Object storage. CI gives the suite a RustFS container (.github/workflows/
# e2e.yml); without storage every upload fails. A .env that still carries the
# template's placeholder endpoint gets the same container here. One that
# names real storage, or selects STORAGE_DRIVER, is left alone.
E2E_STORAGE_CONTAINER=mike-e2e-storage
# S3_ENDPOINT_URL is the setting's name; an older .env has R2_ENDPOINT_URL.
e2e_storage_free() {
    secret_unset .env "$1" "https://your-account-id.r2.cloudflarestorage.com" ||
        [ "$(env_value .env "$1")" = "http://localhost:9000" ]
}
if secret_unset .env STORAGE_DRIVER "" &&
    e2e_storage_free S3_ENDPOINT_URL && e2e_storage_free R2_ENDPOINT_URL; then
    if [ -z "$(docker ps -q --filter "name=^${E2E_STORAGE_CONTAINER}$")" ]; then
        docker start "$E2E_STORAGE_CONTAINER" >/dev/null 2>&1 ||
            docker run -d --name "$E2E_STORAGE_CONTAINER" -p 127.0.0.1:9000:9000 \
                -e RUSTFS_VOLUMES=/data \
                -e RUSTFS_ADDRESS=0.0.0.0:9000 \
                -e RUSTFS_CONSOLE_ENABLE=false \
                -e RUSTFS_ACCESS_KEY=rustfsadmin \
                -e RUSTFS_SECRET_KEY=rustfsadmin \
                rustfs/rustfs:latest >/dev/null || {
            echo "Could not start the object-storage container on port 9000." >&2
            echo "Stop whatever holds that port, or point S3_* in backend/.env at your own storage." >&2
            exit 1
        }
    fi
    set_kv .env S3_ENDPOINT_URL "http://localhost:9000"
    set_kv .env S3_ACCESS_KEY_ID rustfsadmin
    set_kv .env S3_SECRET_ACCESS_KEY rustfsadmin
    set_kv .env S3_BUCKET_NAME mike
    # The same bucket CORS policy docker-compose installs: browsers PUT uploads
    # straight to storage.
    node "$ROOT/docker/storage-cors.mjs" |
        S3_ENDPOINT_URL=http://localhost:9000 S3_ACCESS_KEY_ID=rustfsadmin \
            S3_SECRET_ACCESS_KEY=rustfsadmin S3_BUCKET_NAME=mike \
            node scripts/e2e-storage-bucket.mjs
fi

# The skill catalog. Production and CI run this job after the schema is in
# place and before the backend starts; without it no account gets its default
# skills. It reads GitHub, so a machine that is offline or rate-limited keeps
# whatever catalog the database already has and the run goes on.
npx tsx src/jobs/syncSkills.ts ||
    echo "warning: the skill catalog was not synced; specs that expect default skills will fail" >&2

touch "$FRONTEND/.env.local"
[ -f "$FRONTEND/.env.local.hosted.bak" ] || cp "$FRONTEND/.env.local" "$FRONTEND/.env.local.hosted.bak"
set_kv "$FRONTEND/.env.local" API_BASE_URL "http://localhost:3001"

echo "Local stack ready: $API_URL (db: ${DB_URL%%\?*})"

if [ "$SETUP_ONLY" = "1" ]; then
    exit 0
fi

echo "NOTE: kill any backend/frontend dev servers started before this script —"
echo "they hold the old env. playwright.config.ts starts fresh ones if none run."

cd "$ROOT"
npx playwright test "$@"
