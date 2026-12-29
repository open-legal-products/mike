#!/bin/sh
# Compose's `db` starts only after this exits 0. It compares what the root .env
# asks for with what the database volume holds, so that the wrong settings never
# start an empty database next to a full one, or leave the backend no way to its
# data. It only reads: the volume is mounted read-only. It gets the settings it
# looks at and none of the backend's, which hold secrets.
#
# The two kinds of install keep their data in different places of the volume, so
# neither server could open, or overwrite, the other's:
#   /db/PG_VERSION          Supabase's Postgres image (no MIKE_POSTGRES_IMAGE)
#   /db/pgdata/PG_VERSION   plain Postgres (MIKE_POSTGRES_IMAGE, .env.example)
#
# It runs in the database's own image, with a shell and nothing else, and is
# mounted from the checkout: an install that upgrades has no newer image yet.
# backend/src/__tests__/composeDatabase.test.ts runs it.
set -u

volume=${1:?the directory the database volume is mounted at}

refuse() {
  printf 'db-guard: %s\n' "$@" >&2
  printf 'db-guard: No database was started, and no data was changed. See docs/plain-postgres.md, "Docker Compose".\n' >&2
  exit 1
}

holds=nothing
if [ -e "$volume/PG_VERSION" ]; then
  holds=supabase
elif [ -e "$volume/pgdata/PG_VERSION" ]; then
  holds=plain
fi

if [ -n "${MIKE_DATABASE_URL_IS_SET:-}" ]; then
  refuse "Compose makes MIKE_DATABASE_URL itself, for its own database. Remove it from .env, and from the shell."
fi

if [ -n "${MIKE_POSTGRES_IMAGE:-}" ]; then
  if [ "$holds" = supabase ]; then
    refuse \
      "This install already has a database, on Supabase's Postgres image, and .env asks for a new one on plain Postgres (MIKE_POSTGRES_IMAGE)." \
      "To keep the data, empty MIKE_POSTGRES_IMAGE, SUPABASE_REPLICAS and the four MIKE_DB_ passwords in .env, and start again." \
      "If the other lines of a new install's .env were copied in too, remove MIKE_FIRST_RUN_SETUP (it closes sign-up on Supabase's sign-in) and BACKEND_BIND_ADDRESS (it takes the backend off the network) as well." \
      "To delete it and begin anew: npm run stack:down -- --purge"
  fi
  for name in MIKE_DB_OWNER_PASSWORD MIKE_DB_APP_PASSWORD MIKE_DB_AUTH_PASSWORD MIKE_DB_ACCOUNTS_PASSWORD; do
    eval "value=\${$name:-}"
    [ -n "$value" ] || refuse "$name is empty in .env. Run: npm run setup:secrets"
  done
  if [ "${SUPABASE_REPLICAS:-1}" != 0 ]; then
    refuse "Nothing of Supabase's runs on plain Postgres. Set SUPABASE_REPLICAS=0 in .env."
  fi
else
  if [ "$holds" = plain ]; then
    refuse \
      "This install's database is on plain Postgres, and .env no longer says so (MIKE_POSTGRES_IMAGE is empty)." \
      "Put back the lines it was made with: MIKE_POSTGRES_IMAGE, SUPABASE_REPLICAS=0 and the four MIKE_DB_ passwords." \
      "To delete it and begin anew: npm run stack:down -- --purge"
  fi
  if [ "${SUPABASE_REPLICAS:-1}" = 0 ] || [ -n "${MIKE_DB_OWNER_PASSWORD:-}${MIKE_DB_AUTH_PASSWORD:-}${MIKE_DB_APP_PASSWORD:-}${MIKE_DB_ACCOUNTS_PASSWORD:-}" ]; then
    refuse \
      "This install is on Supabase's Postgres image (MIKE_POSTGRES_IMAGE is empty in .env), and stays on Supabase's sign-in and data API: only an install made on plain Postgres does without them." \
      "Remove SUPABASE_REPLICAS and the four MIKE_DB_ passwords from .env, and start again." \
      "If the other lines of a new install's .env were copied in too, remove MIKE_FIRST_RUN_SETUP (it closes sign-up on Supabase's sign-in) and BACKEND_BIND_ADDRESS (it takes the backend off the network) as well."
  fi
fi

# They become part of connection URLs.
for name in MIKE_DB_OWNER_PASSWORD MIKE_DB_APP_PASSWORD MIKE_DB_AUTH_PASSWORD MIKE_DB_ACCOUNTS_PASSWORD; do
  eval "value=\${$name:-}"
  case $value in
    *[!A-Za-z0-9._~-]*) refuse "$name may contain only letters, digits and . _ ~ - (npm run setup:secrets makes one that does)." ;;
  esac
done
