#!/usr/bin/env bash
# Fetch the one native service the local stack runs that is not Node:
# Postgres 17, the zonky embedded-postgres build from npm, for the platform
# this is run on (macOS, Windows under Git Bash, or Linux for development).
# The backend and the web server run on the app's own Node.
#
# Output layout (gitignored; packaged as extraResources by electron-builder):
#   local-stack/bin/pg/{bin,lib,share}   postgres, initdb, pg_ctl
#   local-stack/bin/notices              the licences of what was fetched
set -euo pipefail
cd "$(dirname "$0")/.."

# MIKE_LOCAL_FETCH_ONLY=postgres skips the licence notices, which `npm test`
# does not need (src/local/upgrade.test.js boots a throwaway cluster).
ONLY="${MIKE_LOCAL_FETCH_ONLY:-}"

# The version names the release; the digest beside each platform pins its
# content, and must change with the version:
#   npm view @embedded-postgres/<platform>@<version> dist.integrity
PG_NPM_VERSION="17.10.0-beta.17"
pg_integrity() {
  case "$1" in
    darwin-arm64) echo "sha512-E2dxhSllrcyAJBHuvgTrBTx2BaPlX2vvjXClPKHxfwBezk+nTZ01uAEraKiRJMpzHSCyN8J1dTjKh4q/uTsBLQ==" ;;
    darwin-x64) echo "sha512-gXk65MIyttD/PWo6NDSmu/n4vzPcqZQmxVWjEKuecwlyGmWO984AZ3Ljb7F0bwPvXhqcovH4FGN4ydr0fGeJxg==" ;;
    windows-x64) echo "sha512-q6xIETTkv67i1QlTWz1LAKb3Z+vG2V3qrp+BjLEWhCQ9jE4hbbsQ/J/3wiOPFLJbuwak7CfHC9EUJG7txAbGKw==" ;;
    linux-x64) echo "sha512-hU4Sgna19ixDP/l3P/zkHhQ9B0JDV39qA97RNz55QcngeRjFC5/1G36LZjODVJ84kVJHUTQMmly7nzWO8js8kg==" ;;
    linux-arm64) echo "sha512-mC+bQvaBEf0WDD0nPWW3eGUXDUVzoyCzMtgl+Fw6Jy9DkQFK+jcPtzkzqhhrS/fGzn5telNpKInl8xPqDh71Ig==" ;;
    *) return 1 ;;
  esac
}

# MIKE_LOCAL_STACK_PLATFORM names another platform's build, for packaging on
# a machine of a different kind.
host_platform() {
  local machine
  case "$(uname -m)" in
    arm64 | aarch64) machine=arm64 ;;
    *) machine=x64 ;;
  esac
  case "$(uname -s)" in
    Darwin) echo "darwin-$machine" ;;
    Linux) echo "linux-$machine" ;;
    MINGW* | MSYS* | CYGWIN*) echo "windows-x64" ;;
    *) echo "unknown" ;;
  esac
}
PLATFORM="${MIKE_LOCAL_STACK_PLATFORM:-$(host_platform)}"
PG_NPM_INTEGRITY="$(pg_integrity "$PLATFORM")" || {
  echo "error: no pinned Postgres build for $PLATFORM" >&2
  exit 1
}
EXE=""
case "$PLATFORM" in windows-*) EXE=".exe" ;; esac

# The release signs whatever lands in local-stack/bin, so a download that is
# not the pinned content stops the build before it is installed.
require_pin() {
  if [ "$2" != "$3" ]; then
    echo "error: $1 is $2, which does not match the pinned $3" >&2
    exit 1
  fi
}

# A build already in local-stack/bin is kept only if it was installed from the
# current pin: each install records its pin beside it. One fetched under an
# older pin, or for another platform, is fetched again.
installed_from() { [ -f "$1" ] && [ "$(cat "$1")" = "$2" ]; }

DEST="local-stack/bin"
mkdir -p "$DEST"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# Left by a build from before the backend connected to Postgres itself.
rm -rf "$DEST/gotrue" "$DEST/gotrue.pin" "$DEST/gotrue-migrations" "$DEST/postgrest" "$DEST/postgrest.pin" "$DEST/postgrest-libs"

echo "==> Postgres $PG_NPM_VERSION (@embedded-postgres/$PLATFORM)"
if [ ! -f "$DEST/pg/bin/postgres$EXE" ] || ! installed_from "$DEST/pg/.pin" "$PG_NPM_INTEGRITY"; then
  # --ignore-scripts: nothing from the package runs before its digest is checked.
  npm pack --ignore-scripts "@embedded-postgres/$PLATFORM@$PG_NPM_VERSION" --pack-destination "$WORK" >/dev/null
  PG_TGZ="$WORK/embedded-postgres-$PLATFORM-$PG_NPM_VERSION.tgz"
  require_pin "$PG_TGZ" "sha512-$(openssl dgst -sha512 -binary "$PG_TGZ" | openssl base64 -A)" "$PG_NPM_INTEGRITY"
  tar -xzf "$PG_TGZ" -C "$WORK"
  rm -rf "$DEST/pg"
  mv "$WORK/package/native" "$DEST/pg"
  chmod +x "$DEST"/pg/bin/*
  # npm tarballs cannot carry symlinks, so the package ships a manifest of the
  # library version-name links (libzstd.1.dylib -> libzstd.1.5.7.dylib, ...)
  # and hydrates them post-install. Replicate that here or postgres won't
  # load. The Windows build has none.
  node - "$DEST/pg" <<'JS'
const fs = require("fs");
const path = require("path");
const root = process.argv[2];
const manifest = path.join(root, "pg-symlinks.json");
if (fs.existsSync(manifest)) {
  for (const link of JSON.parse(fs.readFileSync(manifest, "utf8"))) {
    const source = path.join(root, link.source.replace(/^native\//, ""));
    const target = path.join(root, link.target.replace(/^native\//, ""));
    if (fs.existsSync(target)) continue;
    fs.symlinkSync(path.relative(path.dirname(target), source), target);
  }
}
JS
  # The extensions the schema needs must be in the build — fail loudly here,
  # not at first-run initdb on a user's machine.
  for extension in pgcrypto pg_trgm; do
    [ -n "$(find "$DEST/pg/share" -name "$extension.control" -print -quit)" ] || {
      echo "error: this Postgres build has no $extension extension" >&2
      exit 1
    }
  done
  echo "$PG_NPM_INTEGRITY" >"$DEST/pg/.pin"
else
  echo "    already present, skipping"
fi

if [ "$ONLY" != "postgres" ]; then
  # Notices are independent of the binary cache, so older cached installations
  # acquire them too. All files come from the exact pinned upstream versions.
  node scripts/fetch-service-notices.mjs "$DEST/notices" "$PG_NPM_VERSION"
fi

echo "==> Done:"
"$DEST/pg/bin/postgres$EXE" --version 2>/dev/null || echo "postgres $PG_NPM_VERSION for $PLATFORM (not runnable on this machine)"
