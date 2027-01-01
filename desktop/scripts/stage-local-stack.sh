#!/usr/bin/env bash
# Stage the built product into local-stack/app/ for packaging. After this,
# `npm run dist:local` produces an app that carries its three services: a
# MikeOSS.app on macOS, an installer on Windows (config.js resolves these
# paths under process.resourcesPath when packaged).
#
# Prereqs: scripts/fetch-local-stack.sh (Postgres) and
# scripts/build-local-stack.sh (backend dist + frontend standalone) have run.
# On Windows, run it from Git Bash, like those two.
set -euo pipefail
cd "$(dirname "$0")/../.."

test -f desktop/local-stack/bin/pg/bin/postgres || test -f desktop/local-stack/bin/pg/bin/postgres.exe || { echo "run local:fetch first"; exit 1; }
test -f backend/dist/index.js || { echo "run local:build first"; exit 1; }
test -f backend/dist/skill-catalog/catalog.json || { echo "run local:build to bundle offline skills"; exit 1; }
test -f frontend/.next/standalone/frontend/server.js || { echo "run local:build first"; exit 1; }

APP="desktop/local-stack/app"
rm -rf "$APP"
mkdir -p "$APP/backend" "$APP/frontend"
node desktop/scripts/stage-source-notices.mjs "$APP" desktop/local-stack/bin/notices

echo "==> backend (dist + prod deps + schema/migrations)"
cp -R backend/dist "$APP/backend/dist"
cp backend/package.json backend/package-lock.json backend/schema.sql "$APP/backend/"
# The supervisor checks Electron's Node against the backend's engines floor
# with the backend's own script before it spawns the backend, and prepares
# the database with the scripts a self-hosted install runs
# (desktop/src/local/schema.js).
mkdir -p "$APP/backend/scripts"
cp backend/scripts/check-node-version.cjs backend/scripts/plain-postgres-prelude.sql \
  backend/scripts/builtin-auth.sql backend/scripts/direct-driver-grants.sql "$APP/backend/scripts/"
cp -R backend/migrations "$APP/backend/migrations"
(cd "$APP/backend" && npm ci --omit=dev --no-audit --no-fund >/dev/null)

# The desktop backend runs every model on Pi; only the web's model layer
# loads the AI SDK. npm uninstall also drops the packages only it needed.
echo "==> backend: leave out the AI SDK"
AI_SDK_PACKAGES=$(cd "$APP/backend" && node -p 'Object.keys(require("./package.json").dependencies).filter((name) => name === "ai" || name.startsWith("@ai-sdk/") || name === "@openrouter/ai-sdk-provider").join(" ")')
# shellcheck disable=SC2086 # one word per package
[ -z "$AI_SDK_PACKAGES" ] || (cd "$APP/backend" && npm uninstall --omit=dev --no-audit --no-fund $AI_SDK_PACKAGES >/dev/null)
# npm leaves the emptied scope folders (@ai-sdk) behind.
find "$APP/backend/node_modules" -mindepth 1 -maxdepth 1 -type d -name '@*' -empty -delete
AI_SDK_LEFT=$(find "$APP/backend" -type d \( -path '*/node_modules/ai' -o -path '*/node_modules/@ai-sdk' -o -path '*/node_modules/@openrouter/ai-sdk-provider' \) -prune -print)
if [ -n "$AI_SDK_LEFT" ]; then
  echo "the staged backend still holds the AI SDK:" >&2
  echo "$AI_SDK_LEFT" >&2
  exit 1
fi

echo "==> backend: bundle dist and keep only the packages loaded from disk"
node desktop/scripts/bundle-backend.mjs "$APP/backend"

# The standalone output is traced from the repository root, so it holds
# frontend/server.js next to the node_modules it needs (see
# desktop/src/local/config.js).
echo "==> frontend (standalone server)"
cp -R frontend/.next/standalone/. "$APP/frontend/"
# Build traces, and the source maps, type declarations and docs of the traced
# packages: the server loads none of them. License and notice files stay.
find "$APP/frontend" -type f -name '*.nft.json' -delete
find "$APP/frontend/frontend/node_modules" -type f \( -name '*.map' -o -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' -o -name '*.md' \) \
  ! -iname 'licen[cs]e*' ! -iname 'notice*' ! -iname 'copying*' ! -iname 'authors*' ! -iname 'third[-_]party*' -delete

echo "==> staged into $APP"
