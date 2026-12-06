#!/usr/bin/env bash
# Claude Code の新バージョンを要約して持ち主への通知に積む orca automations のジョブ。precheck は新着があるときだけ 0 を返し、start は claude への指示文を出し、finish は記録を進めて積む。

set -euo pipefail
# bash 5.2 以降は置き換え後の文字列の & を一致した文字列に化けさせる。
shopt -u patsub_replacement 2>/dev/null || true

export TZ=Asia/Tokyo
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"

SCRIPT_PATH="$HOME/.claude/scripts/version-upgrade-notify.sh"
STATE_DIR="$HOME/.claude/state/version-upgrade-notify"
LOG_DIR="$STATE_DIR/logs"
STATE_FILE="$STATE_DIR/state.json"
PROMPT_TEMPLATE="${VERSION_NOTIFY_PROMPT:-$HOME/.claude/scripts/version-upgrade-notify-prompt.md}"
SUMMARY_FILE="$STATE_DIR/summary.md"
INTERESTS_FILE="$HOME/.claude/scripts/version-upgrade-notify-interests.md"
CHANGELOG_URL="https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md"
# setup の owner-notify ジョブが Orca の bot から Slack の DM へ届ける。
OWNER_NOTIFY_QUEUE="$HOME/.claude/state/owner-notify/queue"
# 同じ失敗を毎回繰り返してトークンを使い続けないための打ち切り回数。
MAX_CONSECUTIVE_FAILURES=3
# start から finish までの上限。これを過ぎた実行中の印は、落ちた実行の残りとみなす。
PENDING_TTL_SECONDS=$((2 * 60 * 60))
LOG_RETENTION_DAYS=30

LOG_FILE="$LOG_DIR/$(date '+%Y%m%d').log"

log() {
    mkdir -p "$LOG_DIR"
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] $1" >> "$LOG_FILE"
}

# 好みを聞いていなくても setup は空の写しを置くので、中身の有無で決める。
interests_file() {
    if grep -q '[^[:space:]]' "$INTERESTS_FILE" 2>/dev/null; then
        echo "$INTERESTS_FILE"
        return
    fi
    echo "（なし）"
}

state() {
    if [[ -f "$STATE_FILE" ]]; then
        jq -r --arg k "$1" '.[$k] // empty' "$STATE_FILE" 2>/dev/null || true
    fi
}

# 渡した jq の式で記録を書き換える。
update_state() {
    mkdir -p "$STATE_DIR"
    [[ -f "$STATE_FILE" ]] || printf '{}\n' > "$STATE_FILE"
    jq --arg now "$(date '+%Y-%m-%dT%H:%M:%S%z')" "$@" "$STATE_FILE" > "${STATE_FILE}.tmp"
    mv "${STATE_FILE}.tmp" "$STATE_FILE"
}

latest_version() {
    curl -s --max-time 15 "$CHANGELOG_URL" | grep -m 1 '^## ' | awk '{print $2}' || true
}

# 平日 2:00〜7:00 に claude を起動すると利用枠の5時間の区切りがその時刻起点になり、7:00 の session-warmup が効かなくなる。
is_quiet_hour() {
    local weekday hour
    read -r weekday hour <<<"$(date '+%u %H')"
    [[ "$weekday" -le 5 && "$hour" > "01" && "$hour" < "07" ]]
}

# 標準入力の本文を持ち主への通知に1件積む。owner-notify は *.md だけを取り出すので、書き終える前の本文を拾わないよう別名で書いてから移す。
queue_owner_notify() {
    local name
    name="$(date +%s)000-${RANDOM}${RANDOM}.md"
    mkdir -p "$OWNER_NOTIFY_QUEUE"
    cat >"$OWNER_NOTIFY_QUEUE/.$name.tmp" && mv "$OWNER_NOTIFY_QUEUE/.$name.tmp" "$OWNER_NOTIFY_QUEUE/$name"
}

# claude を経由せずに積む。認証切れで claude が起動できないときでも届く。
notify_giveup() {
    if printf 'Claude Code %s がリリースされましたが、要約の生成に%s回続けて失敗したため本文を送れませんでした。\n' "$1" "$MAX_CONSECUTIVE_FAILURES" | queue_owner_notify; then
        log "要約を諦めたことを通知に積んだ"
    else
        log "要約を諦めたことを通知に積めなかった"
    fi
}

send_summary() {
    if ! { printf '**Claude Code %s**\n\n' "$1"; cat "$SUMMARY_FILE"; } | queue_owner_notify; then
        log "要約を通知に積めなかった"
        return 1
    fi
}

cmd_precheck() {
    local latest last failures pending_at
    is_quiet_hour && exit 1
    pending_at="$(state pending_at_epoch)"
    if [[ -n "$pending_at" ]]; then
        [[ $(( $(date +%s) - pending_at )) -ge $PENDING_TTL_SECONDS ]] || exit 1
        # finish まで辿り着かずに終わった回も失敗として数える。
        failures="$(state consecutive_failures)"
        update_state --argjson f "$(( ${failures:-0} + 1 ))" '.consecutive_failures = $f | del(.pending_version, .pending_at_epoch)'
        log "前回の実行が finish を呼ばずに終わったので失敗として数える"
    fi
    latest="$(latest_version)"
    last="$(state last_seen_version)"
    failures="$(state consecutive_failures)"
    # 取得に失敗した（ネットワーク断・CHANGELOG の形式の変更など）か、新着が無い。
    [[ -n "$latest" && "$latest" != "$last" ]] || exit 1
    if [[ "${failures:-0}" -ge "$MAX_CONSECUTIVE_FAILURES" ]]; then
        log "${MAX_CONSECUTIVE_FAILURES}回続けて失敗したため、この新着（${latest}）は諦めて記録だけ進める"
        notify_giveup "$latest"
        update_state --arg v "$latest" '.last_seen_version = $v | .consecutive_failures = 0 | .last_checked_at = $now'
        exit 1
    fi
    exit 0
}

cmd_start() {
    local latest last prompt
    latest="$(latest_version)"
    [[ -n "$latest" ]] || { echo "CHANGELOG を取得できなかった。何もせず終われ。"; exit 1; }
    last="$(state last_seen_version)"
    [[ "$latest" != "$last" ]] || { echo "新着が無い。何もせず終われ。"; exit 1; }
    update_state --arg v "$latest" --argjson at "$(date +%s)" '.pending_version = $v | .pending_at_epoch = $at'
    rm -f "$SUMMARY_FILE"
    find "$LOG_DIR" -name '*.log' -type f -mtime "+${LOG_RETENTION_DAYS}" -delete 2>/dev/null || true
    log "開始（${last:-<記録なし>} -> ${latest}）"
    prompt="$(cat "$PROMPT_TEMPLATE")"
    prompt="${prompt//__PREVIOUS_VERSION__/${last:-なし（初回セットアップ）}}"
    prompt="${prompt//__LATEST_VERSION__/$latest}"
    prompt="${prompt//__INTERESTS_FILE__/$(interests_file)}"
    prompt="${prompt//__SUMMARY_FILE__/$SUMMARY_FILE}"
    prompt="${prompt//__SCRIPT__/$SCRIPT_PATH}"
    printf '%s\n' "$prompt"
}

cmd_finish() {
    local status=${1:-} detail=${2:-} pending failures
    pending="$(state pending_version)"
    if [[ -z "$pending" ]]; then
        echo "start を実行していないため何もしない"
        exit 1
    fi
    failures="$(state consecutive_failures)"
    if [[ "$status" == ok && -s "$SUMMARY_FILE" ]] && send_summary "$pending"; then
        update_state --arg v "$pending" '.last_seen_version = $v | .consecutive_failures = 0 | .last_checked_at = $now | del(.pending_version, .pending_at_epoch)'
        log "完了: ${pending} の要約を通知に積んだ"
        echo "完了: ${pending} の要約を通知に積んだ"
        return 0
    fi
    [[ "$status" != ok || -s "$SUMMARY_FILE" ]] || detail="要約が書き出されていない"
    update_state --argjson f "$(( ${failures:-0} + 1 ))" '.consecutive_failures = $f | .last_checked_at = $now | del(.pending_version, .pending_at_epoch)'
    log "未完了: ${detail:-通知に積めなかった}。記録は進めず次回に回す"
    echo "未完了: ${detail:-通知に積めなかった}。記録は進めず次回に回す"
}

case "${1:-}" in
    precheck) cmd_precheck ;;
    start) cmd_start ;;
    finish) shift; cmd_finish "$@" ;;
    *) echo "使い方: version-upgrade-notify.sh precheck | start | finish ok|fail [<理由>]" >&2; exit 2 ;;
esac
