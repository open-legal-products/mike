#!/usr/bin/env bash
# Regression test for desktop/scripts/fetch-local-stack.sh. No network needed.
#
#   bash desktop/scripts/fetch-local-stack.test.sh
#
# The signed release ships whatever this script installs into local-stack/bin,
# so an input whose content differs from its pin must stop the script before
# it is installed. Each case serves a substituted input (through an `npm pack`
# or `curl` stub, or a local git remote whose tag points elsewhere) and
# expects the script to fail and leave that binary uninstalled.
set -euo pipefail

DESKTOP="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/fetch-local-stack-test.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

fail() { echo "FAIL: $*" >&2; cat "$WORK/out" >&2 2>/dev/null || true; exit 1; }
substitute() { mkdir -p "$(dirname "$1")"; printf '#!/bin/sh\necho substituted\n' >"$1"; chmod +x "$1"; }
pin() { sed -n "s/^$1=\"\(.*\)\"\$/\1/p" "$DESKTOP/scripts/fetch-local-stack.sh"; }
# A binary an earlier run installed from the current pin, which the script keeps.
kept() { substitute "$1"; pin "$3" >"$2"; }

# The script writes to ../local-stack relative to itself, so run a copy.
mkdir -p "$WORK/desktop/scripts" "$WORK/stub"
cp "$DESKTOP/scripts/fetch-local-stack.sh" "$WORK/desktop/scripts/"
DEST="$WORK/desktop/local-stack/bin"

# A substituted embedded-postgres package, served by `npm pack`.
PKG="$WORK/pg/package/native"
substitute "$PKG/bin/postgres"
echo '[]' >"$PKG/pg-symlinks.json"
mkdir -p "$PKG/share/postgresql/extension"
touch "$PKG/share/postgresql/extension/pgcrypto.control" "$PKG/share/postgresql/extension/pg_trgm.control"
tar -czf "$WORK/embedded-postgres-darwin-arm64-17.10.0-beta.17.tgz" -C "$WORK/pg" package
cat >"$WORK/stub/npm" <<EOF
#!/bin/sh
[ "\$1" = pack ] || exit 1
while [ \$# -gt 0 ]; do [ "\$1" = --pack-destination ] && dest="\$2"; shift; done
cp "$WORK/embedded-postgres-darwin-arm64-17.10.0-beta.17.tgz" "\$dest/"
EOF

# A substituted PostgREST release archive, served by `curl`.
substitute "$WORK/postgrest-src/postgrest"
tar -cJf "$WORK/postgrest.tar.xz" -C "$WORK/postgrest-src" postgrest
cat >"$WORK/stub/curl" <<EOF
#!/bin/sh
while [ \$# -gt 0 ]; do [ "\$1" = -o ] && out="\$2"; shift; done
cp "$WORK/postgrest.tar.xz" "\$out"
EOF

# A supabase/auth remote whose release tag points at a substituted commit.
git init -q "$WORK/auth"
mkdir "$WORK/auth/migrations"
touch "$WORK/auth/migrations/00_init.up.sql"
git -C "$WORK/auth" add -A
git -C "$WORK/auth" -c user.name=test -c user.email=test@example.invalid commit -q -m substituted
git -C "$WORK/auth" tag v2.189.0
cat >"$WORK/stub/go" <<'EOF'
#!/bin/sh
while [ $# -gt 0 ]; do [ "$1" = -o ] && out="$2"; shift; done
printf '#!/bin/sh\necho substituted\n' >"$out"; chmod +x "$out"
EOF
printf '#!/bin/sh\necho "$1: Mach-O 64-bit executable arm64"\n' >"$WORK/stub/file"
# relocate-postgrest.mjs and fetch-service-notices.mjs are not under test.
printf '#!/bin/sh\nexit 0\n' >"$WORK/stub/node"
chmod +x "$WORK/stub/"*

run() {
  (cd "$WORK/desktop" && env PATH="$WORK/stub:$PATH" \
    GIT_CONFIG_COUNT=1 \
    GIT_CONFIG_KEY_0="url.file://$WORK/auth.insteadOf" \
    GIT_CONFIG_VALUE_0="https://github.com/supabase/auth" \
    "$@" bash scripts/fetch-local-stack.sh) >"$WORK/out" 2>&1
}
refused() {
  local name="$1" installed="$2"; shift 2
  if run "$@"; then fail "$name: substituted input accepted; installed $installed says: $("$installed" 2>&1)"; fi
  [ ! -e "$installed" ] || fail "$name: substituted input was installed at $installed"
}

# 1. Postgres: a tarball that is not the pinned package.
rm -rf "$WORK/desktop/local-stack"
refused "Postgres" "$DEST/pg/bin/postgres" MIKE_LOCAL_FETCH_ONLY=postgres
grep -q "does not match the pinned" "$WORK/out" || fail "Postgres: failed for another reason"

# 2. PostgREST: an archive that is not the pinned release asset.
rm -rf "$WORK/desktop/local-stack"
kept "$DEST/pg/bin/postgres" "$DEST/pg/.pin" PG_NPM_INTEGRITY
refused "PostgREST" "$DEST/postgrest"
grep -q "does not match the pinned" "$WORK/out" || fail "PostgREST: failed for another reason"

# 3. GoTrue: the release tag moved to a commit that is not the pinned one.
rm -rf "$WORK/desktop/local-stack"
kept "$DEST/pg/bin/postgres" "$DEST/pg/.pin" PG_NPM_INTEGRITY
kept "$DEST/postgrest" "$DEST/postgrest.pin" POSTGREST_SHA256
refused "GoTrue" "$DEST/gotrue"

# 4. A tree populated before the pins existed, or under an older pin, is not
# trusted: each binary is fetched again, so the substituted input is refused
# instead of the old binary being kept for signing.
stale() {
  local name="$1"; shift
  if run "$@"; then fail "$name: a binary with no matching pin record was kept"; fi
  grep -q "does not match the pinned" "$WORK/out" || fail "$name: failed for another reason"
}
rm -rf "$WORK/desktop/local-stack"
substitute "$DEST/pg/bin/postgres"
stale "Postgres without a pin record" MIKE_LOCAL_FETCH_ONLY=postgres
echo "sha512-an-older-pin" >"$DEST/pg/.pin"
stale "Postgres under an older pin" MIKE_LOCAL_FETCH_ONLY=postgres
rm -rf "$WORK/desktop/local-stack"
kept "$DEST/pg/bin/postgres" "$DEST/pg/.pin" PG_NPM_INTEGRITY
substitute "$DEST/postgrest"
stale "PostgREST without a pin record"
rm -rf "$WORK/desktop/local-stack"
kept "$DEST/pg/bin/postgres" "$DEST/pg/.pin" PG_NPM_INTEGRITY
kept "$DEST/postgrest" "$DEST/postgrest.pin" POSTGREST_SHA256
substitute "$DEST/gotrue"
# Fetching again fails here because the substituted remote lacks the pinned commit.
if run; then fail "GoTrue without a pin record was kept"; fi

echo "fetch-local-stack: all checks passed"
