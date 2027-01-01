#!/usr/bin/env bash
# Regression test for desktop/scripts/fetch-local-stack.sh. No network needed.
#
#   bash desktop/scripts/fetch-local-stack.test.sh
#
# The signed release ships whatever this script installs into local-stack/bin,
# so an input whose content differs from its pin must stop the script before
# it is installed. Each case serves a substituted package through an
# `npm pack` stub and expects the script to fail and leave Postgres
# uninstalled, for every platform the app is built for.
set -euo pipefail

DESKTOP="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/fetch-local-stack-test.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

fail() { echo "FAIL: $*" >&2; cat "$WORK/out" >&2 2>/dev/null || true; exit 1; }
substitute() { mkdir -p "$(dirname "$1")"; printf '#!/bin/sh\necho substituted\n' >"$1"; chmod +x "$1"; }
VERSION="$(sed -n 's/^PG_NPM_VERSION="\(.*\)"$/\1/p' "$DESKTOP/scripts/fetch-local-stack.sh")"
[ -n "$VERSION" ] || fail "could not read the pinned version"

# The script writes to ../local-stack relative to itself, so run a copy.
mkdir -p "$WORK/desktop/scripts" "$WORK/stub"
cp "$DESKTOP/scripts/fetch-local-stack.sh" "$WORK/desktop/scripts/"
DEST="$WORK/desktop/local-stack/bin"

# A substituted embedded-postgres package, served by `npm pack` under
# whatever name the script asks for.
PKG="$WORK/pg/package/native"
substitute "$PKG/bin/postgres"
cp "$PKG/bin/postgres" "$PKG/bin/postgres.exe"
echo '[]' >"$PKG/pg-symlinks.json"
mkdir -p "$PKG/share/postgresql/extension"
touch "$PKG/share/postgresql/extension/pgcrypto.control" "$PKG/share/postgresql/extension/pg_trgm.control"
tar -czf "$WORK/substituted.tgz" -C "$WORK/pg" package
cat >"$WORK/stub/npm" <<STUB
#!/bin/sh
[ "\$1" = pack ] || exit 1
while [ \$# -gt 0 ]; do
  case "\$1" in
    --pack-destination) dest="\$2" ;;
    @embedded-postgres/*) name="\${1#@embedded-postgres/}" ;;
  esac
  shift
done
platform="\${name%@*}"
cp "$WORK/substituted.tgz" "\$dest/embedded-postgres-\$platform-$VERSION.tgz"
STUB
chmod +x "$WORK/stub/"*

run() {
  (cd "$WORK/desktop" && env PATH="$WORK/stub:$PATH" MIKE_LOCAL_FETCH_ONLY=postgres "$@" \
    bash scripts/fetch-local-stack.sh) >"$WORK/out" 2>&1
}

for platform in darwin-arm64 darwin-x64 windows-x64 linux-x64 linux-arm64; do
  exe=""
  case "$platform" in windows-*) exe=".exe" ;; esac
  installed="$DEST/pg/bin/postgres$exe"

  # 1. A tarball that is not the pinned package.
  rm -rf "$WORK/desktop/local-stack"
  if run MIKE_LOCAL_STACK_PLATFORM="$platform"; then
    fail "$platform: substituted input accepted; installed $installed says: $("$installed" 2>&1)"
  fi
  [ ! -e "$installed" ] || fail "$platform: substituted input was installed at $installed"
  grep -q "does not match the pinned" "$WORK/out" || fail "$platform: failed for another reason"

  # 2. A tree populated without a pin record, or under an older pin, is not
  # trusted: it is fetched again, so the substituted input is refused instead
  # of the old binary being kept for signing.
  substitute "$installed"
  if run MIKE_LOCAL_STACK_PLATFORM="$platform"; then fail "$platform: a binary with no pin record was kept"; fi
  grep -q "does not match the pinned" "$WORK/out" || fail "$platform without a pin record: failed for another reason"
  substitute "$installed"
  echo "sha512-an-older-pin" >"$DEST/pg/.pin"
  if run MIKE_LOCAL_STACK_PLATFORM="$platform"; then fail "$platform: a binary under an older pin was kept"; fi
  grep -q "does not match the pinned" "$WORK/out" || fail "$platform under an older pin: failed for another reason"
done

# 3. A platform with no pinned build is refused before anything is fetched.
rm -rf "$WORK/desktop/local-stack"
if run MIKE_LOCAL_STACK_PLATFORM=windows-arm64; then fail "an unpinned platform was accepted"; fi
grep -q "no pinned Postgres build for windows-arm64" "$WORK/out" || fail "unpinned platform: failed for another reason"

# 4. Another platform's build is not kept for this one: the pin record names
# the digest it was installed from.
rm -rf "$WORK/desktop/local-stack"
substitute "$DEST/pg/bin/postgres"
sed -n '/darwin-arm64) echo/s/.*echo "\(.*\)" ;;/\1/p' "$DESKTOP/scripts/fetch-local-stack.sh" >"$DEST/pg/.pin"
[ -s "$DEST/pg/.pin" ] || fail "could not read the darwin-arm64 pin"
run MIKE_LOCAL_STACK_PLATFORM=darwin-arm64 || fail "a build installed from the current pin was fetched again"
if run MIKE_LOCAL_STACK_PLATFORM=linux-x64; then fail "another platform's build was kept"; fi

echo "fetch-local-stack: all checks passed"
