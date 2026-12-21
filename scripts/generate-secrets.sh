#!/usr/bin/env bash
# Give backend/.env the two secrets the backend refuses to start without
# (README quick start, step 2): DOWNLOAD_SIGNING_SECRET and
# USER_API_KEYS_ENCRYPTION_SECRET, each its own `openssl rand -hex 32`. The
# compose-root .env, when it exists, also gets the bundled object store's
# own root credentials (STORAGE_ACCESS_KEY and STORAGE_SECRET_KEY), and the
# bundled Supabase's own JWT secret with the anon and service_role keys
# signed by it (SUPABASE_JWT_SECRET, SUPABASE_PUBLISHABLE_KEY and
# SUPABASE_SECRET_KEY), which docker-compose.yml refuses to start without.
#
#   npm run setup:secrets              # backend/.env, and .env if present
#   bash scripts/generate-secrets.sh path/to/.env
#
# Given a path, only that file changes; the storage credentials and the
# Supabase keys are written to it only when it is the compose-root .env.
#
# Only a missing, empty or template-placeholder value is replaced, judged by
# the value the backend's dotenv would load, so it is safe to run again: a
# secret that is already set, in any form dotenv reads (`export`, quotes,
# spaces around `=`, CRLF, a later duplicate), is left alone (changing one
# makes stored credentials and download links unreadable, docs/deployment.md).
# Other lines, their order and the file's permissions do not change. Values
# are written to the file and never printed.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=lib/local-secrets.sh
. "$ROOT/scripts/lib/local-secrets.sh"

FILE="${1:-$ROOT/backend/.env}"
if [ ! -f "$FILE" ]; then
    echo "$FILE does not exist. Copy the template first: cp backend/.env.example backend/.env" >&2
    exit 1
fi
if ! command -v openssl >/dev/null 2>&1; then
    echo "openssl is required to generate the secrets" >&2
    exit 1
fi
generate_secrets "$FILE"
if [ -f "$ROOT/.env" ] && { [ $# -eq 0 ] || [ "$FILE" -ef "$ROOT/.env" ]; }; then
    generate_storage_credentials "$ROOT/.env"
    generate_supabase_keys "$ROOT/.env"
fi
