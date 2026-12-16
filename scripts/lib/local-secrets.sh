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
