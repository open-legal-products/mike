#!/usr/bin/env bash
# Give backend/.env the two secrets the backend refuses to start without
# (README quick start, step 2): DOWNLOAD_SIGNING_SECRET and
# USER_API_KEYS_ENCRYPTION_SECRET, each its own `openssl rand -hex 32`, and
# where it says AUTH_DRIVER=builtin, as the template does, AUTH_SESSION_SECRET.
# The compose-root .env, when it exists, also gets the bundled object store's
# own root credentials (STORAGE_ACCESS_KEY and STORAGE_SECRET_KEY) and, where it
# asks for plain Postgres as .env.example does, the passwords of that database's
# logins (the five MIKE_DB_ ones). One from an older install gets its bundled
# Supabase's JWT secret instead, with the anon and service_role keys signed by it
# (SUPABASE_JWT_SECRET, SUPABASE_PUBLISHABLE_KEY and SUPABASE_SECRET_KEY).
# docker-compose.yml refuses to start without either. A file that says
# DB_ACCESS_MODE=user for the Supabase Data API gets SUPABASE_GATE_SECRET.
#
#   npm run setup:secrets              # backend/.env, and .env if present
#   bash scripts/generate-secrets.sh path/to/.env
#
# A Compose install that keeps everything in the compose-root .env and has no
# backend/.env gets the backend's two secrets there, where Compose hands them
# to the backend. Given a path, only that file changes; the storage
# credentials, the Supabase keys and the database passwords are written to it
# only when it is the compose-root .env.
#
# Only a missing, empty or template-placeholder value is replaced, judged by
# the value the backend's dotenv would load, so it is safe to run again: a
# secret that is already set, in any form dotenv reads (`export`, quotes,
# spaces around `=`, CRLF, a later duplicate), is left alone (changing one
# makes stored credentials and download links unreadable, docs/deployment.md).
# Other lines and their order do not change. A file that every user of the
# machine can read is closed to them before anything is written to it, and
# the script stops if it cannot be; the owner's and the group's access stay
# as they were. Values are written to the file and never printed.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=lib/local-secrets.sh
. "$ROOT/scripts/lib/local-secrets.sh"

COMPOSE_ENV="$ROOT/.env"
FILE="${1:-$ROOT/backend/.env}"
if [ $# -eq 0 ] && [ ! -f "$FILE" ] && [ -f "$COMPOSE_ENV" ]; then
    FILE=$COMPOSE_ENV
fi
if [ ! -f "$FILE" ]; then
    echo "$FILE does not exist. Copy the template first: cp backend/.env.example backend/.env" >&2
    exit 1
fi
if ! command -v openssl >/dev/null 2>&1; then
    echo "openssl is required to generate the secrets" >&2
    exit 1
fi
restrict_env_file "$FILE"
generate_secrets "$FILE"
# As the backend reads it: any case, and with spaces around it.
[ "$(env_value "$FILE" AUTH_DRIVER | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')" != builtin ] || generate_auth_session_secret "$FILE"
generate_gate_secret "$FILE"
if [ -f "$COMPOSE_ENV" ] && { [ $# -eq 0 ] || [ "$FILE" -ef "$COMPOSE_ENV" ]; }; then
    restrict_env_file "$COMPOSE_ENV"
    generate_storage_credentials "$COMPOSE_ENV"
    generate_supabase_keys "$COMPOSE_ENV"
    generate_database_passwords "$COMPOSE_ENV"
    [ "$FILE" -ef "$COMPOSE_ENV" ] || generate_gate_secret "$COMPOSE_ENV"
    # Where backend/.env has none, as one from an earlier install, or is not there.
    if ! secret_unset "$COMPOSE_ENV" MIKE_POSTGRES_IMAGE "" && secret_unset "$ROOT/backend/.env" AUTH_SESSION_SECRET ""; then
        generate_auth_session_secret "$COMPOSE_ENV"
    fi
elif [ $# -eq 0 ]; then
    echo "No $COMPOSE_ENV, so nothing was generated for Docker Compose. To run the Compose stack, cp .env.example .env (or touch .env, if this install already has data) and run this again: it will not start without the passwords this makes."
fi
