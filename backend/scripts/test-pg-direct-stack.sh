#!/usr/bin/env bash
# Run every database-backed suite on both database drivers, and on both
# sign-ins: supabase-js through PostgREST, then DB_DRIVER=postgres on a stack
# that has no PostgREST, then AUTH_DRIVER=builtin on one that is Postgres alone.
#
#   npm run test:pg-direct:stack --prefix backend
#
# On each of the three:
#   *.supabase.test.ts   the suites test-stack.sh and the stack-tests workflow
#                        run, and the opt-in playbook crash recovery
#   authContract         how people sign in, stay signed in and are signed out:
#                        the same expectations of GoTrue and the built-in one
# On the last, what only the built-in sign-in promises (*.pgdirect.test.ts in
# src/lib/auth).
# Once, because they talk to Postgres through psql and use no driver:
#   the SQL and concurrency scripts of the schema-drift workflow
#   *.postgres.test.ts   written for `docker exec`; a stand-in runs psql here
#
# Starts its own instance of scripts/pg-direct-stack.sh on ports from
# PG_DIRECT_TEST_PORT_BASE (default 29810) and deletes it at the end; after a
# failure the directory is kept, stopped, for its logs. Exits non-zero if any
# test fails, or is skipped that should have run.
set -euo pipefail

BACKEND="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
STACK="$BACKEND/../scripts/pg-direct-stack.sh"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/pg-direct-suites.XXXXXX")"
export PG_DIRECT_DATA_DIR="$WORK/stack"
export PG_DIRECT_PORT_BASE="${PG_DIRECT_TEST_PORT_BASE:-29810}"
export SENTRY_DISABLED=true
FAILED=0
# What names another database in this shell: these win over the stack's own URL.
unset MIKE_TEST_POSTGRES_CONTAINER MIKE_TEST_POSTGRES_DATABASE
for name in ${!PG@}; do
    case "$name" in PG_DIRECT_*) ;; *) unset "$name" ;; esac
done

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

PSQL="${PG_DIRECT_PSQL:-$(command -v psql || true)}"
for dir in /opt/homebrew/opt/libpq/bin /usr/local/opt/libpq/bin; do
    [ -n "$PSQL" ] || [ ! -x "$dir/psql" ] || PSQL="$dir/psql"
done
[ -n "$PSQL" ] || { echo "psql is required" >&2; exit 1; }
PATH="$(dirname "$PSQL"):$PATH"

load_settings() { set -a; . "$PG_DIRECT_DATA_DIR/stack.env"; . "$PG_DIRECT_DATA_DIR/owner.env"; set +a; }

# rest_status: what the gateway answers for PostgREST; 502 when there is none.
rest_status() {
    printf 'header = "apikey: %s"\n' "$SUPABASE_SECRET_KEY" |
        curl -s --noproxy '*' -m 5 -K - -o /dev/null -w '%{http_code}' "$SUPABASE_URL/rest/v1/"
}
# only_postgres: nothing on the ports GoTrue, PostgREST and the gateway take.
only_postgres() {
    local n
    for n in 1 2 3; do ! (exec 3<>"/dev/tcp/127.0.0.1/$((PG_DIRECT_PORT_BASE + n))") 2>/dev/null || return 1; done
}
without_postgrest() {
    [ "$(rest_status)" = 502 ] && ! (exec 3<>"/dev/tcp/127.0.0.1/$((PG_DIRECT_PORT_BASE + 2))") 2>/dev/null
}

# suites <label> <test files...>: run them, then print each file's result.
RUN=0
suites() {
    local label=$1 report exited=0
    RUN=$((RUN + 1))
    report="$WORK/$RUN-$label.json"
    shift
    # One file at a time: they share the database.
    (cd "$BACKEND" && npx vitest run --no-file-parallelism --reporter=json --outputFile="$report" "$@") \
        >"$report.log" 2>&1 || exited=$?
    node - "$label" "$report" "$exited" <<'JS' || { FAILED=1; tail -n 40 "$report.log" >&2; }
const [label, file, exited] = process.argv.slice(2);
const report = JSON.parse(require("node:fs").readFileSync(file, "utf8"));
let failed = report.testResults.length === 0;
report.testResults.sort((a, b) => a.name.localeCompare(b.name));
for (const { name, assertionResults, message } of report.testResults) {
  const count = (status) => assertionResults.filter((test) => test.status === status).length;
  const [passed, wrong] = [count("passed"), count("failed")];
  // The recovery suite runs its other test in the child processes it starts.
  const skipped = assertionResults.length - passed - wrong;
  const allowed = name.includes("playbookRecovery") ? 1 : 0;
  const ok = wrong === 0 && passed > 0 && skipped === allowed && !message;
  failed ||= !ok;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label.padEnd(9)} ${name.split("/src/")[1]} (${passed} passed, ${wrong} failed, ${skipped - allowed} skipped)`);
  for (const test of assertionResults) if (test.status === "failed") console.log(`         ${test.fullName}\n         ${test.failureMessages[0]?.split("\n")[0]}`);
}
// An error outside every test, for one.
if (exited !== "0" && !failed) console.log(`  FAIL ${label.padEnd(9)} vitest exited ${exited}, though no test in its report failed`);
process.exit(failed || exited !== "0" ? 1 : 0);
JS
}

# The suites of DB_ACCESS_MODE=user reach the database as signed-in users,
# through PostgREST and past its request gate. They run where that mode does:
# on the supabase driver, with Supabase Auth.
as_user_suite() { grep -q -e 'helpers/rlsStack' -e 'SUPABASE_TEST_GATE_SECRET' "$1"; }
register_gate_key() {
    SUPABASE_TEST_GATE_SECRET="$(node -p 'crypto.randomBytes(32).toString("hex")')"
    export SUPABASE_TEST_GATE_SECRET
    "$PSQL" "$SUPABASE_TEST_DB_URL" -X -q --set ON_ERROR_STOP=1 >/dev/null <<'SQL'
\set gate `printenv SUPABASE_TEST_GATE_SECRET`
select authz.register_gate_key(:'gate', 'stack-tests');
SQL
}

driver_suites() {
    local file others=() left_out=0
    for file in src/__tests__/integration/*.supabase.test.ts; do
        case "$file" in */dbJobs.*) continue ;; esac
        if [ "$1" != supabase ] && as_user_suite "$file"; then left_out=$((left_out + 1)); continue; fi
        others+=("$file")
    done
    if [ "$1" = supabase ]; then register_gate_key; else
        echo "  --   $1: $left_out suites of DB_ACCESS_MODE=user left out, which is for the supabase driver with Supabase Auth"
    fi
    # Alone and first: it claims the ten oldest due jobs and looks for its own
    # among them, and the other suites leave more than ten behind.
    suites "$1" src/__tests__/integration/dbJobs.supabase.test.ts
    suites "$1" "${others[@]}"
    PLAYBOOK_REAL_REVIEW=1 PLAYBOOK_NATIVE_EVIDENCE_DIR="$WORK/$1-playbooks" \
        suites "$1" src/modules/playbooks/__tests__/playbookRecovery.supabase.test.ts
    suites "$1" src/lib/auth/__tests__/authContract.supabase.test.ts
}

cd "$BACKEND"
bash "$STACK" up
load_settings

# First: some of them count rows, so they want a database nothing else has used.
echo "Scripts and suites that use psql, no driver"
script() {
    local name=$1 log="$WORK/scripts.log"
    shift
    if "$@" >"$log" 2>&1; then echo "  ok   $name"; else
        echo "  FAIL $name"
        tail -n 20 "$log" >&2
        FAILED=1
    fi
}
for file in scripts/test-document-lifecycle.sql scripts/test-playbook-lifecycle.sql \
    scripts/test-playbook-review-publication.sql src/modules/documents/__tests__/documents.textSearch.sql \
    src/modules/chat/__tests__/chat.overview.repro.sql src/modules/chat/__tests__/chat.overview.sql \
    src/__tests__/sql/performance.*.sql; do
    script "$file" "$PSQL" "$SUPABASE_TEST_DB_URL" -X --set ON_ERROR_STOP=1 -f "$file"
done
for file in scripts/test-document-lifecycle-concurrency.mjs scripts/test-org-departure-locks.mjs; do
    script "$file" node "$file"
done

# `docker exec [-i] <container> psql ...` becomes `psql ...` on this stack, in
# UTC like the Postgres image, and in the directory of the one script that
# includes a migration by a relative path.
mkdir -p "$WORK/bin"
cat >"$WORK/bin/docker" <<SH
#!/usr/bin/env bash
[ "\$1" = exec ] || { echo "this stand-in only runs exec" >&2; exit 1; }
shift
[ "\$1" != -i ] || shift
shift
cd "$BACKEND/src/modules/documents/__tests__"
PGTZ=UTC exec "\$@"
SH
chmod +x "$WORK/bin/docker"
(
    owner() { node -p 'const u = new URL(process.env.DATABASE_URL); decodeURIComponent(u[process.argv[1]])' "$1"; }
    export PATH="$WORK/bin:$PATH" MIKE_TEST_POSTGRES_CONTAINER=pg-direct
    PGHOST="$(owner hostname)" PGPORT="$(owner port)" PGPASSWORD="$(owner password)"
    export PGHOST PGPORT PGPASSWORD
    suites psql $(cd "$BACKEND" && find src -name '*.postgres.test.ts' | sort)
    exit "$FAILED"
) || FAILED=1

echo "Suites on the supabase driver"
DB_DRIVER=supabase driver_suites supabase

echo "Suites on the postgres driver, on a new stack without PostgREST"
bash "$STACK" reset >/dev/null
bash "$STACK" up --no-rest
load_settings
without_postgrest || { echo "PostgREST still answers" >&2; exit 1; }
DB_DRIVER=postgres driver_suites postgres
without_postgrest || { echo "PostgREST came back during the run" >&2; exit 1; }
echo "  ok   /rest/v1 answered 502 before and after, and nothing listened on PostgREST's port"

echo "Suites with the built-in sign-in, on a new stack that is Postgres alone"
bash "$STACK" reset >/dev/null
bash "$STACK" up --builtin-auth
unset SUPABASE_URL SUPABASE_SECRET_KEY SUPABASE_PUBLISHABLE_KEY
load_settings
only_postgres || { echo "Something listens on a port of GoTrue, PostgREST or the gateway" >&2; exit 1; }
driver_suites builtin
suites builtin src/lib/auth/builtin/__tests__/*.pgdirect.test.ts
only_postgres || { echo "GoTrue, PostgREST or the gateway came up during the run" >&2; exit 1; }
echo "  ok   nothing listened on the ports of GoTrue, PostgREST and the gateway, before or after"

exit "$FAILED"
