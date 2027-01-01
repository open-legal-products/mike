#!/usr/bin/env bash
# Build the product halves the local stack runs:
#   backend  → backend/dist          (tsc; runs under Electron's Node)
#   frontend → frontend/.next/standalone  (Next standalone server; the desktop
#              app's own list of pages, without sharing or organizations:
#              frontend/desktopBuild.ts)
#
# Dev-mode local runs use these outputs in place; packaging stages them into
# local-stack/app/ (see stage-local-stack.sh).
set -euo pipefail
cd "$(dirname "$0")/../.."

echo "==> backend (tsc)"
(cd backend && npx tsc)

echo "==> bundled skill catalog (downloaded at build, installed offline)"
node desktop/scripts/bundle-skills.js

# The frontend is built with none of the caller's environment, so that no key
# or reporting setting of a developer's shell reaches the pages: only what the
# system itself needs a program to have. Windows programs fail in odd ways
# without their system folders (desktop/src/local/environment.js keeps the
# same list for the services); macOS and Linux set at most TEMP and TMP.
SYSTEM_ENV=()
for name in SYSTEMROOT SYSTEMDRIVE WINDIR COMSPEC PATHEXT USERPROFILE APPDATA LOCALAPPDATA TEMP TMP \
  NUMBER_OF_PROCESSORS PROCESSOR_ARCHITECTURE; do
  [ -z "${!name:-}" ] || SYSTEM_ENV+=("$name=${!name}")
done

echo "==> frontend (next build, standalone, local reporting disabled)"
(cd frontend && rm -rf .next && \
  env -i PATH="$PATH" HOME="$HOME" TMPDIR="${TMPDIR:-/tmp}" \
  ${SYSTEM_ENV[@]+"${SYSTEM_ENV[@]}"} \
  NEXT_OUTPUT_STANDALONE=1 MIKE_DESKTOP_BUILD=1 \
  SENTRY_DISABLED=true NEXT_PUBLIC_SENTRY_DISABLED=true \
  SENTRY_AUTH_TOKEN= SENTRY_ORG= SENTRY_PROJECT= \
  NEXT_TELEMETRY_DISABLED=1 \
  NODE_OPTIONS=--max-old-space-size=3072 \
  npm run build -- --webpack)

# Standalone output does not include static assets or public/ — the server
# expects them beside it (Next's documented deployment step). The output is
# traced from the repository root, so the server and its .next/ live under
# standalone/frontend/.
STANDALONE_APP=frontend/.next/standalone/frontend
echo "==> staging static assets into the standalone server"
rm -rf "$STANDALONE_APP/.next/static" "$STANDALONE_APP/public"
cp -R frontend/.next/static "$STANDALONE_APP/.next/static"
[ -d frontend/public ] && cp -R frontend/public "$STANDALONE_APP/public"
# Next may trace a developer's local env file into standalone output. The
# downloaded app receives its complete configuration from the supervisor.
for file in "$STANDALONE_APP"/.env "$STANDALONE_APP"/.env.*; do
  [ ! -f "$file" ] || rm "$file"
done

echo "==> done"
