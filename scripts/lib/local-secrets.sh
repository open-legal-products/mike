# Shared by scripts/e2e-local-stack.sh, scripts/generate-secrets.sh and their
# test. Source it; do not run it.
#
# set_kv sets one KEY=value in an env file: it rewrites the assignment that
# is in effect, or appends one.
# fill_placeholder_secrets gives a local checkout the throwaway secrets CI
# uses (.github/workflows/e2e.yml) wherever the file still carries the
# template placeholder or no value at all; runtimeConfig.ts refuses the
# placeholders at boot. A real value already in the file is left alone.
#
# The file is read the way the backend reads it: dotenv (`import
# "dotenv/config"`, backend/package.json) with its default options. A
# commented-out line does not count; `export KEY=...`, `KEY = value`,
# `KEY: value`, quoted and multi-line values, a quoted value that starts on
# a line after `KEY=`, a UTF-8 byte order mark and CRLF line endings do, and
# the last assignment of a key is the one in effect.
#
# All functions are safe under `set -euo pipefail`: a key that is absent
# from the file is the normal first-run case, not an error.

# The assignment of KEY in FILE that dotenv uses, as one tab-separated line:
#   first-line  last-line  export(0|1)  kind(single|multi)  value
# or nothing when no line assigns KEY. `value` is the unquoted value of a
# single-line assignment; a multi-line value is not printed.
dotenv_assignment() {
    local file=$1 key=$2
    [ -f "$file" ] || return 0
    awk -v want="$key" '
        { sub(/\r$/, ""); line[NR] = $0 }
        function trim(s) { sub(/^[ \t\f\v]+/, "", s); sub(/[ \t\f\v]+$/, "", s); return s }
        # Closing quote q in s at or after start, followed only by blanks or a
        # comment. Like dotenv, the search stops at the first unescaped quote.
        # Sets broke when it stopped without finding one.
        function closing(s, q, start, prev,   i, found) {
            found = 0; broke = 0
            for (i = start; i <= length(s); i++) {
                if (substr(s, i, 1) != q) continue
                if (substr(s, i + 1) ~ /^[ \t\f\v]*(#.*)?$/) found = i
                if ((i == 1 ? prev : substr(s, i - 1, 1)) != "\\") { if (!found) broke = 1; return found }
            }
            return found
        }
        END {
            hit = 0
            for (n = 1; n <= NR; n++) {
                s = line[n]
                if (n == 1 && index(s, "\357\273\277") == 1) s = substr(s, length("\357\273\277") + 1)
                sub(/^[ \t\f\v]+/, "", s)
                if (s == "" || substr(s, 1, 1) == "#") continue
                exported = 0
                if (match(s, /^export[ \t\f\v]+[A-Za-z0-9_.-]/)) {
                    exported = 1
                    s = substr(s, RLENGTH)
                }
                if (!match(s, /^[A-Za-z0-9_.-]+/)) continue
                k = substr(s, 1, RLENGTH)
                rest = substr(s, RLENGTH + 1)
                if (match(rest, /^:[ \t\f\v]/)) {
                    rest = substr(rest, 2)
                } else {
                    sub(/^[ \t\f\v]+/, "", rest)
                    if (substr(rest, 1, 1) != "=") continue
                    rest = substr(rest, 2)
                }
                v = rest
                sub(/^[ \t\f\v]+/, "", v)
                # Nothing after `=`: dotenv takes a quoted value that starts
                # on a later line, past blank lines.
                start = n
                if (v == "") {
                    for (m = n + 1; m <= NR && line[m] ~ /^[ \t\f\v]*$/; m++) ;
                    t = line[m]
                    sub(/^[ \t\f\v]+/, "", t)
                    if (m <= NR && t ~ /^["\047`]/) { v = t; start = m }
                }
                q = substr(v, 1, 1)
                last = n; kind = "single"; value = ""; quoted = 0
                if (q == "\"" || q == "\047" || q == "`") {
                    body = substr(v, 2)
                    end = closing(body, q, 1, q)
                    if (end) {
                        value = substr(body, 1, end - 1); quoted = 1; last = start
                    } else if (!broke) {
                        for (m = start + 1; m <= NR; m++) {
                            end = closing(line[m], q, 1, "\n")
                            if (end) { last = m; kind = "multi"; quoted = 1; break }
                            if (broke) break
                        }
                    }
                }
                if (!quoted) {
                    value = rest
                    hash = index(value, "#")
                    if (hash) value = substr(value, 1, hash - 1)
                    value = trim(value)
                }
                if (k == want) {
                    hit = 1
                    found = n "\t" last "\t" exported "\t" kind "\t" (kind == "multi" ? "" : value)
                }
                n = last
            }
            if (hit) print found
        }
    ' "$file"
}

# The value of KEY in FILE that dotenv uses, or empty when the key is
# missing. A multi-line value prints as nothing.
env_value() {
    dotenv_assignment "$1" "$2" | cut -f5-
}

# A private (0600) temp file beside FILE for its new content, so no copy of
# the secrets is ever readable by others.
new_staged_file() {
    local staged
    staged=$(mktemp "$(dirname "$1")/.env.update.XXXXXX" 2>/dev/null || mktemp) || return 1
    chmod 600 "$staged" && printf '%s\n' "$staged"
}

# Copy STAGED's content into FILE, keeping FILE itself: its mode, owner and
# any link to it. A missing FILE is created 0600.
commit_staged_file() {
    local staged=$1 file=$2
    [ -e "$file" ] || (umask 077 && : >"$file")
    if ! cat "$staged" >"$file"; then
        echo "Could not write $file; its intended content is in $staged" >&2
        return 1
    fi
    rm -f "$staged"
}

# Every other line, and the order of the lines, stays as it was. An
# appended line uses the file's line ending.
set_kv() {
    local file=$1 key=$2 value=$3 found first last exported prefix="" eol="" staged
    found=$(dotenv_assignment "$file" "$key")
    if [ -f "$file" ] && head -1 "$file" | grep -q $'\r$'; then
        eol=$'\r'
    fi
    staged=$(new_staged_file "$file") || return 1
    if [ -n "$found" ]; then
        IFS=$'\t' read -r first last exported _ <<<"$found"
        [ "$exported" = 1 ] && prefix="export "
        local final_newline=1
        [ -z "$(tail -c 1 "$file")" ] || final_newline=0
        SET_KV_LINE="${prefix}${key}=${value}" awk -v first="$first" -v last="$last" \
            -v final_newline="$final_newline" '
            function emit(s) { printf "%s%s", (emitted++ ? "\n" : ""), s }
            NR == first { cr = sub(/\r$/, ""); emit(ENVIRON["SET_KV_LINE"] (cr ? "\r" : "")); next }
            NR > first && NR <= last { next }
            { emit($0) }
            END { if (final_newline && emitted) printf "\n" }
        ' "$file" >"$staged" || { rm -f "$staged"; return 1; }
    else
        {
            if [ -s "$file" ]; then
                cat "$file"
                [ -z "$(tail -c 1 "$file")" ] || printf '%s\n' "$eol"
            fi
            printf '%s=%s%s\n' "$key" "$value" "$eol"
        } >"$staged" || { rm -f "$staged"; return 1; }
    fi
    commit_staged_file "$staged" "$file"
}

# The secrets the backend refuses to start without, each with the
# backend/.env.example placeholder it rejects.
REQUIRED_SECRET_PLACEHOLDERS=(
    "DOWNLOAD_SIGNING_SECRET=replace-with-a-random-32-byte-hex-string"
    "USER_API_KEYS_ENCRYPTION_SECRET=your-long-random-secret"
)

# Succeeds when the value of KEY that the backend would load from FILE is
# missing, empty or still PLACEHOLDER. A multi-line value counts as set.
secret_unset() {
    local file=$1 key=$2 placeholder=$3 found kind current
    found=$(dotenv_assignment "$file" "$key")
    [ -z "$found" ] && return 0
    kind=$(printf '%s\n' "$found" | cut -f4)
    current=$(printf '%s\n' "$found" | cut -f5-)
    [ "$kind" = single ] && { [ -z "$current" ] || [ "$current" = "$placeholder" ]; }
}

fill_placeholder_secrets() {
    local file=$1
    local pair key local_value
    for pair in "${REQUIRED_SECRET_PLACEHOLDERS[@]}"; do
        key=${pair%%=*}
        case $key in
            DOWNLOAD_SIGNING_SECRET) local_value=ci-download-signing-secret-0123456789abcdef ;;
            USER_API_KEYS_ENCRYPTION_SECRET) local_value=ci-user-api-keys-encryption-secret-0123456789abcdef ;;
        esac
        if secret_unset "$file" "$key" "${pair#*=}"; then
            set_kv "$file" "$key" "$local_value"
        fi
    done
}

# The bundled object store's root credentials, which docker-compose.yml reads
# from the compose-root .env. Unset or empty, Compose falls back to RustFS's
# published default pair, which is replaced here too. RustFS takes its root
# keys from the environment on every start, so new ones also work against an
# existing storage volume.
generate_storage_credentials() {
    local file=$1
    local pair key value
    for pair in STORAGE_ACCESS_KEY=10 STORAGE_SECRET_KEY=20; do
        key=${pair%%=*}
        if secret_unset "$file" "$key" rustfsadmin; then
            value=$(openssl rand -hex "${pair#*=}") || return 1
            set_kv "$file" "$key" "$value"
            echo "$key: generated"
        else
            echo "$key: already set, left alone"
        fi
    done
}

# The bundled Supabase's JWT secret and the two keys signed with it, which
# docker-compose.yml reads from the compose-root .env. Postgres, Auth and
# PostgREST accept any token signed with the secret, so each install needs
# its own: the secrets Supabase publishes and the demo keys signed with them
# count as unset and are replaced. A key already set to anything else is left
# alone (docker/supabase-guard.mjs checks at start that the secret signed
# it). No secret is generated under keys that are already set, because
# they would stop working: the operator is told to supply the one that
# signed them. Keys are signed by supabase-keys.mjs with Node, which receives
# the secret in its environment, never on its command line.
SUPABASE_DEMO_JWT_SECRET=super-secret-jwt-token-with-at-least-32-characters-long
# Every JWT secret Supabase publishes: the CLI's, which this stack once
# hardcoded, and the one in its self-hosting template (docker/.env.example).
# Keep in step with docker/supabase-guard.mjs.
SUPABASE_PUBLISHED_JWT_SECRETS=(
    "$SUPABASE_DEMO_JWT_SECRET"
    your-super-secret-jwt-token-with-at-least-32-characters-long
)
# KEY=role=the published demo key for that role.
SUPABASE_DEMO_KEYS=(
    "SUPABASE_PUBLISHABLE_KEY=anon=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0"
    "SUPABASE_SECRET_KEY=service_role=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU"
)
SUPABASE_KEYS_SCRIPT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/supabase-keys.mjs"
SUPABASE_GUARD_SCRIPT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)/docker/supabase-guard.mjs"

# Whether FILE assigns SUPABASE_JWT_SECRET so that Compose and env_value read
# the same value: on one line, unquoted or plainly quoted, of characters
# neither treats specially. Compose keeps a `#` with no blank before it,
# expands `$`, and decodes escapes in double quotes; dotenv does none of
# that, and a key signed with what dotenv reads would fail the guard.
supabase_secret_plain() {
    local file=$1 found first last kind line re
    local safe='[A-Za-z0-9._~+/=:@%-]+'
    found=$(dotenv_assignment "$file" SUPABASE_JWT_SECRET)
    [ -n "$found" ] || return 1
    IFS=$'\t' read -r first last _ kind _ <<<"$found"
    { [ "$first" = "$last" ] && [ "$kind" = single ]; } || return 1
    line=$(sed -n "${first}p" "$file")
    line=${line%$'\r'}
    re="^[[:space:]]*(export[[:space:]]+)?SUPABASE_JWT_SECRET=('${safe}'|\"${safe}\"|${safe})[[:space:]]*\$"
    [[ $line =~ $re ]]
}

# Succeeds when FILE has no SUPABASE_JWT_SECRET of its own: missing, empty or
# one Supabase publishes.
supabase_secret_unset() {
    local file=$1 published
    for published in "${SUPABASE_PUBLISHED_JWT_SECRETS[@]}"; do
        secret_unset "$file" SUPABASE_JWT_SECRET "$published" && return 0
    done
    return 1
}

# Succeeds when VALUE is a JWT issued as "supabase-demo", which every key
# Supabase publishes is. Only the payload's own `iss` counts, not one nested
# in another claim, as in runtimeConfig.ts. The key reaches Node in its
# environment, never on its command line.
supabase_demo_jwt() {
    SUPABASE_KEY=$1 node -e '
        let iss;
        try {
            const payload = process.env.SUPABASE_KEY.trim().split(".")[1];
            iss = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))?.iss;
        } catch {}
        process.exit(iss === "supabase-demo" ? 0 : 1);
    '
}

# Succeeds when KEY in FILE is missing, empty, DEMO or any other published
# demo key.
supabase_key_unset() {
    local file=$1 key=$2 demo=$3
    secret_unset "$file" "$key" "$demo" || supabase_demo_jwt "$(env_value "$file" "$key")"
}

generate_supabase_keys() {
    local file=$1
    local entry key rest role demo secret value set_keys="" name unchecked=""
    if ! secret_unset "$file" MIKE_POSTGRES_IMAGE ""; then
        echo "Supabase keys: not needed, this install runs nothing of Supabase's"
        return 0
    fi
    if ! command -v node >/dev/null 2>&1; then
        echo "Node.js is required to check and sign the bundled Supabase's keys in $file" >&2
        return 1
    fi
    # Compose takes a name set in this shell before the file's value. With one
    # set to another value, what Compose will use is not what this script
    # reads, so it writes none of the three and leaves them to the guard at
    # start: a secret generated here would not sign keys Compose accepts.
    for name in SUPABASE_JWT_SECRET SUPABASE_SECRET_KEY SUPABASE_PUBLISHABLE_KEY; do
        if [ -n "${!name+x}" ] && [ "${!name}" != "$(env_value "$file" "$name")" ]; then
            echo "Supabase keys: not generated or checked, because $name is set in this shell to another value, which docker compose uses instead of the one in $file. supabase-guard checks them at docker compose up."
            return 0
        fi
    done
    for entry in "${SUPABASE_DEMO_KEYS[@]}"; do
        key=${entry%%=*}
        rest=${entry#*=}
        supabase_key_unset "$file" "$key" "${rest#*=}" || set_keys="$set_keys $key"
    done
    if supabase_secret_unset "$file"; then
        if [ -n "$set_keys" ]; then
            echo "SUPABASE_JWT_SECRET: not generated, because${set_keys} is already set and would stop working. Set SUPABASE_JWT_SECRET in $file to the secret that signed it (docs/deployment.md, \"The bundled Supabase's JWT secret\")." >&2
            return 1
        fi
        value=$(openssl rand -hex 32) || return 1
        set_kv "$file" SUPABASE_JWT_SECRET "$value"
        echo "SUPABASE_JWT_SECRET: generated"
    else
        echo "SUPABASE_JWT_SECRET: already set, left alone"
    fi
    secret=$(env_value "$file" SUPABASE_JWT_SECRET)
    for entry in "${SUPABASE_DEMO_KEYS[@]}"; do
        key=${entry%%=*}
        rest=${entry#*=}
        role=${rest%%=*}
        demo=${rest#*=}
        if ! supabase_key_unset "$file" "$key" "$demo"; then
            echo "$key: already set, left alone"
            continue
        fi
        if ! supabase_secret_plain "$file"; then
            echo "$key: not generated, because Compose may read SUPABASE_JWT_SECRET in $file differently from this script. Write it on one line as SUPABASE_JWT_SECRET=<value>, using only letters, digits and . _ ~ + / = : @ % - (openssl rand -hex 32 prints one), then run this again." >&2
            return 1
        fi
        value=$(SUPABASE_JWT_SECRET=$secret node "$SUPABASE_KEYS_SCRIPT" "$role") || return 1
        set_kv "$file" "$key" "$value"
        echo "$key: generated"
    done
    # A value kept above may still fail the guard: a key that has expired, is
    # of the other role or was signed with another secret, or a short secret.
    # Run the guard on what Compose will give it, so setup fails now with the
    # fix rather than succeeding and leaving docker compose up to fail. Compose
    # reads two values this script cannot: a secret that is not plain, and a
    # key with a `$` reference, which it resolves. Those are left to the guard
    # at start, and the output says so.
    if ! supabase_secret_plain "$file"; then
        unchecked="Compose may read SUPABASE_JWT_SECRET in $file differently from this script"
    fi
    case "$(env_value "$file" SUPABASE_SECRET_KEY)$(env_value "$file" SUPABASE_PUBLISHABLE_KEY)" in
        *'$'*) [ -n "$unchecked" ] || unchecked="Compose resolves the \$ references in the keys in $file, which this script does not" ;;
    esac
    if [ -n "$unchecked" ]; then
        echo "Supabase keys: not checked, because $unchecked. supabase-guard checks them at docker compose up."
        return 0
    fi
    SUPABASE_JWT_SECRET=$secret \
        SUPABASE_SECRET_KEY=$(env_value "$file" SUPABASE_SECRET_KEY) \
        SUPABASE_PUBLISHABLE_KEY=$(env_value "$file" SUPABASE_PUBLISHABLE_KEY) \
        node "$SUPABASE_GUARD_SCRIPT"
}

# Close FILE to users who are neither its owner nor in its group, before any
# secret is written to it: `cp .env.example .env` leaves it readable by
# everyone on the machine. The owner's and the group's access stay as they
# were. Fails when FILE stays open to them, so that nothing is written.
restrict_env_file() {
    local file=$1
    case ${OSTYPE:-} in msys* | cygwin*) return 0 ;; esac
    [ "$(ls -ldL "$file" | cut -c8-10)" = "---" ] && return 0
    chmod o-rwx "$file" 2>/dev/null || true
    if [ "$(ls -ldL "$file" | cut -c8-10)" = "---" ]; then
        echo "$file: closed to other users of this machine"
    else
        echo "$file: no secrets written, because other users of this machine can read it. Run chmod o-rwx on it as its owner, then run this again." >&2
        return 1
    fi
}

# The passwords of the logins on the Compose install's plain Postgres
# (docker-compose.yml, docs/plain-postgres.md). Only where MIKE_POSTGRES_IMAGE
# asks for one, as today's .env.example does. An .env from before that has no
# such line, and its database stays as it is: Supabase's image, with the
# passwords that come with it.
# The last is the login requests act on with MIKE_USER_MODE (mike_user): made
# here so that turning the mode on is one line, and not created in the database
# or handed to anything until then.
DATABASE_PASSWORDS=(MIKE_DB_OWNER_PASSWORD MIKE_DB_APP_PASSWORD MIKE_DB_AUTH_PASSWORD MIKE_DB_ACCOUNTS_PASSWORD MIKE_DB_USER_PASSWORD)
generate_database_passwords() {
    local file=$1
    local key value
    if secret_unset "$file" MIKE_POSTGRES_IMAGE ""; then
        echo "MIKE_DB_ passwords: not needed, this install's database is on Supabase's Postgres image"
        return 0
    fi
    # As with the Supabase keys: the database would be created with the shell's
    # value, and keep it when the shell is gone and the file has another.
    for key in MIKE_POSTGRES_IMAGE "${DATABASE_PASSWORDS[@]}"; do
        if [ -n "${!key+x}" ] && [ "${!key}" != "$(env_value "$file" "$key")" ]; then
            echo "MIKE_DB_ passwords: not generated, because $key is set in this shell to another value, which docker compose uses instead of the one in $file. Unset it and run this again, or write its value to $file."
            return 0
        fi
    done
    for key in "${DATABASE_PASSWORDS[@]}"; do
        if secret_unset "$file" "$key" ""; then
            value=$(openssl rand -hex 24) || return 1
            set_kv "$file" "$key" "$value"
            echo "$key: generated"
        else
            echo "$key: already set, left alone"
        fi
    done
}

# What the built-in sign-in hashes sessions with. FILE gets one where it asks for
# that sign-in itself, as backend/.env.example does. An older install has no use
# for it.
generate_auth_session_secret() {
    local file=$1 value
    if ! secret_unset "$file" AUTH_SESSION_SECRET ""; then
        echo "AUTH_SESSION_SECRET: already set, left alone"
        return 0
    fi
    value=$(openssl rand -hex 32) || return 1
    set_kv "$file" AUTH_SESSION_SECRET "$value"
    echo "AUTH_SESSION_SECRET: generated"
}

# The request gate's secret, only where FILE says DB_ACCESS_MODE=user through
# the Supabase Data API: the direct connection has no gate. Registering it is
# scripts/user-mode-setup.sh's, or Compose's db-init.
generate_gate_secret() {
    local file=$1 value mode
    mode=$(env_value "$file" DB_ACCESS_MODE | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')
    [ "$mode" = user ] || return 0
    if [ "$(env_value "$file" DB_DRIVER | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')" = postgres ] ||
        ! secret_unset "$file" MIKE_DATABASE_URL "" || ! secret_unset "$file" MIKE_USER_DATABASE_URL "" ||
        ! secret_unset "$file" MIKE_POSTGRES_IMAGE ""; then
        return 0
    fi
    if ! secret_unset "$file" SUPABASE_GATE_SECRET ""; then
        echo "SUPABASE_GATE_SECRET: already set, left alone"
        return 0
    fi
    value=$(openssl rand -hex 32) || return 1
    set_kv "$file" SUPABASE_GATE_SECRET "$value"
    echo "SUPABASE_GATE_SECRET: generated"
}

generate_secrets() {
    local file=$1
    local pair key value
    for pair in "${REQUIRED_SECRET_PLACEHOLDERS[@]}"; do
        key=${pair%%=*}
        if secret_unset "$file" "$key" "${pair#*=}"; then
            value=$(openssl rand -hex 32) || return 1
            set_kv "$file" "$key" "$value"
            echo "$key: generated"
        else
            echo "$key: already set, left alone"
        fi
    done
}
