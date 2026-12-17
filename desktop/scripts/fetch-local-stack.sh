#!/usr/bin/env bash
# Fetch the native service binaries the self-contained local stack runs:
#   Postgres 17 (zonky embedded-postgres build, via npm — same artifact the
#   packaged app bundles), PostgREST, and GoTrue (supabase/auth) — all pinned
#   to the versions docker-compose.yml pins, all official upstream builds,
#   all darwin/arm64.
#
# Output layout (gitignored; packaged as extraResources by electron-builder):
#   local-stack/bin/pg/{bin,lib,share}   postgres, initdb, pg_ctl, psql, ...
#   local-stack/bin/postgrest
#   local-stack/bin/gotrue
set -euo pipefail
cd "$(dirname "$0")/.."

# MIKE_LOCAL_FETCH_ONLY=postgres fetches just the Postgres build. That is all
# `npm test` needs (src/local/upgrade.test.js boots a throwaway cluster from
# it), and it spares CI's unit job the Go toolchain and the GoTrue source
# build that only the packaged app requires.
ONLY="${MIKE_LOCAL_FETCH_ONLY:-}"

# Pins. PG tracks supabase/postgres:17.x from docker-compose.yml (zonky has no
# 17.6 darwin build; any 17.x is wire- and dump-compatible). The other two
# match the compose image tags exactly. Versions name the release; the digest
# or commit beside each pins its content, and must change with the version:
#   PG_NPM_INTEGRITY   npm view @embedded-postgres/darwin-arm64@<version> dist.integrity
#   POSTGREST_SHA256   the asset's sha256 digest on the PostgREST GitHub release
#   GOTRUE_COMMIT      git ls-remote https://github.com/supabase/auth refs/tags/<version>
PG_NPM_VERSION="17.10.0-beta.17"
PG_NPM_INTEGRITY="sha512-E2dxhSllrcyAJBHuvgTrBTx2BaPlX2vvjXClPKHxfwBezk+nTZ01uAEraKiRJMpzHSCyN8J1dTjKh4q/uTsBLQ=="
POSTGREST_VERSION="v14.12"
POSTGREST_SHA256="03138925838a8c8d76b3053ef6e901aeaf13d098c020e268e3109a8d90d451ee"
GOTRUE_VERSION="v2.189.0"
GOTRUE_COMMIT="4fa66ba71d8c55b5c95cd5635766ed8bbae6d96a"

# The release signs whatever lands in local-stack/bin, so a download that is
# not the pinned content stops the build before it is installed.
require_pin() {
  if [ "$2" != "$3" ]; then
    echo "error: $1 is $2, which does not match the pinned $3" >&2
    exit 1
  fi
}

# A binary already in local-stack/bin is kept only if it was installed from
# the current pin: each install records its pin beside it. One fetched before
# the pins existed, or under an older pin, is fetched again.
installed_from() { [ -f "$1" ] && [ "$(cat "$1")" = "$2" ]; }

DEST="local-stack/bin"
mkdir -p "$DEST"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

echo "==> Postgres $PG_NPM_VERSION (@embedded-postgres/darwin-arm64)"
if [ ! -x "$DEST/pg/bin/postgres" ] || ! installed_from "$DEST/pg/.pin" "$PG_NPM_INTEGRITY"; then
  # --ignore-scripts: nothing from the package runs before its digest is checked.
  npm pack --ignore-scripts "@embedded-postgres/darwin-arm64@$PG_NPM_VERSION" --pack-destination "$WORK" >/dev/null
  PG_TGZ="$WORK/embedded-postgres-darwin-arm64-$PG_NPM_VERSION.tgz"
  require_pin "$PG_TGZ" "sha512-$(openssl dgst -sha512 -binary "$PG_TGZ" | openssl base64 -A)" "$PG_NPM_INTEGRITY"
  tar -xzf "$PG_TGZ" -C "$WORK"
  rm -rf "$DEST/pg"
  mv "$WORK/package/native" "$DEST/pg"
  chmod +x "$DEST"/pg/bin/*
  # npm tarballs cannot carry symlinks, so the package ships a manifest of the
  # dylib version-name links (libzstd.1.dylib -> libzstd.1.5.7.dylib, ...) and
  # hydrates them post-install. Replicate that here or postgres won't load.
  python3 - "$DEST/pg" <<'PY'
import json, os, sys
root = sys.argv[1]
with open(os.path.join(root, "pg-symlinks.json")) as f:
    for link in json.load(f):
        src = link["source"].removeprefix("native/")
        dst = os.path.join(root, link["target"].removeprefix("native/"))
        rel = os.path.relpath(os.path.join(root, src), os.path.dirname(dst))
        if not os.path.lexists(dst):
            os.symlink(rel, dst)
PY
  # The extensions the schema needs must be in the build — fail loudly here,
  # not at first-run initdb on a user's machine.
  test -f "$DEST/pg/share/postgresql/extension/pgcrypto.control"
  test -f "$DEST/pg/share/postgresql/extension/pg_trgm.control"
  echo "$PG_NPM_INTEGRITY" >"$DEST/pg/.pin"
else
  echo "    already present, skipping"
fi

if [ "$ONLY" = "postgres" ]; then
  echo "==> Done (MIKE_LOCAL_FETCH_ONLY=postgres):"
  "$DEST/pg/bin/postgres" --version
  exit 0
fi

echo "==> PostgREST $POSTGREST_VERSION"
if [ ! -x "$DEST/postgrest" ] || ! installed_from "$DEST/postgrest.pin" "$POSTGREST_SHA256"; then
  curl -fsSL -o "$WORK/postgrest.tar.xz" \
    "https://github.com/PostgREST/postgrest/releases/download/$POSTGREST_VERSION/postgrest-$POSTGREST_VERSION-macos-aarch64.tar.xz"
  require_pin "$WORK/postgrest.tar.xz" "$(shasum -a 256 "$WORK/postgrest.tar.xz" | cut -d' ' -f1)" "$POSTGREST_SHA256"
  tar -xJf "$WORK/postgrest.tar.xz" -C "$WORK"
  mv "$WORK/postgrest" "$DEST/postgrest"
  chmod +x "$DEST/postgrest"
  echo "$POSTGREST_SHA256" >"$DEST/postgrest.pin"
else
  echo "    already present, skipping"
fi

# Repair cached binaries too; never rely on a host Homebrew installation.
node scripts/relocate-postgrest.mjs "$DEST"

echo "==> GoTrue (supabase/auth) $GOTRUE_VERSION"
# No usable official macOS binary: the release asset NAMED darwin-arm64
# actually contains Linux ELF binaries (verified against v2.189.0 — both
# files in the tarball are ELF aarch64). GoTrue is pure Go with CGO off, so
# building the pinned commit from source is deterministic and takes ~2 minutes.
# The migrations directory from the same commit ships next to the binary —
# GoTrue applies them itself at boot and refuses to start without them.
if [ ! -x "$DEST/gotrue" ] || ! file "$DEST/gotrue" | grep -q Mach-O || ! installed_from "$DEST/gotrue.pin" "$GOTRUE_COMMIT"; then
  command -v go >/dev/null || { echo "Go toolchain required (brew install go)"; exit 1; }
  git init -q "$WORK/auth"
  git -C "$WORK/auth" fetch -q --depth 1 https://github.com/supabase/auth "$GOTRUE_COMMIT"
  git -C "$WORK/auth" checkout -q FETCH_HEAD
  require_pin "supabase/auth $GOTRUE_VERSION" "$(git -C "$WORK/auth" rev-parse HEAD)" "$GOTRUE_COMMIT"
  (cd "$WORK/auth" && CGO_ENABLED=0 go build -o "$WORK/gotrue-bin" .)
  rm -f "$DEST/gotrue"; rm -rf "$DEST/gotrue-migrations"
  mv "$WORK/gotrue-bin" "$DEST/gotrue"
  mv "$WORK/auth/migrations" "$DEST/gotrue-migrations"
  chmod +x "$DEST/gotrue"
  file "$DEST/gotrue" | grep -q Mach-O
  echo "$GOTRUE_COMMIT" >"$DEST/gotrue.pin"
else
  echo "    already present, skipping"
fi

# Notices are independent of the binary cache, so older cached installations
# acquire them too. All files come from the exact pinned upstream versions;
# GoTrue's from the commit that was built, not from its tag.
node scripts/fetch-service-notices.mjs "$DEST/notices" \
  "$PG_NPM_VERSION" "$POSTGREST_VERSION" "$GOTRUE_VERSION" "$GOTRUE_COMMIT"

echo "==> Done:"
"$DEST/pg/bin/postgres" --version
"$DEST/postgrest" --version | head -1
echo "gotrue $GOTRUE_VERSION ($("$DEST/gotrue" version 2>/dev/null || echo binary present))"
