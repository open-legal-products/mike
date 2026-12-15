#!/usr/bin/env bash
# Start a backend process with only the secrets its role is granted.
#
# Usage: run-role.sh <role>[,<role>...] <command> [args...]
#        run-role.sh api node dist/index.js
#        run-role.sh api,worker npm start
#        run-role.sh skill-sync npm run sync:skills
#
# The roles and the secrets each one reads are listed in
# src/lib/roleSecrets.ts. Every other variable is passed through unchanged.
#
# The command replaces this shell (exec), so the process that serves requests
# was never given the withheld secrets: they are not in /proc/<pid>/environ,
# and a child it starts cannot inherit them.
#
# For the API, `api` alone is right only with WORKERS_MODE=none; `serving`
# picks `api` or `api,worker` from WORKERS_MODE the way the backend does.
set -euo pipefail

if [ "$#" -lt 2 ]; then
  echo "usage: run-role.sh <role>[,<role>...] <command> [args...]" >&2
  exit 2
fi

roles="$1"
shift

if [ "$roles" = "serving" ]; then
  if [ "${WORKERS_MODE:-}" = "none" ]; then roles="api"; else roles="api,worker"; fi
fi

app_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# NODE_OPTIONS is cleared for this one call: a flag meant for the server
# (a preload, an inspector port) has no business in a helper that sees every
# secret. The helper fails on an unknown role, and so does this script.
withheld="$(NODE_OPTIONS= node "$app_dir/dist/roleEnvironment.js" "$roles")"

unset_args=()
while IFS= read -r name; do
  if [ -n "$name" ]; then unset_args+=(-u "$name"); fi
done <<<"$withheld"

exec env ${unset_args[@]+"${unset_args[@]}"} "$@"
