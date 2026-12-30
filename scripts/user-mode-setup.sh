#!/usr/bin/env bash
# What DB_ACCESS_MODE=user needs done once outside the backend, for an install
# that is not on Docker Compose (which does this itself, with MIKE_USER_MODE):
# the registrations the database's owner makes, chosen from the settings in
# the backend's env file (docs/deployment.md, "Acting as the signed-in user").
#
#   DATABASE_URL=postgres://<owner>@host:5432/db bash scripts/user-mode-setup.sh [backend/.env]
#
#   Through Supabase (the Data API)        makes SUPABASE_GATE_SECRET in the file
#                                          if it has none, and registers it
#   Direct, built-in sign-in               creates the login requests act on
#                                          (mike_user) and writes
#                                          MIKE_USER_DATABASE_URL to the file, if
#                                          it has none; registers
#                                          AUTH_SESSION_SECRET and
#                                          AUTH_SESSION_MAX_DAYS
#   Direct, Supabase Auth                  registers SUPABASE_JWT_SECRET, GoTrue's
#                                          signing secret: give it in the shell
#
# Safe to run again; run it again when one of those values changes. To replace
# a secret without an outage, GATE_ROTATE=1 and JWT_SECRET_KEEP_OTHERS=1 are
# passed on to backend/scripts/migrate.sh, which says what they do. Values are
# handed to it in its environment and never printed.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=lib/local-secrets.sh
. "$ROOT/scripts/lib/local-secrets.sh"

FILE="${1:-$ROOT/backend/.env}"
MIGRATE_SH="${MIGRATE_SH:-$ROOT/backend/scripts/migrate.sh}"

die() {
    printf 'user-mode-setup: %s\n' "$@" >&2
    exit 1
}
setting() { env_value "$FILE" "$1" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]'; }
is_set() { ! secret_unset "$FILE" "$1" ""; }

[ -f "$FILE" ] || die "$FILE does not exist. Give the backend's env file as the argument."
[ -n "${DATABASE_URL:-}" ] || die "DATABASE_URL is not set: the connection of the database's owner, as for backend/scripts/migrate.sh."
[ "$(setting DB_ACCESS_MODE)" = user ] || die "$FILE does not say DB_ACCESS_MODE=user. Set it there first: this script registers what that mode needs."

# As the backend chooses its driver (backend/src/lib/db/driver.ts).
case "$(setting DB_DRIVER)" in
    postgres) direct=1 ;;
    supabase) direct= ;;
    "") if is_set MIKE_DATABASE_URL || is_set MIKE_USER_DATABASE_URL; then direct=1; else direct=; fi ;;
    *) die "DB_DRIVER in $FILE must be postgres or supabase, or left out." ;;
esac

if [ -z "$direct" ]; then
    command -v openssl >/dev/null 2>&1 || die "openssl is required to generate SUPABASE_GATE_SECRET"
    restrict_env_file "$FILE"
    generate_gate_secret "$FILE"
    SUPABASE_GATE_SECRET="$(env_value "$FILE" SUPABASE_GATE_SECRET)" bash "$MIGRATE_SH" gate
    echo "Done: the Data API now accepts requests that carry this file's SUPABASE_GATE_SECRET. Restart the backend with this file."
    exit 0
fi

# The login is made by the prelude, which sets every login's password: it is
# given the ones the file's URLs hold, each proven first by logging in with it,
# so that running it changes none of them.
create_user_login() {
    local prelude="$ROOT/backend/scripts/plain-postgres-prelude.sql" parsed name password bare user_url
    command -v node >/dev/null 2>&1 && command -v psql >/dev/null 2>&1 && command -v openssl >/dev/null 2>&1 ||
        die "node, psql and openssl are required to create the login requests act on"
    parsed=$(APP=$(env_value "$FILE" MIKE_DATABASE_URL) AUTH=$(env_value "$FILE" MIKE_AUTH_DATABASE_URL) \
        ACCOUNTS=$(env_value "$FILE" MIKE_ACCOUNTS_DATABASE_URL) NEW=$(openssl rand -hex 24) node -e '
        const out = [];
        for (const [name, login] of [["APP", "mike_app"], ["AUTH", "mike_auth"], ["ACCOUNTS", "mike_accounts"]]) {
          const url = new URL(process.env[name]);
          if (decodeURIComponent(url.username) !== login) process.exit(3);
          const password = decodeURIComponent(url.password);
          if (!password || /[\n\t]/.test(password)) process.exit(3);
          url.password = "";
          out.push([login, password, url.href].join("\t"));
          if (name !== "APP") continue;
          url.username = "mike_user";
          url.password = process.env.NEW;
          out.push(["mike_user", process.env.NEW, url.href].join("\t"));
        }
        console.log(out.join("\n"));' 2>/dev/null) ||
        die "could not read mike_app, mike_auth and mike_accounts and their passwords from MIKE_DATABASE_URL, MIKE_AUTH_DATABASE_URL and MIKE_ACCOUNTS_DATABASE_URL in $FILE." \
            "Create the login yourself: run backend/scripts/plain-postgres-prelude.sql as the owner with mike_user_password beside the passwords it was given before, and set MIKE_USER_DATABASE_URL."
    while IFS=$'\t' read -r name password bare; do
        case $name in
            mike_user) user_url=$bare MIKE_USER_PASSWORD=$password ;;
            *)
                [ "$(PGPASSWORD=$password psql "$bare" -w -X -Atc 'select current_user' 2>/dev/null)" = "$name" ] ||
                    die "could not log in as $name with the URL in $FILE, so its password is not known here and the prelude would change it. Nothing was changed."
                case $name in
                    mike_app) MIKE_APP_PASSWORD=$password ;;
                    mike_auth) MIKE_AUTH_PASSWORD=$password ;;
                    mike_accounts) MIKE_ACCOUNTS_PASSWORD=$password ;;
                esac
                ;;
        esac
    done <<<"$parsed"
    # psql reads each from the environment: no value is on a command line.
    {
        printf '\\set auth_driver builtin\n'
        for name in mike_app mike_auth mike_accounts mike_user; do
            printf '\\set %s_password `printenv %s_PASSWORD`\n' "$name" "$(printf '%s' "$name" | tr '[:lower:]' '[:upper:]')"
        done
        [ -z "${MIKE_USER_CONNECTION_LIMIT:-}" ] || printf '\\set mike_user_connection_limit `printenv MIKE_USER_CONNECTION_LIMIT`\n'
        cat "$prelude"
    } | MIKE_APP_PASSWORD=$MIKE_APP_PASSWORD MIKE_AUTH_PASSWORD=$MIKE_AUTH_PASSWORD MIKE_ACCOUNTS_PASSWORD=$MIKE_ACCOUNTS_PASSWORD \
        MIKE_USER_PASSWORD=$MIKE_USER_PASSWORD psql "$DATABASE_URL" -X -q -v ON_ERROR_STOP=1 -f - >/dev/null ||
        die "backend/scripts/plain-postgres-prelude.sql failed; MIKE_USER_DATABASE_URL was not written."
    restrict_env_file "$FILE"
    set_kv "$FILE" MIKE_USER_DATABASE_URL "$user_url"
    echo "mike_user: created, the login requests act on; MIKE_USER_DATABASE_URL written to $FILE"
}

if ! is_set MIKE_USER_DATABASE_URL && [ "$(setting AUTH_DRIVER)" = builtin ] && is_set MIKE_DATABASE_URL; then
    create_user_login
fi
is_set MIKE_USER_DATABASE_URL || die "MIKE_USER_DATABASE_URL is not set in $FILE: the login requests act on (mike_user)." \
    "Create it as the owner: run backend/scripts/plain-postgres-prelude.sql again with -v mike_user_password=... beside the passwords it was given before, then set the URL (docs/deployment.md, \"On plain Postgres\")."

if [ "$(setting AUTH_DRIVER)" = builtin ]; then
    is_set AUTH_SESSION_SECRET || die "AUTH_SESSION_SECRET is not set in $FILE. Run: npm run setup:secrets"
    AUTH_SESSION_SECRET="$(env_value "$FILE" AUTH_SESSION_SECRET)" AUTH_SESSION_MAX_DAYS="$(env_value "$FILE" AUTH_SESSION_MAX_DAYS)" \
        bash "$MIGRATE_SH" session-secret
    echo "Done: the database finds a session of the built-in sign-in from its token. Restart the backend with this file."
else
    [ -n "${SUPABASE_JWT_SECRET:-}" ] || die "SUPABASE_JWT_SECRET is not set: the secret Supabase Auth signs access tokens with (GoTrue's GOTRUE_JWT_SECRET)." \
        "Give it in the shell, beside DATABASE_URL. It is the database's to keep, not the backend's: do not put it in $FILE."
    bash "$MIGRATE_SH" jwt-secret
    echo "Done: the database verifies Supabase Auth's tokens itself. Restart the backend with this file."
fi
