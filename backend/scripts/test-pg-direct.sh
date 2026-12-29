#!/usr/bin/env bash
# Compare the two database drivers on a real stack: supabase-js through
# PostgREST, and DB_DRIVER=postgres straight to Postgres.
#
#   npm run test:pg-direct --prefix backend                # every suite
#   npm run test:pg-direct --prefix backend -- -t "embedded"
#
# Starts its own instance of scripts/pg-direct-stack.sh (which lists what that
# needs), on ports from PG_DIRECT_TEST_PORT_BASE (default 27810), and deletes
# it at the end; a stack in .pg-direct is not touched, nor is any other database
# this shell has settings for. After a failure the directory is kept, stopped,
# for its logs. Exits non-zero if a test fails.
set -euo pipefail

BACKEND="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
STACK="$BACKEND/../scripts/pg-direct-stack.sh"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/pg-direct-drivers.XXXXXX")"
export PG_DIRECT_DATA_DIR="$WORK/stack"
export PG_DIRECT_PORT_BASE="${PG_DIRECT_TEST_PORT_BASE:-27810}"

cleanup() {
    local status=$?
    trap - EXIT
    trap '' INT TERM
    if [ -d "$PG_DIRECT_DATA_DIR" ] && ! bash "$STACK" down >/dev/null; then
        echo "Could not stop the stack in $PG_DIRECT_DATA_DIR" >&2
        [ "$status" != 0 ] || status=1
    fi
    if [ "$status" = 0 ]; then rm -rf "$WORK"; else echo "Logs are in $WORK" >&2; fi
    exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

bash "$STACK" up
cd "$BACKEND"
# The suites drop and recreate databases, so they read no name that anything
# else sets, and check that the server has the word written here: a random
# one, in this instance, which nobody else uses.
setting() { sed -n "s/^$2=//p" "$PG_DIRECT_DATA_DIR/$1.env"; }
PG_DIRECT_TEST_OWNER_URL="$(setting owner DATABASE_URL)"
PG_DIRECT_TEST_APP_URL="$(setting stack MIKE_DATABASE_URL)"
PG_DIRECT_TEST_REST_URL="$(setting stack SUPABASE_URL)"
PG_DIRECT_TEST_REST_KEY="$(setting stack SUPABASE_SECRET_KEY)"
PG_DIRECT_TEST_MARKER="$(node -p 'crypto.randomUUID()')"
export PG_DIRECT_TEST_OWNER_URL PG_DIRECT_TEST_APP_URL PG_DIRECT_TEST_REST_URL PG_DIRECT_TEST_REST_KEY PG_DIRECT_TEST_MARKER
node - <<'JS'
const { Client } = require("pg");
const url = new URL(process.env.PG_DIRECT_TEST_OWNER_URL);
url.pathname = "/postgres";
const client = new Client({ connectionString: url.toString() });
(async () => {
  await client.connect();
  await client.query("create table public.pg_direct_test_marker (word text not null)");
  await client.query("insert into public.pg_direct_test_marker values ($1)", [process.env.PG_DIRECT_TEST_MARKER]);
  await client.end();
})();
JS
# One file at a time: they share the instance.
npx vitest run --no-file-parallelism src/lib/db/postgres/__tests__/*.pgdirect.test.ts "$@"
