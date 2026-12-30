#!/usr/bin/env bash
# Apply backend/migrations/ to an existing database, recording each file in
# the public.schema_migrations ledger so the database itself knows which
# migrations it has run.
#
# Usage:
#   DATABASE_URL=postgres://... backend/scripts/migrate.sh <command>
#
# Commands:
#   status          List pending migrations. Exits 0 when the database is up
#                   to date and 2 when files are pending.
#   up              Apply every pending migration in filename order, stopping
#                   at the first failure. Each file runs in one transaction
#                   with its ledger row, unless it cannot (see
#                   runs_in_transaction below).
#   baseline FILE   Record FILE and every migration that sorts before it as
#                   applied, without running them. Run once to adopt the
#                   ledger on a deployment upgraded by hand: FILE is the last
#                   migration it applied. Creates the ledger table if needed.
#   mark FILE       Record one migration as applied without running it, for
#                   a file applied by hand (for example in the SQL editor).
#   gate            Register SUPABASE_GATE_SECRET with the database's request
#                   gate (authz.register_gate_key). `up` does this too when
#                   the variable is set. With GATE_ROTATE=1, every other
#                   registered gate key is removed afterwards.
#   jwt-secret      Register SUPABASE_JWT_SECRET, the secret Supabase Auth
#                   signs access tokens with, so that the database can verify
#                   a token on a direct connection (DB_ACCESS_MODE=user with
#                   DB_DRIVER=postgres and Supabase Auth). It replaces any
#                   other, unless JWT_SECRET_KEEP_OTHERS=1. The database
#                   keeps the secret itself, readable by its owner only.
#   session-secret  Register AUTH_SESSION_SECRET, the secret the built-in
#                   sign-in seals session tokens with, so that the database
#                   can find a session from its token on a direct connection
#                   (DB_ACCESS_MODE=user with DB_DRIVER=postgres and
#                   AUTH_DRIVER=builtin), and AUTH_SESSION_MAX_DAYS beside
#                   it (30 when unset, as the backend takes it): the database
#                   finds no session older than that, whatever it is told. Run
#                   it again whenever either changes. The database keeps the
#                   secret itself, readable by its owner only.
#
# Environment:
#   DATABASE_URL    Connection string for a role that owns the public schema
#                   (on Supabase, the `postgres` direct or session-pooler URL).
#   MIGRATIONS_DIR  Defaults to backend/migrations beside this script.
#   MIGRATE_LOCK_WAIT  Seconds to wait for another run's lock before giving
#                   up (default 900).
#   SUPABASE_GATE_SECRET  The backend's gate secret (DB_ACCESS_MODE=user). Only
#                   its SHA-256 is stored. Optional.
#   SUPABASE_JWT_SECRET  For `jwt-secret` only.
#   AUTH_SESSION_SECRET  For `session-secret` only.
#   AUTH_SESSION_MAX_DAYS  For `session-secret` only. Optional.
#
# Fresh installs do not need this script: schema.sql creates the ledger with
# every migration it already contains recorded. Runs against one database
# queue on an advisory lock, so a second `up` waits for the first and then
# skips what it applied. Needs bash 3.2+ and psql 10+.
set -euo pipefail

# The migration that creates the ledger. `baseline` applies it (idempotent)
# when the table does not exist yet.
LEDGER_MIGRATION="20261009_03_schema_migrations.sql"

# Session-level advisory lock taken by every command that writes the ledger.
# It is released when psql disconnects, including when a migration fails or
# the script is killed. Needs a session (not a transaction-pooler) connection.
# The key is an arbitrary constant below 2^32, so pg_locks shows it as
# classid 0, objid LOCK_KEY.
LOCK_KEY=2026100803
MIGRATE_LOCK_WAIT="${MIGRATE_LOCK_WAIT:-900}"

# Names this script's sessions in pg_stat_activity, so a run that has to wait
# can say who holds the lock.
export PGAPPNAME="${PGAPPNAME:-migrate.sh}"

script_dir="$(cd "$(dirname "$0")" && pwd)"
MIGRATIONS_DIR="${MIGRATIONS_DIR:-$script_dir/../migrations}"

usage() {
  sed -n '6,41p' "$0" | sed 's/^# \{0,1\}//'
}

die() {
  echo "migrate: $*" >&2
  exit 1
}

warn() {
  echo "migrate: warning: $*" >&2
}

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

psql_db() {
  psql -d "$DATABASE_URL" -X -q -v ON_ERROR_STOP=1 "$@"
}

query() {
  psql_db -At -F '|' "$@"
}

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | cut -d' ' -f1
  else
    openssl dgst -sha256 -r "$1" | cut -d' ' -f1
  fi
}

# Every migration file, in the order they are applied: byte order, so every
# comparison below runs under LC_ALL=C too (but only that command, since the
# locale also sets psql's client encoding). Names are restricted
# to a safe character set so they can be written into SQL literals and the
# '|'-separated ledger listing without escaping.
list_files() {
  local path name
  for path in "$MIGRATIONS_DIR"/*.sql; do
    [ -f "$path" ] || continue
    name="${path##*/}"
    case "$name" in
      *[!A-Za-z0-9_.-]*) die "unexpected characters in migration filename: $name" ;;
    esac
    echo "$name"
  done | LC_ALL=C sort
}

ledger_exists() {
  local exists
  exists="$(query -c "select to_regclass('public.schema_migrations') is not null")" ||
    die "could not query the database at DATABASE_URL"
  [ "$exists" = "t" ]
}

require_ledger() {
  ledger_exists && return 0
  die "public.schema_migrations does not exist yet. Record what this database
has already applied first:

  $0 baseline <last migration file this database applied>

See \"Database setup\" in docs/deployment.md."
}

# Writes $tmp/files (directory), $tmp/ledger (filename|checksum rows),
# $tmp/applied (ledger filenames) and $tmp/pending (files not in the ledger),
# and warns about ledger rows that no longer match the directory.
load_state() {
  list_files > "$tmp/files"
  query -c "select filename, coalesce(checksum, '') from public.schema_migrations order by filename" > "$tmp/ledger"
  cut -d'|' -f1 "$tmp/ledger" > "$tmp/applied"
  grep -Fvx -f "$tmp/applied" "$tmp/files" > "$tmp/pending" || true

  local name checksum
  while IFS='|' read -r name checksum; do
    if [ ! -f "$MIGRATIONS_DIR/$name" ]; then
      warn "$name is recorded as applied but is not in $MIGRATIONS_DIR (renamed or removed?)"
    elif [ -n "$checksum" ] && [ "$checksum" != "$(sha256 "$MIGRATIONS_DIR/$name")" ]; then
      warn "$name has changed since it was applied"
    fi
  done < "$tmp/ledger"
}

check_file_arg() {
  [ -n "${1:-}" ] || die "missing migration filename (see --help)"
  case "$1" in
    */*) die "pass a filename, not a path: ${1##*/}" ;;
  esac
  # Not `list_files | grep -q`: grep exits at the first match, and under
  # pipefail a list_files still writing then fails the pipeline.
  list_files > "$tmp/files"
  grep -Fqx -- "$1" "$tmp/files" || die "no migration named $1 in $MIGRATIONS_DIR"
}

# Prints psql commands that take the migration lock, or, when another run
# holds it, create $tmp/busy and quit. Waiting is done by retrying from bash
# instead of in pg_advisory_lock(): a session blocked there holds a snapshot,
# and CREATE INDEX CONCURRENTLY in the run holding the lock waits for every
# snapshot in the database to finish, so the two would deadlock.
lock_sql() {
  cat <<SQL
select pg_try_advisory_lock($LOCK_KEY) as migrate_locked \gset
\if :migrate_locked
\else
\! touch '$tmp/busy'
\q
\endif
SQL
}

# Describes the session holding the lock, best effort: without
# pg_read_all_stats another role's application_name reads as null.
lock_holder() {
  query -c "select format('pid %s, %s, connected %s', l.pid,
      coalesce(nullif(a.application_name, ''), 'unnamed'),
      date_trunc('second', a.backend_start))
    from pg_locks l left join pg_stat_activity a on a.pid = l.pid
    where l.locktype = 'advisory' and l.granted
      and l.classid = 0 and l.objid = $LOCK_KEY and l.objsubid = 1" 2>/dev/null || true
}

# Runs psql commands from stdin in one session that holds the lock, from the
# migrations directory so \i takes a bare (character-checked) filename.
# Retries every 2 seconds while another run holds the lock, for at most
# MIGRATE_LOCK_WAIT seconds.
run_locked() {
  { lock_sql; cat; } > "$tmp/script.sql"
  local started=$SECONDS said_waiting=false holder
  while :; do
    rm -f "$tmp/busy"
    (cd "$MIGRATIONS_DIR" && psql_db -f "$tmp/script.sql") || return 1
    [ -e "$tmp/busy" ] || return 0
    holder="$(lock_holder)"
    if ! $said_waiting; then
      echo "migrate: another run holds the migration lock (${holder:-holder not visible}); waiting up to ${MIGRATE_LOCK_WAIT}s"
      said_waiting=true
    fi
    if [ $((SECONDS - started)) -ge "$MIGRATE_LOCK_WAIT" ]; then
      die "gave up after ${MIGRATE_LOCK_WAIT}s waiting for the migration lock (${holder:-holder not visible}); set MIGRATE_LOCK_WAIT to wait longer"
    fi
    sleep 2
  done
}

# Prints an insert recording the filenames listed in $1 (one per line)
# without a checksum.
record_unrun_sql() {
  local values
  values="$(sed "s/.*/('&')/" "$1" | paste -sd, -)"
  [ -n "$values" ] || return 0
  echo "insert into public.schema_migrations (filename)
  values $values on conflict (filename) do nothing;"
}

# Whether migration file $1 opts out of the transaction with a line reading
# exactly `-- migrate:no-transaction`.
has_no_transaction_marker() {
  grep -Eq '^-- migrate:no-transaction[[:space:]]*$' "$1"
}

# Whether migration file $1 runs inside one transaction with its ledger row,
# so a failure leaves nothing half applied. Files run without one when they
# carry the marker, manage their own transaction (a statement starting a line
# with begin, commit, rollback, abort or start transaction, in any form such
# as `begin isolation level ...;` or `commit and chain;`), or use
# CONCURRENTLY, which PostgreSQL refuses inside a transaction block. The last
# two are detected so that shipped migrations, which must not be edited, need
# no marker. `end;` is not matched: it closes every plpgsql body. A false
# match only means running unwrapped, as every file did before this check.
runs_in_transaction() {
  ! has_no_transaction_marker "$1" &&
    ! grep -Eiq \
      -e '^[[:space:]]*(begin|commit|rollback|abort|start[[:space:]]+transaction)([[:space:]][^;]*)?;' \
      -e 'concurrently' \
      "$1"
}

cmd_status() {
  require_ledger
  load_state
  local pending
  pending="$(wc -l < "$tmp/pending" | tr -d ' ')"
  echo "$(wc -l < "$tmp/applied" | tr -d ' ') recorded, $pending pending"
  sed 's/^/  pending: /' "$tmp/pending"
  [ "$pending" -eq 0 ] || exit 2
}

cmd_up() {
  require_ledger
  load_state
  if [ ! -s "$tmp/pending" ]; then
    echo "Up to date."
    register_gate_key
    return 0
  fi

  # Only rows this script applied (they carry a checksum) count: a baseline
  # or mark legitimately records files ahead of ones still pending.
  local newest_applied name path begin commit note
  newest_applied="$(awk -F'|' '$2 != "" { name = $1 } END { print name }' "$tmp/ledger")"
  if [ -n "$newest_applied" ]; then
    LC_ALL=C awk -v newest="$newest_applied" '$0 < newest' "$tmp/pending" |
      while read -r name; do
        warn "$name sorts before $newest_applied, which is already applied (merged out of order?)"
      done
  fi

  # The pending list was read before taking the lock, so each file is checked
  # against the ledger again under it: a run that waited skips whatever the
  # run it waited for applied. ON_ERROR_STOP ends the session at the first
  # failure, rolling back that file's transaction (if it has one) and
  # releasing the lock. The role is reset before the ledger insert, which
  # must run as the connecting user even if the file switched role. Files
  # share the session, so after each one it is put back as a new connection
  # would find it: settings, temp tables, prepared statements and LISTENs.
  # (DISCARD ALL would do it in one statement but also releases the lock.)
  while read -r name; do
    path="$MIGRATIONS_DIR/$name"
    if runs_in_transaction "$path"; then
      begin="begin;" commit="commit;" note=""
    else
      begin="" commit="" note=" (no transaction)"
    fi
    cat <<SQL
select exists (select 1 from public.schema_migrations where filename = '$name') as migrate_done \gset
\if :migrate_done
\echo 'Skipping $name: another run applied it'
\else
\echo 'Applying $name$note'
$begin
\i $name
reset session authorization; reset role;
insert into public.schema_migrations (filename, checksum)
  values ('$name', '$(sha256 "$path")')
  on conflict (filename) do nothing;
$commit
reset all; discard temp; deallocate all; unlisten *;
\endif
SQL
  done < "$tmp/pending" > "$tmp/up.sql"

  if ! run_locked < "$tmp/up.sql"; then
    list_files > "$tmp/files"
    query -c "select filename from public.schema_migrations" > "$tmp/applied" ||
      die "the database connection failed; run status to see what is still pending"
    name="$(grep -Fvx -f "$tmp/applied" "$tmp/files" | head -n 1 || true)"
    die "${name:-a migration} failed; it and every later migration are still pending"
  fi
  echo "Up to date."
  register_gate_key
}

# Store the hash of SUPABASE_GATE_SECRET so the request gate accepts the
# backend's user-mode requests. The secret is read by psql from the
# environment, never placed on a command line. A no-op when the variable is
# unset or the database predates the gate.
register_gate_key() {
  [ -n "${SUPABASE_GATE_SECRET:-}" ] || return 0
  if [ "$(query -c "select to_regprocedure('authz.register_gate_key(text,text)') is not null")" != "t" ]; then
    warn "SUPABASE_GATE_SECRET is set but this database has no request gate yet; nothing registered"
    return 0
  fi
  psql_db > /dev/null <<'SQL' || die "could not register the gate key (it must be at least 32 characters)"
\set gate `printenv SUPABASE_GATE_SECRET`
select authz.register_gate_key(:'gate');
SQL
  if [ "${GATE_ROTATE:-}" = "1" ]; then
    psql_db > /dev/null <<'SQL' || die "could not remove the old gate keys"
\set gate `printenv SUPABASE_GATE_SECRET`
select authz.revoke_gate_keys(:'gate');
SQL
    echo "Gate key registered; other gate keys removed."
  else
    echo "Gate key registered."
  fi
}

# Give the database the secret Supabase Auth signs access tokens with, so that
# it can verify one itself on a direct connection (authz.verified_jwt).
cmd_jwt_secret() {
  [ -n "${SUPABASE_JWT_SECRET:-}" ] || die "SUPABASE_JWT_SECRET is not set"
  if [ "$(query -c "select to_regprocedure('authz.register_jwt_secret(text,boolean)') is not null")" != "t" ]; then
    die "this database cannot verify tokens yet; run up first"
  fi
  psql_db > /dev/null <<'SQL' || die "could not register the JWT secret (it must be at least 32 characters)"
\set secret `printenv SUPABASE_JWT_SECRET`
\set keep `[ "${JWT_SECRET_KEEP_OTHERS:-}" = 1 ] && echo true || echo false`
select authz.register_jwt_secret(:'secret', :'keep'::boolean);
SQL
  if [ "${JWT_SECRET_KEEP_OTHERS:-}" = "1" ]; then
    echo "JWT secret registered; earlier ones kept."
  else
    echo "JWT secret registered; any other removed."
  fi
}

cmd_session_secret() {
  [ -n "${AUTH_SESSION_SECRET:-}" ] || die "AUTH_SESSION_SECRET is not set"
  if [ "$(query -c "select to_regprocedure('authz.register_session_secret(text)') is not null")" != "t" ]; then
    die "this database cannot verify session tokens yet; run up first"
  fi
  local days="${AUTH_SESSION_MAX_DAYS:-}"
  days="${days//[[:space:]]/}"
  [ -n "$days" ] || days=30
  case "$days" in
    *[!0-9]*) die "AUTH_SESSION_MAX_DAYS must be a number of days from 1 to 9999" ;;
  esac
  if [ "$(query -c "select to_regprocedure('authz.set_session_max_days(integer)') is not null")" != "t" ]; then
    die "this database cannot keep the longest a session lasts yet; run up first"
  fi
  psql_db > /dev/null <<'SQL' || die "could not register the session secret (it must be at least 32 characters)"
\set secret `printenv AUTH_SESSION_SECRET`
select authz.register_session_secret(:'secret');
SQL
  psql_db -v days="$days" > /dev/null <<'SQL' || die "could not register AUTH_SESSION_MAX_DAYS (it must be from 1 to 9999)"
select authz.set_session_max_days(:'days'::integer);
SQL
  echo "Session secret registered; sessions last $days days at most."
}

cmd_gate() {
  [ -n "${SUPABASE_GATE_SECRET:-}" ] || die "SUPABASE_GATE_SECRET is not set"
  register_gate_key
}

cmd_baseline() {
  check_file_arg "${1:-}"
  list_files | LC_ALL=C awk -v last="$1" '$0 <= last' > "$tmp/baseline"
  {
    echo "select to_regclass('public.schema_migrations') is null as migrate_no_ledger \gset"
    echo "\if :migrate_no_ledger"
    echo "\echo 'Creating public.schema_migrations'"
    echo "\i $LEDGER_MIGRATION"
    echo "\endif"
    record_unrun_sql "$tmp/baseline"
  } | run_locked || die "baseline failed; nothing was recorded"
  echo "Recorded $(wc -l < "$tmp/baseline" | tr -d ' ') migration(s) up to $1 as applied (not run)."
}

cmd_mark() {
  check_file_arg "${1:-}"
  require_ledger
  echo "$1" > "$tmp/mark"
  record_unrun_sql "$tmp/mark" | run_locked || die "mark failed; nothing was recorded"
  echo "Recorded $1 as applied (not run)."
}

main() {
  case "${1:-}" in
    -h | --help | help) usage; exit 0 ;;
    status | up | baseline | mark | gate) ;;
    jwt-secret) set -- jwt_secret "${@:2}" ;;
    session-secret) set -- session_secret "${@:2}" ;;
    "") usage >&2; exit 1 ;;
    *) die "unknown command: $1 (see --help)" ;;
  esac

  [ -n "${DATABASE_URL:-}" ] || die "DATABASE_URL is not set"
  # Supabase's transaction pooler hands each statement to any server
  # connection, so a session lock taken through it outlives this script.
  case "$DATABASE_URL" in
    *:6543/* | *:6543 | *:6543\?*)
      die "DATABASE_URL uses port 6543, Supabase's transaction pooler; use the direct or session-pooler (5432) connection string" ;;
  esac
  case "$MIGRATE_LOCK_WAIT" in
    '' | *[!0-9]*) die "MIGRATE_LOCK_WAIT must be a whole number of seconds" ;;
  esac
  [ -d "$MIGRATIONS_DIR" ] || die "no migrations directory at $MIGRATIONS_DIR"
  MIGRATIONS_DIR="$(cd "$MIGRATIONS_DIR" && pwd)"
  command -v psql >/dev/null 2>&1 || die "psql is not installed"

  local command="$1"
  shift
  "cmd_$command" "$@"
}

# Sourcing the script (as its tests do) defines the functions without running.
if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  main "$@"
fi
