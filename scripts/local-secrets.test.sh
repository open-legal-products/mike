#!/usr/bin/env bash
# Regression test for scripts/lib/local-secrets.sh and
# scripts/generate-secrets.sh. No Docker needed; where `docker compose` is
# installed, the Supabase checks also compare against what Compose loads.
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
# A file everyone on the machine can read, as `cp .env.example .env` leaves
# it, is closed to them and keeps the owner's and the group's access.
cp "$ROOT/backend/.env.example" "$WORK/.env"
chmod 644 "$WORK/.env"
out=$(bash "$ROOT/scripts/generate-secrets.sh" "$WORK/.env")
[ "$(ls -l "$WORK/.env" | cut -c2-10)" = "rw-r-----" ] || fail "a 644 env file stayed readable by other users"
case "$out" in *"closed to other users"*) ;; *) fail "closing the env file to other users was not reported" ;; esac
# When it cannot be closed to them, as when the caller does not own it, the
# script stops before writing any secret to it and says how to close it.
SHIM="$WORK/shim"
mkdir -p "$SHIM"
printf '#!/bin/sh\n[ "$1" = o-rwx ] && exit 1\nexec %s "$@"\n' "$(command -v chmod)" >"$SHIM/chmod"
chmod +x "$SHIM/chmod"
cp "$ROOT/backend/.env.example" "$WORK/.env"
chmod 644 "$WORK/.env"
before=$(cat "$WORK/.env")
if PATH="$SHIM:$PATH" bash "$ROOT/scripts/generate-secrets.sh" "$WORK/.env" >/dev/null 2>"$WORK/err"; then
    fail "setup succeeded with an env file other users can still read"
fi
[ "$(cat "$WORK/.env")" = "$before" ] || fail "secrets were written to an env file other users can read"
grep -q "chmod o-rwx" "$WORK/err" || fail "the refusal did not say how to close the env file"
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

# 10. The compose-root .env gets its own object-store credentials in place of
#     the RustFS default (empty in the template, or set to it), and a second
#     run keeps them: storage and every client must keep one pair.
cp "$ROOT/.env.example" "$WORK/.env"
printf 'STORAGE_SECRET_KEY=rustfsadmin\n' >>"$WORK/.env"
out=$(generate_storage_credentials "$WORK/.env")
access=$(value_of STORAGE_ACCESS_KEY)
secret=$(value_of STORAGE_SECRET_KEY)
[[ "$access" =~ ^[0-9a-f]{20}$ ]] || fail "STORAGE_ACCESS_KEY was not generated"
[[ "$secret" =~ ^[0-9a-f]{40}$ ]] || fail "the default STORAGE_SECRET_KEY was not replaced"
case "$out" in *"$access"*|*"$secret"*) fail "a generated storage credential was printed" ;; esac
generate_storage_credentials "$WORK/.env" >/dev/null
[ "$(value_of STORAGE_ACCESS_KEY)" = "$access" ] && [ "$(value_of STORAGE_SECRET_KEY)" = "$secret" ] \
    || fail "storage credentials were regenerated"

# 11. The compose-root .env gets the bundled Supabase's own JWT secret and
#     two keys signed with it, which docker/supabase-guard.mjs accepts. The
#     published demo values count as unset, a second run keeps everything,
#     and keys that are already set are never stranded under a new secret.
#     Signing needs Node, like `npm run setup:secrets` itself.
# older_env FILE: an .env from before new installs did without Supabase.
older_env() {
    grep -v '^MIKE_POSTGRES_IMAGE=\|^SUPABASE_REPLICAS=\|^MIKE_DB_' "$ROOT/.env.example" >"$1"
}
guard_accepts() {
    SUPABASE_JWT_SECRET=$(value_of SUPABASE_JWT_SECRET) \
        SUPABASE_SECRET_KEY=$(value_of SUPABASE_SECRET_KEY) \
        SUPABASE_PUBLISHABLE_KEY=$(value_of SUPABASE_PUBLISHABLE_KEY) \
        node "$ROOT/docker/supabase-guard.mjs" 2>"$WORK/guard.err"
}
# The same, with the values Compose itself loads from the file and hands the
# guard, where `docker compose` is installed (it needs no daemon for this).
compose_guard_accepts() {
    [ "$HAVE_COMPOSE" = 1 ] || return 0
    docker compose -p local-secrets-test -f "$ROOT/docker-compose.yml" --env-file "$WORK/.env" \
        config --format json >"$WORK/compose.json" 2>"$WORK/guard.err" || return 1
    node -e '
        const { readFileSync } = require("node:fs");
        const { spawnSync } = require("node:child_process");
        const config = JSON.parse(readFileSync(process.argv[1], "utf8"));
        const env = { PATH: process.env.PATH, ...config.services["supabase-guard"].environment };
        const run = spawnSync(process.execPath, [process.argv[2]], { env, stdio: ["ignore", "ignore", "inherit"] });
        process.exit(run.status ?? 1);
    ' "$WORK/compose.json" "$ROOT/docker/supabase-guard.mjs" 2>"$WORK/guard.err"
}
HAVE_COMPOSE=0
if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
    HAVE_COMPOSE=1
else
    echo "local-secrets: SKIP comparison with what Compose loads (docker compose not found)"
fi
if command -v node >/dev/null 2>&1; then
    older_env "$WORK/.env"
    out=$(generate_supabase_keys "$WORK/.env")
    jwt_secret=$(value_of SUPABASE_JWT_SECRET)
    service_key=$(value_of SUPABASE_SECRET_KEY)
    anon_key=$(value_of SUPABASE_PUBLISHABLE_KEY)
    [[ "$jwt_secret" =~ ^[0-9a-f]{64}$ ]] || fail "SUPABASE_JWT_SECRET was not generated"
    { [ -n "$service_key" ] && [ -n "$anon_key" ] && [ "$service_key" != "$anon_key" ]; } \
        || fail "the Supabase keys were not signed"
    case "$out" in *"$jwt_secret"*|*"$service_key"*|*"$anon_key"*) fail "a Supabase secret or key was printed" ;; esac
    for key in SUPABASE_JWT_SECRET SUPABASE_SECRET_KEY SUPABASE_PUBLISHABLE_KEY; do
        [ "$(grep -c "^$key=" "$WORK/.env")" = "1" ] || fail "$key was appended instead of filled in place"
    done
    guard_accepts || fail "supabase-guard refused the generated keys: $(cat "$WORK/guard.err")"
    compose_guard_accepts || fail "supabase-guard refused what Compose loads: $(cat "$WORK/guard.err")"
    generate_supabase_keys "$WORK/.env" >/dev/null
    { [ "$(value_of SUPABASE_JWT_SECRET)" = "$jwt_secret" ] && [ "$(value_of SUPABASE_SECRET_KEY)" = "$service_key" ] \
        && [ "$(value_of SUPABASE_PUBLISHABLE_KEY)" = "$anon_key" ]; } \
        || fail "the Supabase secret or keys were regenerated"

    # The published demo secret and keys, pasted in, are all replaced.
    printf 'SUPABASE_JWT_SECRET=%s\n' "$SUPABASE_DEMO_JWT_SECRET" >"$WORK/.env"
    for entry in "${SUPABASE_DEMO_KEYS[@]}"; do
        printf '%s=%s\n' "${entry%%=*}" "${entry#*=*=}" >>"$WORK/.env"
    done
    generate_supabase_keys "$WORK/.env" >/dev/null
    [ "$(value_of SUPABASE_JWT_SECRET)" != "$SUPABASE_DEMO_JWT_SECRET" ] || fail "the demo JWT secret was kept"
    guard_accepts || fail "supabase-guard refused the keys that replaced the demo ones: $(cat "$WORK/guard.err")"
    compose_guard_accepts || fail "Compose loads a secret that did not sign the replacement keys: $(cat "$WORK/guard.err")"

    # So are the secret and keys of Supabase's self-hosting template, which
    # are published too. Its keys are other JWTs, told by their issuer.
    template_secret=your-$SUPABASE_DEMO_JWT_SECRET
    demo_jwt() {
        node -e '
            const { createHmac } = require("node:crypto");
            const part = (value) => Buffer.from(JSON.stringify(value, null, 2)).toString("base64url");
            const unsigned = `${part({ alg: "HS256", typ: "JWT" })}.${part({ role: process.argv[1], iss: "supabase-demo" })}`;
            console.log(`${unsigned}.${createHmac("sha256", process.argv[2]).update(unsigned).digest("base64url")}`);
        ' "$1" "$template_secret"
    }
    printf 'SUPABASE_JWT_SECRET=%s\nSUPABASE_PUBLISHABLE_KEY=%s\nSUPABASE_SECRET_KEY=%s\n' \
        "$template_secret" "$(demo_jwt anon)" "$(demo_jwt service_role)" >"$WORK/.env"
    generate_supabase_keys "$WORK/.env" >/dev/null || fail "the self-hosting template's values were not replaced"
    [[ "$(value_of SUPABASE_JWT_SECRET)" =~ ^[0-9a-f]{64}$ ]] || fail "the self-hosting template's JWT secret was kept"
    guard_accepts || fail "supabase-guard refused the keys that replaced the template's: $(cat "$WORK/guard.err")"
    # Left as the secret with no keys, it signs nothing.
    printf 'SUPABASE_JWT_SECRET=%s\n' "$template_secret" >"$WORK/.env"
    generate_supabase_keys "$WORK/.env" >/dev/null
    [ "$(value_of SUPABASE_JWT_SECRET)" != "$template_secret" ] || fail "keys were signed with the self-hosting template's JWT secret"
    guard_accepts || fail "supabase-guard refused the keys made in place of the template secret: $(cat "$WORK/guard.err")"

    # A JWT with any payload, signed with SECRET.
    jwt_of() {
        JWT_PAYLOAD=$1 JWT_SECRET=$2 node -e '
            const { createHmac } = require("node:crypto");
            const part = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
            const unsigned = `${part({ alg: "HS256", typ: "JWT" })}.${part(JSON.parse(process.env.JWT_PAYLOAD))}`;
            console.log(`${unsigned}.${createHmac("sha256", process.env.JWT_SECRET).update(unsigned).digest("base64url")}`);
        '
    }

    # Only the payload's own issuer marks a demo key: an operator's key with
    # "supabase-demo" in a nested claim is kept.
    custom=$(jwt_of '{"iss":"supabase","role":"anon","app_metadata":{"iss":"supabase-demo"}}' "$KEEP")
    printf 'SUPABASE_JWT_SECRET=%s\nSUPABASE_PUBLISHABLE_KEY=%s\n' "$KEEP" "$custom" >"$WORK/.env"
    generate_supabase_keys "$WORK/.env" >/dev/null || fail "setup failed beside a key with a nested supabase-demo claim"
    [ "$(value_of SUPABASE_PUBLISHABLE_KEY)" = "$custom" ] || fail "a key with a nested supabase-demo claim was replaced"
    guard_accepts || fail "supabase-guard refused an operator's key with a nested claim: $(cat "$WORK/guard.err")"

    # A key of the operator's own that the guard would refuse is kept, and
    # setup fails with the fix instead of leaving docker compose up to fail.
    # Following the fix, deleting the key and running again, repairs it.
    for problem in expired other-secret; do
        case $problem in
            expired)
                key=$(jwt_of '{"iss":"supabase","role":"service_role","exp":1}' "$KEEP")
                reason="SUPABASE_SECRET_KEY has expired: delete it" ;;
            other-secret)
                key=$(jwt_of '{"iss":"supabase","role":"service_role"}' "other-$KEEP")
                reason="SUPABASE_SECRET_KEY is not signed with SUPABASE_JWT_SECRET: set SUPABASE_JWT_SECRET" ;;
        esac
        printf 'SUPABASE_JWT_SECRET=%s\nSUPABASE_SECRET_KEY=%s\n' "$KEEP" "$key" >"$WORK/.env"
        if generate_supabase_keys "$WORK/.env" >/dev/null 2>"$WORK/err"; then
            fail "setup succeeded with a SUPABASE_SECRET_KEY the guard refuses ($problem)"
        fi
        [ "$(value_of SUPABASE_SECRET_KEY)" = "$key" ] || fail "an operator's SUPABASE_SECRET_KEY was replaced ($problem)"
        grep -qF "$reason" "$WORK/err" || fail "setup did not name the problem and its fix ($problem): $(cat "$WORK/err")"
        if grep -qF -e "$KEEP" -e "eyJ" "$WORK/err"; then fail "the refusal printed a secret or key ($problem)"; fi
        grep -v '^SUPABASE_SECRET_KEY=' "$WORK/.env" >"$WORK/.env.next" && mv "$WORK/.env.next" "$WORK/.env"
        generate_supabase_keys "$WORK/.env" >/dev/null || fail "following the fix did not repair the keys ($problem): $(cat "$WORK/err")"
        guard_accepts || fail "supabase-guard refused the keys after the fix ($problem): $(cat "$WORK/guard.err")"
    done

    # A value Compose reads and this script cannot is left to the guard at
    # start, and the output says so. Compose resolves a `$` reference in the
    # file, takes a name set in the shell before the file, and reads a secret
    # that is not plain in its own way.
    svc=$(jwt_of '{"iss":"supabase","role":"service_role"}' "$KEEP")
    anon=$(jwt_of '{"iss":"supabase","role":"anon"}' "$KEEP")
    printf 'SUPABASE_JWT_SECRET=%s\nREAL_SERVICE_KEY=%s\nSUPABASE_SECRET_KEY=${REAL_SERVICE_KEY}\nSUPABASE_PUBLISHABLE_KEY=%s\n' \
        "$KEEP" "$svc" "$anon" >"$WORK/.env"
    out=$(generate_supabase_keys "$WORK/.env") || fail "setup failed on a key Compose resolves from a reference"
    case "$out" in *"not checked, because Compose resolves"*) ;; *) fail "setup did not say it left a referenced key to the guard" ;; esac
    compose_guard_accepts || fail "Compose does not resolve the referenced key to one the guard accepts: $(cat "$WORK/guard.err")"

    printf 'SUPABASE_JWT_SECRET=%s\nSUPABASE_SECRET_KEY=%s\nSUPABASE_PUBLISHABLE_KEY=%s\n' "$KEEP" "$svc" "$anon" >"$WORK/.env"
    before=$(cat "$WORK/.env")
    out=$(SUPABASE_SECRET_KEY=stale-export generate_supabase_keys "$WORK/.env") || fail "setup failed beside a shell value it cannot check"
    case "$out" in *"SUPABASE_SECRET_KEY is set in this shell to another value"*) ;; *) fail "setup did not say a shell value overrides the file" ;; esac
    [ "$(cat "$WORK/.env")" = "$before" ] || fail "a shell value changed the env file"
    # A secret set only in the shell: nothing is generated beside it, whether
    # the file has keys signed with it or none, since Compose would verify
    # with the shell's secret.
    for file_keys in kept none; do
        if [ "$file_keys" = kept ]; then
            printf 'SUPABASE_SECRET_KEY=%s\nSUPABASE_PUBLISHABLE_KEY=%s\n' "$svc" "$anon" >"$WORK/.env"
        else
            older_env "$WORK/.env"
        fi
        before=$(cat "$WORK/.env")
        out=$(SUPABASE_JWT_SECRET=$KEEP generate_supabase_keys "$WORK/.env" 2>"$WORK/err") \
            || fail "setup failed beside a secret set in the shell ($file_keys keys): $(cat "$WORK/err")"
        [ "$(cat "$WORK/.env")" = "$before" ] || fail "setup wrote Supabase values beside a secret set in the shell ($file_keys keys)"
        case "$out" in *"not generated or checked, because SUPABASE_JWT_SECRET is set in this shell"*) ;; *) fail "setup did not say why it wrote nothing ($file_keys keys)" ;; esac
    done
    out=$(SUPABASE_SECRET_KEY=$svc generate_supabase_keys "$WORK/.env") || fail "setup refused a shell value equal to the file's"
    case "$out" in *"not checked"*) fail "a shell value equal to the file's was not checked" ;; esac

    printf 'SUPABASE_JWT_SECRET=%s#tail\nSUPABASE_SECRET_KEY=%s\nSUPABASE_PUBLISHABLE_KEY=%s\n' "$KEEP" \
        "$(jwt_of '{"iss":"supabase","role":"service_role"}' "$KEEP#tail")" \
        "$(jwt_of '{"iss":"supabase","role":"anon"}' "$KEEP#tail")" >"$WORK/.env"
    out=$(generate_supabase_keys "$WORK/.env") || fail "setup failed beside a secret it cannot read as Compose does"
    case "$out" in *"not checked, because Compose may read SUPABASE_JWT_SECRET"*) ;; *) fail "setup did not say it left the keys to the guard" ;; esac
    compose_guard_accepts || fail "Compose does not read the secret that signed the keys: $(cat "$WORK/guard.err")"

    # An operator's own secret signs the missing keys and is kept.
    printf 'SUPABASE_JWT_SECRET=%s\nSUPABASE_SECRET_KEY=\n' "$KEEP" >"$WORK/.env"
    generate_supabase_keys "$WORK/.env" >/dev/null
    [ "$(value_of SUPABASE_JWT_SECRET)" = "$KEEP" ] || fail "an operator's SUPABASE_JWT_SECRET was replaced"
    guard_accepts || fail "keys signed with an operator's secret were refused: $(cat "$WORK/guard.err")"
    compose_guard_accepts || fail "Compose loads an operator's secret that did not sign the keys: $(cat "$WORK/guard.err")"

    # Quoted plainly, the operator's secret reads the same to both.
    for quote in "'" '"'; do
        printf 'export SUPABASE_JWT_SECRET=%s%s%s\n' "$quote" "$KEEP" "$quote" >"$WORK/.env"
        generate_supabase_keys "$WORK/.env" >/dev/null || fail "a $quote-quoted operator secret was refused"
        guard_accepts || fail "keys signed with a $quote-quoted secret were refused: $(cat "$WORK/guard.err")"
        compose_guard_accepts || fail "Compose loads a $quote-quoted secret that did not sign the keys: $(cat "$WORK/guard.err")"
    done

    # A secret this script would read differently from Compose signs nothing
    # and leaves the file alone: Compose keeps a `#` with no blank before it,
    # expands `$`, and decodes escapes in double quotes.
    for line in "SUPABASE_JWT_SECRET=$KEEP#tail" "SUPABASE_JWT_SECRET=$KEEP\$HOME" \
        "SUPABASE_JWT_SECRET=\"$KEEP\\n\""; do
        printf '%s\n' "$line" >"$WORK/.env"
        before=$(cat "$WORK/.env")
        if generate_supabase_keys "$WORK/.env" >/dev/null 2>"$WORK/err"; then
            fail "keys were signed with a secret Compose reads differently: $line"
        fi
        [ "$(cat "$WORK/.env")" = "$before" ] || fail "the env file changed under a secret Compose reads differently: $line"
        grep -q "Compose may read SUPABASE_JWT_SECRET" "$WORK/err" || fail "the refusal did not say why: $line"
    done

    # Keys without the secret that signed them: nothing is generated, the
    # file is untouched, and the operator is told what to set.
    printf 'SUPABASE_SECRET_KEY=operator-service-role-key\n' >"$WORK/.env"
    before=$(cat "$WORK/.env")
    if generate_supabase_keys "$WORK/.env" >/dev/null 2>"$WORK/err"; then
        fail "a JWT secret was generated under keys that are already set"
    fi
    [ "$(cat "$WORK/.env")" = "$before" ] || fail "the env file changed under keys that are already set"
    grep -q "SUPABASE_JWT_SECRET: not generated" "$WORK/err" || fail "the refusal did not say what to set"

    # 12. `npm run setup:secrets` (no path) serves every layout Compose
    #     accepts. Both files: each gets its own values. Only the compose-root
    #     .env: it gets the backend's secrets too, since Compose hands that
    #     file to the backend. Only backend/.env: nothing for Compose is
    #     written, and the output says how to get it.
    checkout() {
        rm -rf "$WORK/repo"
        mkdir -p "$WORK/repo/scripts/lib" "$WORK/repo/backend" "$WORK/repo/docker"
        cp "$ROOT/scripts/generate-secrets.sh" "$WORK/repo/scripts/"
        cp "$ROOT/scripts/lib/local-secrets.sh" "$ROOT/scripts/lib/supabase-keys.mjs" "$WORK/repo/scripts/lib/"
        cp "$ROOT/docker/supabase-guard.mjs" "$WORK/repo/docker/"
    }
    in_repo() { env_value "$WORK/repo/$1" "$2"; }
    checkout
    cp "$ROOT/.env.example" "$WORK/repo/.env"
    cp "$ROOT/backend/.env.example" "$WORK/repo/backend/.env"
    bash "$WORK/repo/scripts/generate-secrets.sh" >/dev/null || fail "setup failed with both env files"
    [[ "$(in_repo backend/.env DOWNLOAD_SIGNING_SECRET)" =~ ^[0-9a-f]{64}$ ]] || fail "backend/.env did not get the backend's secrets"
    [[ "$(in_repo backend/.env AUTH_SESSION_SECRET)" =~ ^[0-9a-f]{64}$ ]] || fail "backend/.env did not get the sign-in's secret"
    [ -z "$(in_repo .env DOWNLOAD_SIGNING_SECRET)$(in_repo .env AUTH_SESSION_SECRET)" ] || fail "the backend's secrets were also written to the compose-root .env"
    [ -z "$(in_repo .env SUPABASE_JWT_SECRET)$(in_repo .env SUPABASE_SECRET_KEY)" ] || fail "a new install got Supabase keys"
    MIKE_POSTGRES_IMAGE=$(in_repo .env MIKE_POSTGRES_IMAGE) node "$ROOT/docker/supabase-guard.mjs" || fail "supabase-guard stops a new install"
    before=$(cat "$WORK/repo/.env" "$WORK/repo/backend/.env")
    bash "$WORK/repo/scripts/generate-secrets.sh" >/dev/null || fail "a second setup failed"
    [ "$(cat "$WORK/repo/.env" "$WORK/repo/backend/.env")" = "$before" ] || fail "a second setup changed a secret"

    # An older install, whose backend/.env says nothing of the sign-in either.
    checkout
    older_env "$WORK/repo/.env"
    grep -v '^AUTH_DRIVER=\|^AUTH_SESSION_SECRET=' "$ROOT/backend/.env.example" >"$WORK/repo/backend/.env"
    bash "$WORK/repo/scripts/generate-secrets.sh" >/dev/null || fail "setup failed for an older install"
    [[ "$(in_repo .env SUPABASE_JWT_SECRET)" =~ ^[0-9a-f]{64}$ ]] || fail "an older install did not get the Supabase secret"
    ! grep -q '^AUTH_SESSION_SECRET=' "$WORK/repo/.env" "$WORK/repo/backend/.env" || fail "an older install got a secret for the built-in sign-in"

    # The compose-root .env is closed to other users before anything is
    # written to it, so a setup that stops there leaves no secret readable.
    checkout
    cp "$ROOT/.env.example" "$WORK/repo/.env"
    cp "$ROOT/backend/.env.example" "$WORK/repo/backend/.env"
    chmod 600 "$WORK/repo/backend/.env"
    chmod 644 "$WORK/repo/.env"
    before=$(cat "$WORK/repo/.env")
    if PATH="$SHIM:$PATH" bash "$WORK/repo/scripts/generate-secrets.sh" >/dev/null 2>"$WORK/err"; then
        fail "setup succeeded with a compose-root .env other users can still read"
    fi
    [ "$(cat "$WORK/repo/.env")" = "$before" ] || fail "secrets were written to a compose-root .env other users can read"

    checkout
    cp "$ROOT/.env.example" "$WORK/repo/.env"
    bash "$WORK/repo/scripts/generate-secrets.sh" >/dev/null || fail "setup failed with only the compose-root .env"
    [[ "$(in_repo .env DOWNLOAD_SIGNING_SECRET)" =~ ^[0-9a-f]{64}$ ]] || fail "a root-only install did not get the backend's secrets"
    [[ "$(in_repo .env AUTH_SESSION_SECRET)" =~ ^[0-9a-f]{64}$ ]] || fail "a root-only install did not get the sign-in's secret"
    [ ! -e "$WORK/repo/backend/.env" ] || fail "a root-only install was given a backend/.env"

    checkout
    cp "$ROOT/backend/.env.example" "$WORK/repo/backend/.env"
    out=$(bash "$WORK/repo/scripts/generate-secrets.sh") || fail "setup failed with only backend/.env"
    [ ! -e "$WORK/repo/.env" ] || fail "a compose-root .env was created unasked"
    case "$out" in *"cp .env.example .env"*) ;; *) fail "setup did not say how to get the Compose values" ;; esac

    checkout
    if bash "$WORK/repo/scripts/generate-secrets.sh" >/dev/null 2>"$WORK/err"; then
        fail "setup succeeded with no env file at all"
    fi
    grep -q "cp backend/.env.example backend/.env" "$WORK/err" || fail "setup did not say which file to create"
else
    echo "local-secrets: SKIP Supabase key checks (node not found)"
fi

# 13. Today's .env.example asks for plain Postgres, so its logins get
#     passwords of their own that a connection URL can hold, the one requests
#     act on with MIKE_USER_MODE among them. A second run keeps them: the
#     owner's cannot be changed from here once the database exists.
cp "$ROOT/.env.example" "$WORK/.env"
[ -n "$(value_of MIKE_POSTGRES_IMAGE)" ] || fail ".env.example no longer gives a new install plain Postgres"
[ "$(value_of SUPABASE_REPLICAS)" = 0 ] || fail ".env.example starts Supabase on plain Postgres"
out=$(generate_database_passwords "$WORK/.env")
passwords=""
for key in MIKE_DB_OWNER_PASSWORD MIKE_DB_APP_PASSWORD MIKE_DB_AUTH_PASSWORD MIKE_DB_ACCOUNTS_PASSWORD MIKE_DB_USER_PASSWORD; do
    password=$(value_of "$key")
    [[ "$password" =~ ^[0-9a-f]{48}$ ]] || fail "$key was not generated"
    case "$out" in *"$password"*) fail "$key was printed" ;; esac
    case "$passwords" in *"$password"*) fail "$key is not a password of its own" ;; esac
    passwords="$passwords $password"
done
generated=$(cat "$WORK/.env")
generate_database_passwords "$WORK/.env" >/dev/null
[ "$(cat "$WORK/.env")" = "$generated" ] || fail "database passwords were regenerated"
# An install made before the fifth existed gets it, and keeps its four.
grep -v '^MIKE_DB_USER_PASSWORD=' "$ROOT/.env.example" >"$WORK/.env"
for key in MIKE_DB_OWNER_PASSWORD MIKE_DB_APP_PASSWORD MIKE_DB_AUTH_PASSWORD MIKE_DB_ACCOUNTS_PASSWORD; do
    set_kv "$WORK/.env" "$key" "kept-$key"
done
generate_database_passwords "$WORK/.env" >/dev/null
for key in MIKE_DB_OWNER_PASSWORD MIKE_DB_APP_PASSWORD MIKE_DB_AUTH_PASSWORD MIKE_DB_ACCOUNTS_PASSWORD; do
    [ "$(value_of "$key")" = "kept-$key" ] || fail "$key of an existing install was changed"
done
[[ "$(value_of MIKE_DB_USER_PASSWORD)" =~ ^[0-9a-f]{48}$ ]] || fail "an existing install did not get the password of the login requests act on"
[ -z "$(value_of MIKE_USER_MODE)" ] || fail "setup turned MIKE_USER_MODE on"
# Docker Compose would create the database with a value from the shell, and the
# file would hold another when the shell is gone.
cp "$ROOT/.env.example" "$WORK/.env"
before=$(cat "$WORK/.env")
out=$(MIKE_DB_OWNER_PASSWORD=from-the-shell generate_database_passwords "$WORK/.env") || fail "setup failed beside a database password in the shell"
case "$out" in *"MIKE_DB_OWNER_PASSWORD is set in this shell to another value"*) ;; *) fail "setup did not say a shell value overrides the owner's password: $out" ;; esac
case "$out" in *from-the-shell*) fail "the shell's database password was printed" ;; esac
[ "$(cat "$WORK/.env")" = "$before" ] || fail "a database password was generated beside another in the shell"

# 14. An .env from before these settings is not touched: a password in it would
#     put the install on another driver, or lock it out of its own database.
older_env "$WORK/.env"
before=$(cat "$WORK/.env")
generate_database_passwords "$WORK/.env" >/dev/null
[ "$(cat "$WORK/.env")" = "$before" ] || fail "an older install's .env was changed"
printf 'MIKE_POSTGRES_IMAGE=\n' >"$WORK/.env"
generate_database_passwords "$WORK/.env" >/dev/null
[ "$(cat "$WORK/.env")" = "MIKE_POSTGRES_IMAGE=" ] || fail "an emptied MIKE_POSTGRES_IMAGE got passwords"

# 15. The gate secret, only where the file asks for requests to act as their
#     user through the Supabase Data API, and never twice.
printf 'SUPABASE_URL=https://project.supabase.co\n' >"$WORK/.env"
before=$(cat "$WORK/.env")
generate_gate_secret "$WORK/.env" >/dev/null
[ "$(cat "$WORK/.env")" = "$before" ] || fail "a gate secret was generated with the mode off"
for direct in 'DB_DRIVER=postgres' 'MIKE_DATABASE_URL=postgres://mike_app:x@db/mike' 'MIKE_USER_DATABASE_URL=postgres://mike_user:x@db/mike' 'MIKE_POSTGRES_IMAGE=postgres:17-trixie'; do
    printf 'DB_ACCESS_MODE=user\n%s\n' "$direct" >"$WORK/.env"
    generate_gate_secret "$WORK/.env" >/dev/null
    [ -z "$(value_of SUPABASE_GATE_SECRET)" ] || fail "a gate secret was generated for the direct connection ($direct)"
done
printf 'DB_ACCESS_MODE= User \nSUPABASE_GATE_SECRET=\n' >"$WORK/.env"
out=$(generate_gate_secret "$WORK/.env")
gate=$(value_of SUPABASE_GATE_SECRET)
[[ "$gate" =~ ^[0-9a-f]{64}$ ]] || fail "no gate secret was generated for DB_ACCESS_MODE=user"
case "$out" in *"$gate"*) fail "the gate secret was printed" ;; esac
generate_gate_secret "$WORK/.env" >/dev/null
[ "$(value_of SUPABASE_GATE_SECRET)" = "$gate" ] || fail "the gate secret was regenerated"

# 16. scripts/user-mode-setup.sh registers what the file's drivers need, and
#     nothing else: it hands migrate.sh the values in its environment.
cat >"$WORK/migrate-stub.sh" <<'STUB'
#!/usr/bin/env bash
printf 'migrate %s' "$1"
for name in SUPABASE_GATE_SECRET AUTH_SESSION_SECRET AUTH_SESSION_MAX_DAYS SUPABASE_JWT_SECRET; do
    [ -z "${!name:-}" ] || printf ' %s' "$name"
done
printf ' args=%s\n' "$#"
STUB
user_mode_setup() { DATABASE_URL=postgres://owner@db/mike MIGRATE_SH="$WORK/migrate-stub.sh" bash "$ROOT/scripts/user-mode-setup.sh" "$WORK/.env" 2>&1; }
refused() {
    local out
    if out=$(user_mode_setup); then fail "user-mode-setup ran with $1: $out"; fi
    case "$out" in *"$2"*) ;; *) fail "user-mode-setup, with $1, said: $out" ;; esac
    case "$out" in *migrate*) fail "user-mode-setup registered something with $1" ;; esac
}
printf 'SUPABASE_URL=https://project.supabase.co\n' >"$WORK/.env"
refused "the mode off" "does not say DB_ACCESS_MODE=user"
# Through Supabase: the gate secret, made if missing and kept on a second run.
printf 'DB_ACCESS_MODE=user\nSUPABASE_URL=https://project.supabase.co\n' >"$WORK/.env"
out=$(user_mode_setup) || fail "user-mode-setup failed through Supabase: $out"
case "$out" in *"migrate gate SUPABASE_GATE_SECRET args=1"*) ;; *) fail "the gate secret was not registered: $out" ;; esac
gate=$(value_of SUPABASE_GATE_SECRET)
[[ "$gate" =~ ^[0-9a-f]{64}$ ]] || fail "user-mode-setup made no gate secret"
case "$out" in *"$gate"*) fail "user-mode-setup printed the gate secret" ;; esac
user_mode_setup >/dev/null
[ "$(value_of SUPABASE_GATE_SECRET)" = "$gate" ] || fail "user-mode-setup replaced the gate secret"
# Directly, with the built-in sign-in: the login requests act on, made by the
# prelude with the passwords the file's URLs hold once each has logged in; then
# the session secret and how long a session lasts.
mkdir -p "$WORK/bin"
cat >"$WORK/bin/psql" <<'STUB'
#!/usr/bin/env bash
# Logs in as whoever the URL names unless told to refuse; keeps what the owner is sent.
case "$*" in
    *"select current_user"*) [ -z "${PSQL_REFUSES:-}" ] || exit 2; printf '%s\n' "$1" | sed 's|^postgres://\([^@]*\)@.*|\1|' ;;
    *) { printf 'passwords %s %s %s\n' "$MIKE_APP_PASSWORD" "$MIKE_AUTH_PASSWORD" "$MIKE_ACCOUNTS_PASSWORD"; cat; } >"$PSQL_SENT" ;;
esac
STUB
chmod +x "$WORK/bin/psql"
with_psql() { PATH="$WORK/bin:$PATH" PSQL_SENT="$WORK/psql-sent" "$@"; }
direct_env() {
    printf 'DB_ACCESS_MODE=user\nAUTH_DRIVER=builtin\nMIKE_DATABASE_URL=postgres://mike_app:app%%40pw@db:5432/mike?sslmode=require\n' >"$WORK/.env"
    printf 'MIKE_AUTH_DATABASE_URL=postgres://mike_auth:authpw@db:5432/mike\nMIKE_ACCOUNTS_DATABASE_URL=postgres://mike_accounts:accountspw@db:5432/mike\n' >>"$WORK/.env"
}
printf 'DB_ACCESS_MODE=user\nAUTH_DRIVER=builtin\nMIKE_DATABASE_URL=postgres://mike_app:x@db/mike\n' >"$WORK/.env"
with_psql refused "no URL for the accounts' logins" "could not read mike_app, mike_auth and mike_accounts"
direct_env
before=$(cat "$WORK/.env")
PSQL_REFUSES=1 with_psql refused "a password that does not log in" "Nothing was changed"
[ "$(cat "$WORK/.env")" = "$before" ] && [ ! -e "$WORK/psql-sent" ] || fail "user-mode-setup changed something after a login failed"
with_psql refused "no session secret" "AUTH_SESSION_SECRET is not set"
user_url=$(value_of MIKE_USER_DATABASE_URL)
[[ "$user_url" =~ ^postgres://mike_user:[0-9a-f]{48}@db:5432/mike\?sslmode=require$ ]] || fail "MIKE_USER_DATABASE_URL was not written beside the data's: $user_url"
[ "$(head -1 "$WORK/psql-sent")" = "passwords app@pw authpw accountspw" ] || fail "the prelude was not given the passwords the logins have"
grep -q '^\\set mike_user_password `printenv MIKE_USER_PASSWORD`$' "$WORK/psql-sent" && grep -q '^\\set auth_driver builtin$' "$WORK/psql-sent" ||
    fail "the prelude was not asked for the login requests act on"
grep -q 'create role mike_user' "$WORK/psql-sent" || fail "what the owner was sent is not the prelude"
! grep -q 'app@pw\|authpw\|accountspw' <(tail -n +2 "$WORK/psql-sent") || fail "a password was written into what psql was sent"
rm "$WORK/psql-sent"
printf 'AUTH_SESSION_SECRET=%s\nAUTH_SESSION_MAX_DAYS=14\n' "$(openssl rand -hex 32)" >>"$WORK/.env"
out=$(with_psql user_mode_setup) || fail "user-mode-setup failed with the built-in sign-in: $out"
case "$out" in *"migrate session-secret AUTH_SESSION_SECRET AUTH_SESSION_MAX_DAYS args=1"*) ;; *) fail "the session secret was not registered: $out" ;; esac
[ "$(value_of MIKE_USER_DATABASE_URL)" = "$user_url" ] && [ ! -e "$WORK/psql-sent" ] || fail "user-mode-setup made the login a second time"
[ -z "$(value_of SUPABASE_GATE_SECRET)" ] || fail "user-mode-setup made a gate secret for the direct connection"
# Directly, with Supabase Auth: GoTrue's signing secret, from the shell only.
printf 'DB_ACCESS_MODE=user\nDB_DRIVER=postgres\nMIKE_USER_DATABASE_URL=postgres://mike_user:x@db/mike\n' >"$WORK/.env"
refused "no signing secret" "SUPABASE_JWT_SECRET is not set"
out=$(SUPABASE_JWT_SECRET=$(openssl rand -hex 32) user_mode_setup) || fail "user-mode-setup failed with Supabase Auth: $out"
case "$out" in *"migrate jwt-secret SUPABASE_JWT_SECRET args=1"*) ;; *) fail "the signing secret was not registered: $out" ;; esac

echo "local-secrets: all checks passed"
