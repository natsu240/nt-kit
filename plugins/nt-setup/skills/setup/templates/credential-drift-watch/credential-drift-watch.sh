#!/usr/bin/env bash
set -euo pipefail

export TZ=Asia/Tokyo
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"

STATE_DIR="$HOME/.claude/state/credential-drift-watch"
LOG_DIR="$STATE_DIR/logs"
STATE_FILE="$STATE_DIR/state.json"
LOG_RETENTION_DAYS=7

mkdir -p "$LOG_DIR"

KEYCHAIN_RAW="$(security find-generic-password -s "Claude Code-credentials" 2>/dev/null || true)"

MDAT_RAW=""
if [[ -n "$KEYCHAIN_RAW" ]]; then
    MDAT_RAW="$(grep '"mdat"' <<<"$KEYCHAIN_RAW" | sed -E 's/.*"([0-9]{14}Z)\\000".*/\1/' || true)"
fi

KEYCHAIN_MDAT=""
if [[ -n "$MDAT_RAW" ]]; then
    KEYCHAIN_MDAT="$(sed -E 's/^([0-9]{4})([0-9]{2})([0-9]{2})([0-9]{2})([0-9]{2})([0-9]{2})Z$/\1-\2-\3T\4:\5:\6Z/' <<<"$MDAT_RAW")"
fi

PREVIOUS_MDAT=""
if [[ -f "$STATE_FILE" ]]; then
    PREVIOUS_MDAT="$(jq -r '.keychain_mdat // empty' "$STATE_FILE" 2>/dev/null || true)"
fi

MDAT_CHANGED=false
if [[ -n "$KEYCHAIN_MDAT" && "$KEYCHAIN_MDAT" != "$PREVIOUS_MDAT" ]]; then
    MDAT_CHANGED=true
fi

CREDENTIALS_FILE="$HOME/.claude/.credentials.json"
CREDENTIALS_FILE_EXISTS=false
CREDENTIALS_FILE_MTIME=""
if [[ -f "$CREDENTIALS_FILE" ]]; then
    CREDENTIALS_FILE_EXISTS=true
    CREDENTIALS_FILE_MTIME="$(stat -f '%Sm' -t '%Y-%m-%dT%H:%M:%S%z' "$CREDENTIALS_FILE")"
fi

# 引数はトークン等の機密が混入しうるため記録しない。pid・comm・起動時刻のみ拾う。
PROC_LINES="$(ps -eo pid,comm,lstart | grep '[c]laude' | awk '{pid=$1; comm=$2; $1=""; $2=""; sub(/^  */, ""); print pid "\t" comm "\t" $0}' || true)"
CLAUDE_PROCESSES='[]'
if [[ -n "$PROC_LINES" ]]; then
    CLAUDE_PROCESSES="$(jq -R -s '
        split("\n") | map(select(length > 0) | split("\t")) |
        map({pid: (.[0] | tonumber), comm: .[1], started_at: .[2]})
    ' <<<"$PROC_LINES")"
fi

jq -n \
    --arg timestamp "$(date '+%Y-%m-%dT%H:%M:%S%z')" \
    --arg keychain_mdat "$KEYCHAIN_MDAT" \
    --argjson keychain_mdat_changed "$MDAT_CHANGED" \
    --argjson credentials_json_exists "$CREDENTIALS_FILE_EXISTS" \
    --arg credentials_json_mtime "$CREDENTIALS_FILE_MTIME" \
    --argjson claude_processes "$CLAUDE_PROCESSES" \
    '{
        timestamp: $timestamp,
        keychain_mdat: (if ($keychain_mdat | length) > 0 then $keychain_mdat else null end),
        keychain_mdat_changed: $keychain_mdat_changed,
        credentials_json_exists: $credentials_json_exists,
        credentials_json_mtime: (if ($credentials_json_mtime | length) > 0 then $credentials_json_mtime else null end),
        claude_processes: $claude_processes
    }' >> "$LOG_DIR/$(date '+%Y%m%d').log"

if [[ -n "$KEYCHAIN_MDAT" ]]; then
    jq -n --arg keychain_mdat "$KEYCHAIN_MDAT" \
        '{keychain_mdat: $keychain_mdat}' > "${STATE_FILE}.tmp"
    mv "${STATE_FILE}.tmp" "$STATE_FILE"
fi

find "$LOG_DIR" -name '*.log' -type f -mtime "+${LOG_RETENTION_DAYS}" -delete 2>/dev/null || true
