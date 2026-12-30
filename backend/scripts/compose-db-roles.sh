#!/usr/bin/env bash
# The database logins of a new Compose install, which is on plain Postgres
# (docker-compose.yml). An install on Supabase's image never runs this.
#
#   compose-db-roles.sh         what db-roles does on every start: create the
#                               backend's three logins, or give them the passwords
#                               in .env, and make or update the sign-in's tables
#   compose-db-roles.sh close   what db-init does before the migrations: close
#                               the one for the data, mike_app, if there are any
#                               to run
#   compose-db-roles.sh open    what db-init does last: open it
#
# mike_app has the rights of service_role, and a migration can give that role
# more than mike_app may have. So a new login is closed, and one is open only
# while there is none to run, and what the last ones gave has been taken back. One
# that fails leaves it closed. db-roles does neither: Compose may run it without a
# db-init that follows, to open what it had closed.
#
# Environment: DATABASE_URL (the owner) and PGPASSWORD; without an argument also
# MIKE_DB_APP_PASSWORD, MIKE_DB_AUTH_PASSWORD and MIKE_DB_ACCOUNTS_PASSWORD.
set -euo pipefail

scripts="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

die() {
  printf 'db-roles: %s\n' "$@" >&2
  exit 1
}

# Values go in on stdin; an argument would be visible in the process list.
run_sql() {
  psql "$DATABASE_URL" -q -v ON_ERROR_STOP=1 >/dev/null
}

case "${1:-}" in
  "") ;;
  close)
    # Only "up to date" is a no. Whatever else keeps migrate.sh from saying is no
    # reason to leave the login open.
    if bash "$scripts/migrate.sh" status >/dev/null 2>&1; then exit 0; fi
    run_sql <<'SQL'
set client_min_messages = error;
begin;
alter role mike_app nologin;
revoke service_role from mike_app;
commit;
select pg_terminate_backend(pid, 5000) from pg_stat_activity where usename = 'mike_app';
SQL
    echo "db-roles: the backend's login is closed until the migrations are through"
    exit 0
    ;;
  open)
    run_sql <"$scripts/direct-driver-grants.sql"
    run_sql <<<"begin; grant service_role to mike_app; alter role mike_app login; commit;"
    echo "db-roles: the backend's login is open"
    exit 0
    ;;
  *) die "unknown command: $1" ;;
esac

# While a new volume is being initialised the server answers on its own socket
# only, which is all its health check looks at.
for _ in $(seq 60); do
  if pg_isready -q -d "$DATABASE_URL"; then break; fi
  sleep 1
done
if ! failure="$(psql "$DATABASE_URL" -tAc 'select 1' 2>&1 >/dev/null)"; then
  if [[ "$failure" == *"password authentication failed"* ]]; then
    die "The database does not accept the owner's password." \
      "MIKE_DB_OWNER_PASSWORD must stay the one the database was created with: put that back in .env, or change it in the database as well."
  fi
  die "Could not connect to the database: $failure"
fi

{
  echo '\set auth_driver builtin'
  printf "\\set mike_app_password '%s'\n" "$MIKE_DB_APP_PASSWORD"
  printf "\\set mike_auth_password '%s'\n" "$MIKE_DB_AUTH_PASSWORD"
  printf "\\set mike_accounts_password '%s'\n" "$MIKE_DB_ACCOUNTS_PASSWORD"
  # Only where requests act as their user (DB_ACCESS_MODE=user).
  if [ -n "${MIKE_DB_USER_PASSWORD:-}" ]; then
    printf "\\set mike_user_password '%s'\n" "$MIKE_DB_USER_PASSWORD"
    case "${MIKE_DB_USER_CONNECTION_LIMIT:-}" in
      "") ;;
      *[!0-9]*) die "MIKE_DB_USER_CONNECTION_LIMIT must be a whole number: how many connections mike_user may hold at once" ;;
      *) printf "\\set mike_user_connection_limit '%s'\n" "$MIKE_DB_USER_CONNECTION_LIMIT" ;;
    esac
  fi
  echo '\set mike_app_opens_later 1'
  cat "$scripts/plain-postgres-prelude.sql"
} | run_sql
run_sql <"$scripts/builtin-auth.sql"
echo "db-roles: the backend's logins and the sign-in's tables are ready"
