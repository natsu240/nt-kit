#!/usr/bin/env bash
# Orca の新しい正式リリースを要約して自分の Issue の動きと一緒に持ち主への通知に積む orca automations のジョブ。precheck は新着があるときだけ 0 を返し、start は claude への指示文を出し、finish は記録を進めて積む。

set -euo pipefail
# bash 5.2 以降は置き換え後の文字列の & を一致した文字列に化けさせる。
shopt -u patsub_replacement 2>/dev/null || true

export TZ=Asia/Tokyo
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"

SCRIPT_PATH="$HOME/.claude/scripts/orca-release-notify.sh"
CONFIG_FILE="$HOME/.claude/orca-release-notify.json"
STATE_DIR="$HOME/.claude/state/orca-release-notify"
LOG_DIR="$STATE_DIR/logs"
STATE_FILE="$STATE_DIR/state.json"
PROMPT_TEMPLATE="$HOME/.claude/scripts/orca-release-notify-prompt.md"
USAGE_FILE="$HOME/.claude/scripts/orca-release-notify-usage.md"
INTERESTS_FILE="$HOME/.claude/scripts/orca-release-notify-interests.md"
SUMMARY_FILE="$STATE_DIR/summary.md"
# 第三者が書いた文章はシェルが取ってここへ置き、claude には Read だけさせる。
INPUT_DIR="$STATE_DIR/input"
RELEASE_NOTES_FILE="$INPUT_DIR/release-notes.md"
ISSUES_FILE="$INPUT_DIR/issues.md"
RELEASE_REPO="stablyai/orca"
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

config() {
    jq -r --arg k "$1" '.[$k] // empty' "$CONFIG_FILE" 2>/dev/null || true
}

# 下書きとプレリリースを除いた正式リリースを、公開の古い順に1行1件の JSON（tag・published_at）で出す。
stable_releases() {
    gh api "repos/$RELEASE_REPO/releases?per_page=30" 2>/dev/null \
        | jq -c 'map(select(.draft | not) | select(.prerelease | not) | {tag: .tag_name, published_at})
            | sort_by(.published_at) | .[]' 2>/dev/null || true
}

# 記録より後に公開された正式リリースを出す。記録が無ければ最新の1件だけにする。
new_releases() {
    local releases last
    releases="$(stable_releases)"
    [[ -n "$releases" ]] || return 0
    last="$(state last_published_at)"
    if [[ -z "$last" ]]; then
        tail -n 1 <<<"$releases"
        return 0
    fi
    jq -c --arg last "$last" 'select(.published_at > $last)' <<<"$releases"
}

# 各リリースのリリースノートを見出し付きで出す。1件でも取れなければ失敗を返す。
release_notes() {
    local tag body
    while IFS= read -r tag; do
        body="$(gh api "repos/$RELEASE_REPO/releases/tags/$tag" --jq .body 2>/dev/null)" || return 1
        printf '# %s\n\n%s\n\n' "$tag" "$body"
    done < <(jq -r .tag <<<"$1")
}

# 自分が起票した Issue のうち、前回の確認時刻より後に他人のコメントが付いたかクローズされたものを、今の状態と他人のコメントの本文付きで出す。初回は Open のものを最後の他人のコメント付きで出す。
issue_activity() {
    local since=$1 login query repo items item comments
    login="$(gh api user --jq .login 2>/dev/null)" || { echo "（取得できなかった）"; return 0; }
    query="author:$login is:issue"
    for repo in $(config issue_repos); do
        query="$query repo:$repo"
    done
    if [[ -n "$since" ]]; then
        query="$query updated:>=$since"
    else
        query="$query is:open"
    fi
    items="$(gh api -X GET search/issues -f q="$query" -f per_page=50 2>/dev/null \
        | jq -c '.items[] | {repo: (.repository_url | sub("^.*/repos/"; "")), number, title, state, state_reason, closed_at, assignees: [.assignees[].login]}' 2>/dev/null)" \
        || { echo "（取得できなかった）"; return 0; }
    while IFS= read -r item; do
        [[ -n "$item" ]] || continue
        comments="$(gh api "repos/$(jq -r .repo <<<"$item")/issues/$(jq -r .number <<<"$item")/comments?per_page=100${since:+&since=$since}" 2>/dev/null)" || comments='[]'
        jq -r -n --argjson item "$item" --argjson comments "$comments" --arg me "$login" --arg since "$since" '
            ($comments | map(select(.user.login != $me) | select($since == "" or .created_at >= $since))) as $others
            | ($item.closed_at // "") as $closed
            | if $since != "" and ($others | length) == 0 and $closed < $since then empty else
                "## \($item.repo)#\($item.number) \($item.title)\n\n"
                + "- 状態: \($item.state)\(if $item.state_reason then "（\($item.state_reason)）" else "" end)\n"
                + "- クローズ日時: \(if $closed == "" then "なし" else $closed end)\n"
                + "- 担当: \(if ($item.assignees | length) == 0 then "なし" else ($item.assignees | join("・")) end)\n\n"
                + ((if $since == "" then $others[-1:] else $others end)
                    | map("### \(.created_at) \(.user.login) のコメント\n\n\(.body)\n") | join("\n"))
              end' 2>/dev/null || true
    done <<<"$items"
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
    if printf 'Orca %s がリリースされましたが、要約の生成に%s回続けて失敗したため本文を送れませんでした。\n' "$1" "$MAX_CONSECUTIVE_FAILURES" | queue_owner_notify; then
        log "要約を諦めたことを通知に積んだ"
    else
        log "要約を諦めたことを通知に積めなかった"
    fi
}

send_summary() {
    if ! { printf '**Orca %s**\n\n' "$1"; cat "$SUMMARY_FILE"; } | queue_owner_notify; then
        log "要約を通知に積めなかった"
        return 1
    fi
}

join_tags() {
    jq -r -s 'map(.tag) | join("・")' <<<"$1"
}

cmd_precheck() {
    local releases failures pending_at
    is_quiet_hour && exit 1
    pending_at="$(state pending_at_epoch)"
    if [[ -n "$pending_at" ]]; then
        [[ $(( $(date +%s) - pending_at )) -ge $PENDING_TTL_SECONDS ]] || exit 1
        # finish まで辿り着かずに終わった回も失敗として数える。
        failures="$(state consecutive_failures)"
        update_state --argjson f "$(( ${failures:-0} + 1 ))" '.consecutive_failures = $f | del(.pending_published_at, .pending_tags, .pending_issue_check_at, .pending_at_epoch)'
        log "前回の実行が finish を呼ばずに終わったので失敗として数える"
    fi
    releases="$(new_releases)"
    # 取得に失敗したか、新着が無い。
    [[ -n "$releases" ]] || exit 1
    failures="$(state consecutive_failures)"
    if [[ "${failures:-0}" -ge "$MAX_CONSECUTIVE_FAILURES" ]]; then
        log "${MAX_CONSECUTIVE_FAILURES}回続けて失敗したため、この新着（$(join_tags "$releases")）は諦めて記録だけ進める"
        notify_giveup "$(join_tags "$releases")"
        update_state --arg p "$(tail -n 1 <<<"$releases" | jq -r .published_at)" '.last_published_at = $p | .consecutive_failures = 0 | .last_checked_at = $now'
        exit 1
    fi
    exit 0
}

cmd_start() {
    local releases tags since issue_check_at issues prompt failures
    releases="$(new_releases)"
    [[ -n "$releases" ]] || { echo "新着の正式リリースが無いか、取得できなかった。何もせず終われ。"; exit 1; }
    tags="$(join_tags "$releases")"
    since="$(state last_issue_check_at)"
    issue_check_at="$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
    mkdir -p "$INPUT_DIR"
    if ! release_notes "$releases" >"$RELEASE_NOTES_FILE"; then
        failures="$(state consecutive_failures)"
        update_state --argjson f "$(( ${failures:-0} + 1 ))" '.consecutive_failures = $f | .last_checked_at = $now'
        log "リリースノートを取得できなかった（${tags}）"
        echo "リリースノートを取得できなかった。何もせず終われ。"
        exit 1
    fi
    issues="$(issue_activity "$since")"
    printf '%s\n' "${issues:-（なし）}" >"$ISSUES_FILE"
    update_state --arg p "$(tail -n 1 <<<"$releases" | jq -r .published_at)" --arg t "$tags" \
        --arg i "$issue_check_at" --argjson at "$(date +%s)" \
        '.pending_published_at = $p | .pending_tags = $t | .pending_issue_check_at = $i | .pending_at_epoch = $at'
    rm -f "$SUMMARY_FILE"
    find "$LOG_DIR" -name '*.log' -type f -mtime "+${LOG_RETENTION_DAYS}" -delete 2>/dev/null || true
    log "開始（${tags}）"
    prompt="$(cat "$PROMPT_TEMPLATE")"
    prompt="${prompt//__RELEASE_TAGS__/$(jq -r '"- " + .tag' <<<"$releases")}"
    prompt="${prompt//__RELEASE_NOTES_FILE__/$RELEASE_NOTES_FILE}"
    prompt="${prompt//__ISSUES_FILE__/$ISSUES_FILE}"
    prompt="${prompt//__ISSUE_SINCE__/${since:-なし（初回）}}"
    prompt="${prompt//__USAGE_FILE__/$USAGE_FILE}"
    prompt="${prompt//__INTERESTS_FILE__/$(interests_file)}"
    prompt="${prompt//__SUMMARY_FILE__/$SUMMARY_FILE}"
    prompt="${prompt//__SCRIPT__/$SCRIPT_PATH}"
    printf '%s\n' "$prompt"
}

cmd_finish() {
    local status=${1:-} detail=${2:-} tags failures
    tags="$(state pending_tags)"
    if [[ -z "$tags" ]]; then
        echo "start を実行していないため何もしない"
        exit 1
    fi
    failures="$(state consecutive_failures)"
    if [[ "$status" == ok && -s "$SUMMARY_FILE" ]] && send_summary "$tags"; then
        update_state '.last_published_at = .pending_published_at | .last_issue_check_at = .pending_issue_check_at | .consecutive_failures = 0 | .last_checked_at = $now | del(.pending_published_at, .pending_tags, .pending_issue_check_at, .pending_at_epoch)'
        log "完了: ${tags} の要約を通知に積んだ"
        echo "完了: ${tags} の要約を通知に積んだ"
        return 0
    fi
    [[ "$status" != ok || -s "$SUMMARY_FILE" ]] || detail="要約が書き出されていない"
    update_state --argjson f "$(( ${failures:-0} + 1 ))" '.consecutive_failures = $f | .last_checked_at = $now | del(.pending_published_at, .pending_tags, .pending_issue_check_at, .pending_at_epoch)'
    log "未完了: ${detail:-通知に積めなかった}。記録は進めず次回に回す"
    echo "未完了: ${detail:-通知に積めなかった}。記録は進めず次回に回す"
}

case "${1:-}" in
    precheck) cmd_precheck ;;
    start) cmd_start ;;
    finish) shift; cmd_finish "$@" ;;
    *) echo "使い方: orca-release-notify.sh precheck | start | finish ok|fail [<理由>]" >&2; exit 2 ;;
esac
