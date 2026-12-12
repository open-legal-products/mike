#!/usr/bin/env bash
# Regression test for scripts/lib/local-secrets.sh and
# scripts/generate-secrets.sh. No Docker needed.
#
#   bash scripts/local-secrets.test.sh
#
# The e2e setup script runs under `set -euo pipefail`. Filling the throwaway
# secrets must not abort when an existing backend/.env lacks one of the keys
# (grep exits 1 on no match), must replace the template placeholders, and
# must keep a real value.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=lib/local-secrets.sh
. "$ROOT/scripts/lib/local-secrets.sh"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/local-secrets-test.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }
value_of() { env_value "$WORK/.env" "$1"; }

# 1. An existing .env without either key: the script must survive and fill both.
printf 'SUPABASE_URL=http://127.0.0.1:54321\n' >"$WORK/.env"
fill_placeholder_secrets "$WORK/.env"
[ "$(value_of DOWNLOAD_SIGNING_SECRET)" = "ci-download-signing-secret-0123456789abcdef" ] \
    || fail "missing DOWNLOAD_SIGNING_SECRET was not filled"
[ "$(value_of USER_API_KEYS_ENCRYPTION_SECRET)" = "ci-user-api-keys-encryption-secret-0123456789abcdef" ] \
    || fail "missing USER_API_KEYS_ENCRYPTION_SECRET was not filled"
[ "$(value_of SUPABASE_URL)" = "http://127.0.0.1:54321" ] || fail "unrelated line was changed"

# 2. The template placeholders are replaced in place.
printf 'DOWNLOAD_SIGNING_SECRET=replace-with-a-random-32-byte-hex-string\nUSER_API_KEYS_ENCRYPTION_SECRET=your-long-random-secret\n' >"$WORK/.env"
fill_placeholder_secrets "$WORK/.env"
[ "$(value_of DOWNLOAD_SIGNING_SECRET)" = "ci-download-signing-secret-0123456789abcdef" ] \
    || fail "placeholder DOWNLOAD_SIGNING_SECRET was not replaced"
[ "$(grep -c '^DOWNLOAD_SIGNING_SECRET=' "$WORK/.env")" = "1" ] || fail "placeholder was appended instead of replaced"

# 3. A real value is kept, and an empty assignment counts as missing.
printf 'DOWNLOAD_SIGNING_SECRET=operator-set-value-left-alone\nUSER_API_KEYS_ENCRYPTION_SECRET=\n' >"$WORK/.env"
fill_placeholder_secrets "$WORK/.env"
[ "$(value_of DOWNLOAD_SIGNING_SECRET)" = "operator-set-value-left-alone" ] \
    || fail "a real DOWNLOAD_SIGNING_SECRET was overwritten"
[ "$(value_of USER_API_KEYS_ENCRYPTION_SECRET)" = "ci-user-api-keys-encryption-secret-0123456789abcdef" ] \
    || fail "empty USER_API_KEYS_ENCRYPTION_SECRET was not filled"

# 4. generate-secrets.sh on the untouched template: both placeholders become
#    separate 64-character hex values, and no value is printed.
cp "$ROOT/backend/.env.example" "$WORK/.env"
out=$(bash "$ROOT/scripts/generate-secrets.sh" "$WORK/.env")
download=$(value_of DOWNLOAD_SIGNING_SECRET)
user_keys=$(value_of USER_API_KEYS_ENCRYPTION_SECRET)
[[ "$download" =~ ^[0-9a-f]{64}$ ]] || fail "DOWNLOAD_SIGNING_SECRET was not generated"
[[ "$user_keys" =~ ^[0-9a-f]{64}$ ]] || fail "USER_API_KEYS_ENCRYPTION_SECRET was not generated"
[ "$download" != "$user_keys" ] || fail "the two secrets share one value"
case "$out" in *"$download"*|*"$user_keys"*) fail "a generated value was printed" ;; esac
[ "$(grep -c '^USER_API_KEYS_ENCRYPTION_SECRET=' "$WORK/.env")" = "1" ] || fail "secret was appended instead of replaced"

# 5. Running it again changes nothing: rotating a secret breaks stored data.
bash "$ROOT/scripts/generate-secrets.sh" "$WORK/.env" >/dev/null
[ "$(value_of DOWNLOAD_SIGNING_SECRET)" = "$download" ] || fail "a generated DOWNLOAD_SIGNING_SECRET was regenerated"
[ "$(value_of USER_API_KEYS_ENCRYPTION_SECRET)" = "$user_keys" ] || fail "a generated USER_API_KEYS_ENCRYPTION_SECRET was regenerated"

# 6. Without the env file it says what to do instead of creating one.
if bash "$ROOT/scripts/generate-secrets.sh" "$WORK/absent.env" 2>/dev/null; then
    fail "a missing env file was not an error"
fi
[ ! -e "$WORK/absent.env" ] || fail "a missing env file was created"

# 7. A secret is set whenever dotenv, as the backend loads backend/.env,
#    gives it a non-empty value. Overwriting USER_API_KEYS_ENCRYPTION_SECRET
#    makes every saved provider API key unreadable, so each form below must
#    leave the file exactly as it was, apart from filling the placeholder
#    DOWNLOAD_SIGNING_SECRET in its own line, and a second run must change
#    nothing. Values are fake.
DOTENV="$ROOT/backend/node_modules/dotenv"
# What the backend would load for KEY, when backend dependencies are installed.
dotenv_says() {
    node -e '
        const parsed = require(process.argv[1]).parse(require("fs").readFileSync(process.argv[2]));
        process.stdout.write(parsed[process.argv[3]] ?? "<unset>");
    ' "$DOTENV" "$1" "$2"
}
have_dotenv() { command -v node >/dev/null 2>&1 && [ -d "$DOTENV" ]; }
CR=$'\r'
KEEP=fake-existing-encryption-secret-0123456789abcdef
PLACEHOLDER_DOWNLOAD="DOWNLOAD_SIGNING_SECRET=replace-with-a-random-32-byte-hex-string"

check_kept() {
    local name=$1 content=$2 before after_first
    printf '%s' "$content" >"$WORK/.env"
    before=$(cat "$WORK/.env"; printf x)
    if have_dotenv; then
        [ "$(dotenv_says "$WORK/.env" USER_API_KEYS_ENCRYPTION_SECRET)" = "$KEEP" ] \
            || fail "$name: fixture does not set the secret for dotenv"
    fi
    bash "$ROOT/scripts/generate-secrets.sh" "$WORK/.env" >"$WORK/out"
    grep -q "USER_API_KEYS_ENCRYPTION_SECRET: already set" "$WORK/out" \
        || fail "$name: an effectively set secret was not recognised"
    if have_dotenv; then
        [ "$(dotenv_says "$WORK/.env" USER_API_KEYS_ENCRYPTION_SECRET)" = "$KEEP" ] \
            || fail "$name: the secret the backend loads changed"
        [[ "$(dotenv_says "$WORK/.env" DOWNLOAD_SIGNING_SECRET)" =~ ^[0-9a-f]{64}$ ]] \
            || fail "$name: the placeholder DOWNLOAD_SIGNING_SECRET was not generated"
    fi
    # Only the placeholder line differs, in place: same line count and order.
    diff <(printf '%s' "${before%x}") "$WORK/.env" >"$WORK/diff" || true
    [ "$(grep -c '^[<>]' "$WORK/diff")" = "2" ] || fail "$name: lines other than the placeholder changed"
    grep -q "^< $PLACEHOLDER_DOWNLOAD" "$WORK/diff" || fail "$name: the placeholder line was not the one replaced"
    after_first=$(cat "$WORK/.env"; printf x)
    bash "$ROOT/scripts/generate-secrets.sh" "$WORK/.env" >/dev/null
    [ "$(cat "$WORK/.env"; printf x)" = "$after_first" ] || fail "$name: a second run changed the file"
}

check_kept "export prefix" "$PLACEHOLDER_DOWNLOAD
export USER_API_KEYS_ENCRYPTION_SECRET=$KEEP
"
check_kept "double quotes" "$PLACEHOLDER_DOWNLOAD
USER_API_KEYS_ENCRYPTION_SECRET=\"$KEEP\"
"
check_kept "single quotes" "$PLACEHOLDER_DOWNLOAD
USER_API_KEYS_ENCRYPTION_SECRET='$KEEP'
"
check_kept "backticks" "$PLACEHOLDER_DOWNLOAD
USER_API_KEYS_ENCRYPTION_SECRET=\`$KEEP\`
"
check_kept "spaces around =" "$PLACEHOLDER_DOWNLOAD
USER_API_KEYS_ENCRYPTION_SECRET = $KEEP
"
check_kept "quoted, spaces and export" "$PLACEHOLDER_DOWNLOAD
   export   USER_API_KEYS_ENCRYPTION_SECRET =  \"$KEEP\"   # set by the operator
"
check_kept "colon form" "$PLACEHOLDER_DOWNLOAD
USER_API_KEYS_ENCRYPTION_SECRET: $KEEP
"
check_kept "inline comment" "$PLACEHOLDER_DOWNLOAD
USER_API_KEYS_ENCRYPTION_SECRET=$KEEP # rotated 2026-01
"
check_kept "CRLF line endings" "$PLACEHOLDER_DOWNLOAD$CR
USER_API_KEYS_ENCRYPTION_SECRET=$KEEP$CR
SUPABASE_URL=http://127.0.0.1:54321$CR
"
check_kept "a later duplicate overrides the placeholder" "$PLACEHOLDER_DOWNLOAD
USER_API_KEYS_ENCRYPTION_SECRET=your-long-random-secret
USER_API_KEYS_ENCRYPTION_SECRET=$KEEP
"
check_kept "a commented-out placeholder after the value" "$PLACEHOLDER_DOWNLOAD
USER_API_KEYS_ENCRYPTION_SECRET=$KEEP
# USER_API_KEYS_ENCRYPTION_SECRET=your-long-random-secret
"
check_kept "no trailing newline" "$PLACEHOLDER_DOWNLOAD
USER_API_KEYS_ENCRYPTION_SECRET=$KEEP"
check_kept "UTF-8 byte order mark before the first key" $'\xef\xbb\xbf'"USER_API_KEYS_ENCRYPTION_SECRET=$KEEP
$PLACEHOLDER_DOWNLOAD
"
check_kept "a quoted value on a line after KEY=" "$PLACEHOLDER_DOWNLOAD
USER_API_KEYS_ENCRYPTION_SECRET=

  \"$KEEP\"
"

# A CRLF file keeps CRLF on the replaced line too.
printf '%s\r\nUSER_API_KEYS_ENCRYPTION_SECRET=%s\r\n' "$PLACEHOLDER_DOWNLOAD" "$KEEP" >"$WORK/.env"
bash "$ROOT/scripts/generate-secrets.sh" "$WORK/.env" >/dev/null
[ "$(grep -c $'\r$' "$WORK/.env")" = "2" ] || fail "CRLF line endings were not kept"

# 8. And a secret is unset when dotenv gives it nothing usable: only then is
#    it filled, in the line dotenv reads, or appended when no line assigns it.
check_filled() {
    local name=$1 content=$2 expected_lines=$3 value
    printf '%s' "$content" >"$WORK/.env"
    bash "$ROOT/scripts/generate-secrets.sh" "$WORK/.env" >"$WORK/out"
    grep -q "USER_API_KEYS_ENCRYPTION_SECRET: generated" "$WORK/out" || fail "$name: the secret was not generated"
    value=$(env_value "$WORK/.env" USER_API_KEYS_ENCRYPTION_SECRET)
    [[ "$value" =~ ^[0-9a-f]{64}$ ]] || fail "$name: the generated secret is not what the file now sets"
    if have_dotenv; then
        [ "$(dotenv_says "$WORK/.env" USER_API_KEYS_ENCRYPTION_SECRET)" = "$value" ] \
            || fail "$name: dotenv does not load the generated secret"
    fi
    [ "$(wc -l <"$WORK/.env" | tr -d ' ')" = "$expected_lines" ] || fail "$name: unexpected line count"
}

check_filled "only a commented-out value" "$PLACEHOLDER_DOWNLOAD
# USER_API_KEYS_ENCRYPTION_SECRET=$KEEP
" 3
grep -q "^# USER_API_KEYS_ENCRYPTION_SECRET=$KEEP\$" "$WORK/.env" || fail "a comment was rewritten"
check_filled "a quoted placeholder" "$PLACEHOLDER_DOWNLOAD
export USER_API_KEYS_ENCRYPTION_SECRET=\"your-long-random-secret\"
" 2
grep -q '^export USER_API_KEYS_ENCRYPTION_SECRET=[0-9a-f]\{64\}$' "$WORK/.env" || fail "the export prefix was dropped"
check_filled "a later empty duplicate" "$PLACEHOLDER_DOWNLOAD
USER_API_KEYS_ENCRYPTION_SECRET=$KEEP
USER_API_KEYS_ENCRYPTION_SECRET=
" 3
grep -q "^USER_API_KEYS_ENCRYPTION_SECRET=$KEEP\$" "$WORK/.env" || fail "an overridden earlier line was rewritten"
check_filled "a quoted placeholder on the line after KEY=" "$PLACEHOLDER_DOWNLOAD
USER_API_KEYS_ENCRYPTION_SECRET=
'your-long-random-secret'
" 2
check_filled "an empty value with a comment" "$PLACEHOLDER_DOWNLOAD
USER_API_KEYS_ENCRYPTION_SECRET= # fill me
" 2
check_filled "a key named only inside another key's multi-line value" "$PLACEHOLDER_DOWNLOAD
GOOGLE_VERTEX_CREDENTIALS_JSON=\"{
USER_API_KEYS_ENCRYPTION_SECRET=$KEEP
}\"
" 5
check_filled "no trailing newline" "$PLACEHOLDER_DOWNLOAD
SUPABASE_URL=http://127.0.0.1:54321" 3
grep -q '^SUPABASE_URL=http://127.0.0.1:54321$' "$WORK/.env" || fail "the last line was joined to the appended one"

# 9. The file keeps its permissions: secrets in a 0600 file must not become
#    readable by others. Covers both the in-place and the append path.
for mode in 600 640; do
    cp "$ROOT/backend/.env.example" "$WORK/.env"
    chmod "$mode" "$WORK/.env"
    bash "$ROOT/scripts/generate-secrets.sh" "$WORK/.env" >/dev/null
    [ "$(ls -l "$WORK/.env" | cut -c2-10)" = "$( [ "$mode" = 600 ] && echo 'rw-------' || echo 'rw-r-----')" ] \
        || fail "a $mode env file changed mode when a placeholder was replaced"
    printf 'SUPABASE_URL=http://127.0.0.1:54321\n' >"$WORK/.env"
    chmod "$mode" "$WORK/.env"
    bash "$ROOT/scripts/generate-secrets.sh" "$WORK/.env" >/dev/null
    [ "$(ls -l "$WORK/.env" | cut -c2-10)" = "$( [ "$mode" = 600 ] && echo 'rw-------' || echo 'rw-r-----')" ] \
        || fail "a $mode env file changed mode when a secret was appended"
done
# A file set_kv creates is private, and so is every staged copy, whatever
# the umask; none is left behind.
(
    umask 022
    rm -f "$WORK/new.env"
    set_kv "$WORK/new.env" SUPABASE_URL http://127.0.0.1:54321
    [ "$(ls -l "$WORK/new.env" | cut -c2-10)" = "rw-------" ] || fail "a new env file is not 0600"
    staged=$(new_staged_file "$WORK/.env")
    [ "$(ls -l "$staged" | cut -c2-10)" = "rw-------" ] || fail "the staged copy is not 0600"
    rm -f "$staged"
)
[ -z "$(find "$WORK" -name '.env.update.*')" ] || fail "a staged copy was left behind"

# 10. A local stack's Sentry events stay on the machine: an unset or empty
# DSN is pointed at the local sink, and one the operator chose is kept.
printf 'SENTRY_DSN=\n' >"$WORK/.env"
keep_sentry_local "$WORK/.env" 2 SENTRY_DSN NEXT_PUBLIC_SENTRY_DSN
[ "$(value_of SENTRY_DSN)" = "http://mike@localhost:9999/2" ] || fail "empty SENTRY_DSN was not pointed at the local sink"
[ "$(value_of NEXT_PUBLIC_SENTRY_DSN)" = "http://mike@localhost:9999/2" ] || fail "missing NEXT_PUBLIC_SENTRY_DSN was not pointed at the local sink"
printf 'SENTRY_DSN=https://key@o1.ingest.example/7\n' >"$WORK/.env"
keep_sentry_local "$WORK/.env" 1 SENTRY_DSN
[ "$(value_of SENTRY_DSN)" = "https://key@o1.ingest.example/7" ] || fail "an operator's SENTRY_DSN was overwritten"

# 5. The web app reads SENTRY_DSN before NEXT_PUBLIC_SENTRY_DSN. An operator
# who set only the second must not get a local SENTRY_DSN placed above it.
printf 'SENTRY_DSN=\nNEXT_PUBLIC_SENTRY_DSN=https://key@o1.ingest.example/8\n' >"$WORK/.env"
keep_sentry_local "$WORK/.env" 2 SENTRY_DSN NEXT_PUBLIC_SENTRY_DSN
[ -z "$(value_of SENTRY_DSN)" ] || fail "a local SENTRY_DSN was placed above the operator's NEXT_PUBLIC_SENTRY_DSN"
[ "$(value_of NEXT_PUBLIC_SENTRY_DSN)" = "https://key@o1.ingest.example/8" ] || fail "an operator's NEXT_PUBLIC_SENTRY_DSN was overwritten"
printf 'SENTRY_DSN=https://key@o1.ingest.example/9\n' >"$WORK/.env"
keep_sentry_local "$WORK/.env" 2 SENTRY_DSN NEXT_PUBLIC_SENTRY_DSN
[ -z "$(value_of NEXT_PUBLIC_SENTRY_DSN)" ] || fail "NEXT_PUBLIC_SENTRY_DSN was filled beside the operator's SENTRY_DSN"

echo "local-secrets: all checks passed"
