#!/usr/bin/env bash
# 他のプラグインリポジトリの新しいリリースから取り込み候補を起票する orca automations のジョブ。precheck は新着があるときだけ 0 を返し、start は claude への指示文を出し、finish は記録を進める。
#
# **文言に変数を埋めるときは必ず ${var} と波括弧で囲め。** 日本語の閉じ括弧が直後に続くと、bash が「）」まで変数名の一部として読んで unbound variable で落ちる。

set -euo pipefail
# bash 5.2 以降は置き換え後の文字列の & を一致した文字列に化けさせる。
shopt -u patsub_replacement 2>/dev/null || true

export TZ=Asia/Tokyo
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"

SCRIPT_PATH="$HOME/.claude/scripts/plugin-release-watch.sh"
CONFIG_FILE="${RELEASE_WATCH_CONFIG:-$HOME/.claude/plugin-release-watch.json}"
STATE_DIR="$HOME/.claude/state/plugin-release-watch"
LOG_DIR="$STATE_DIR/logs"
REPO_DIR="$STATE_DIR/repos"
PROMPT_TEMPLATE="${RELEASE_WATCH_PROMPT:-$HOME/.claude/scripts/plugin-release-watch-prompt.md}"
# 同じ失敗を繰り返してトークンを使い続けないための打ち切り回数。
MAX_CONSECUTIVE_FAILURES=3
# start から finish までの上限。これを過ぎた実行中の印は、落ちた実行の残りとみなす。
PENDING_TTL_SECONDS=$((2 * 60 * 60))
LOG_RETENTION_DAYS=30
REMOVE_WORKTREE_DELAY_SECONDS="${RELEASE_WATCH_RM_DELAY:-30}"

LOG_FILE="$LOG_DIR/$(date '+%Y%m%d').log"

log() {
    mkdir -p "$LOG_DIR"
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] $1" >> "$LOG_FILE"
}

config() {
    jq -r "$1 // empty" "$CONFIG_FILE" 2>/dev/null || true
}

load_config() {
    [[ -f "$CONFIG_FILE" ]] || return 1
    WATCH_OWNER="$(config .watch.owner)"
    WATCH_REPO="$(config .watch.repo)"
    TARGET_OWNER="$(config .target.owner)"
    TARGET_REPO="$(config .target.repo)"
    TARGET_PATH="$(config .target.path)"
    LABEL="$(config .label)"
    [[ -n "$WATCH_OWNER" && -n "$WATCH_REPO" && -n "$TARGET_OWNER" && -n "$TARGET_REPO" && -n "$TARGET_PATH" && -n "$LABEL" ]] || return 1
    WATCH_SLUG="${WATCH_OWNER}/${WATCH_REPO}"
    TARGET_SLUG="${TARGET_OWNER}/${TARGET_REPO}"
    STATE_FILE="${STATE_DIR}/${WATCH_OWNER}__${WATCH_REPO}.json"
    CLONE_PATH="${REPO_DIR}/${WATCH_REPO}"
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

# 平日 2:00〜7:00 に claude を起動すると利用枠の5時間の区切りがその時刻起点になり、7:00 の session-warmup が効かなくなる。
is_quiet_hour() {
    local weekday hour
    read -r weekday hour <<<"$(date '+%u %H')"
    [[ "$weekday" -le 5 && "$hour" > "01" && "$hour" < "07" ]]
}

# 今いるのが起票先から作ったワークツリーなら畳む。claude もこのワークツリーで動いているので、報告を終えるまで待ってから切り離した処理で消す。呼び出し元の環境変数が残ると Orca が自分のワークスペースの削除を拒否するので外す。load_config の後で呼べ。
remove_worktree_later() {
    local root git_dir common_dir
    root="$(git rev-parse --show-toplevel 2>/dev/null)" || return 0
    git_dir="$(cd "$(git rev-parse --git-dir)" 2>/dev/null && pwd -P)" || return 0
    common_dir="$(cd "$(git rev-parse --git-common-dir)" 2>/dev/null && pwd -P)" || return 0
    [[ "$git_dir" != "$common_dir" && "$common_dir" == "$(cd "${TARGET_PATH}/.git" 2>/dev/null && pwd -P)" ]] || return 0
    log "ワークツリーを${REMOVE_WORKTREE_DELAY_SECONDS}秒後に畳む: ${root}"
    WORKTREE="$root" DELAY="$REMOVE_WORKTREE_DELAY_SECONDS" \
        nohup sh -c 'sleep "$DELAY"; env -u ORCA_TERMINAL_HANDLE -u ORCA_PANE_KEY -u ORCA_AGENT_SESSION_ID orca worktree rm --worktree "path:$WORKTREE" --force --run-hooks --json' >/dev/null 2>&1 &
}

# 公開日時とタグ名をタブ区切りで古い順に出す。取得に失敗したら何も出さない。
fetch_releases() {
    local releases
    releases="$(gh api "repos/${WATCH_SLUG}/releases" --paginate \
        --jq '.[] | select(.draft | not) | [.published_at, .tag_name] | @tsv' 2>/dev/null | sort || true)"
    if [[ -n "$releases" ]] && awk -F'\t' 'NF != 2 || $1 !~ /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/ { exit 1 }' <<<"$releases"; then
        printf '%s' "$releases"
    fi
}

# 記録より新しいリリースを出す。記録が無ければ全部を出す（初回は今の中身を棚卸しさせる）。
new_releases() {
    local releases=$1 last
    last="$(state last_published_at)"
    if [[ -z "$last" ]]; then
        printf '%s' "$releases"
    else
        awk -F'\t' -v last="$last" '$1 > last' <<<"$releases"
    fi
}

# 差分の起点として、記録の公開日時以前に公開された最後のリリースのタグを出す。記録が無い・該当が無ければ何も出さない。
base_tag() {
    local releases=$1 last
    last="$(state last_published_at)"
    [[ -n "$last" ]] || return 0
    awk -F'\t' -v last="$last" '$1 <= last { tag = $2 } END { if (tag != "") print tag }' <<<"$releases"
}

cmd_precheck() {
    local releases new failures pending_at
    is_quiet_hour && exit 1
    load_config || exit 1
    [[ -d "$TARGET_PATH/.git" ]] || exit 1
    pending_at="$(state pending_at_epoch)"
    if [[ -n "$pending_at" ]]; then
        [[ $(( $(date +%s) - pending_at )) -ge $PENDING_TTL_SECONDS ]] || exit 1
        # finish まで辿り着かずに終わった回も失敗として数える。
        failures="$(state consecutive_failures)"
        update_state --argjson f "$(( ${failures:-0} + 1 ))" '.consecutive_failures = $f | del(.pending_published_at, .pending_at_epoch)'
        log "前回の実行が finish を呼ばずに終わったので失敗として数える"
    fi
    releases="$(fetch_releases)"
    [[ -n "$releases" ]] || exit 1
    new="$(new_releases "$releases")"
    if [[ -z "$new" ]]; then
        update_state '.last_checked_at = $now | .consecutive_failures = 0'
        exit 1
    fi
    failures="$(state consecutive_failures)"
    if [[ "${failures:-0}" -ge "$MAX_CONSECUTIVE_FAILURES" ]]; then
        log "${MAX_CONSECUTIVE_FAILURES}回続けて失敗したため、この新着は諦めて記録だけ進める"
        log "諦めた対象: $(tr '\n' ' ' <<<"$new")"
        update_state --arg p "$(awk -F'\t' 'END {print $1}' <<<"$new")" '.last_published_at = $p | .consecutive_failures = 0 | .last_checked_at = $now'
        exit 1
    fi
    exit 0
}

cmd_start() {
    local releases new mode base default_branch prompt
    load_config || { echo "設定ファイルが読めない。何もせず終われ。"; exit 1; }
    releases="$(fetch_releases)"
    new="$(new_releases "$releases")"
    [[ -n "$new" ]] || { remove_worktree_later; echo "新着が無い。何もせず終われ。"; exit 1; }
    base="$(base_tag "$releases")"
    mode=diff
    [[ -n "$base" ]] || mode=initial
    update_state --arg p "$(awk -F'\t' 'END {print $1}' <<<"$new")" --argjson at "$(date +%s)" '.pending_published_at = $p | .pending_at_epoch = $at'
    mkdir -p "$REPO_DIR" "$LOG_DIR"
    find "$LOG_DIR" -name '*.log' -type f -mtime "+${LOG_RETENTION_DAYS}" -delete 2>/dev/null || true
    if [[ -d "${CLONE_PATH}/.git" ]]; then
        git -C "$CLONE_PATH" fetch --tags --prune --quiet 2>>"$LOG_FILE" || { echo "監視元の取得に失敗した。bash ${SCRIPT_PATH} finish fail none fetch失敗 を実行して終われ。"; exit 0; }
    else
        gh repo clone "$WATCH_SLUG" "$CLONE_PATH" -- --quiet 2>>"$LOG_FILE" || { echo "監視元の取得に失敗した。bash ${SCRIPT_PATH} finish fail none clone失敗 を実行して終われ。"; exit 0; }
    fi
    # 初回の棚卸しで「今の中身」を読ませるため、既定ブランチの最新に合わせる。
    default_branch="$(git -C "$CLONE_PATH" symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null | sed 's|^origin/||' || true)"
    if [[ -n "$default_branch" ]]; then
        git -C "$CLONE_PATH" checkout --quiet "$default_branch" 2>>"$LOG_FILE" || true
        git -C "$CLONE_PATH" reset --hard --quiet "origin/${default_branch}" 2>>"$LOG_FILE" || true
    fi
    log "開始（${WATCH_SLUG}・モード: ${mode}）: $(tr '\n' ' ' <<<"$new")"
    prompt="$(cat "$PROMPT_TEMPLATE")"
    prompt="${prompt//__MODE__/$mode}"
    prompt="${prompt//__WATCH_SLUG__/$WATCH_SLUG}"
    prompt="${prompt//__WATCH_CLONE_PATH__/$CLONE_PATH}"
    prompt="${prompt//__TARGET_SLUG__/$TARGET_SLUG}"
    prompt="${prompt//__TARGET_PATH__/$TARGET_PATH}"
    prompt="${prompt//__LABEL__/$LABEL}"
    prompt="${prompt//__NEW_RELEASES__/$new}"
    prompt="${prompt//__BASE_TAG__/$base}"
    prompt="${prompt//__SCRIPT__/$SCRIPT_PATH}"
    printf '%s\n' "$prompt"
}

cmd_finish() {
    local status=${1:-} url=${2:-none} detail=${3:-} pending failures
    load_config || { echo "設定ファイルが読めない"; exit 1; }
    pending="$(state pending_published_at)"
    if [[ -z "$pending" ]]; then
        echo "start を実行していないため何もしない"
        exit 1
    fi
    if [[ "$status" == ok ]]; then
        update_state --arg p "$pending" '.last_published_at = $p | .consecutive_failures = 0 | .last_checked_at = $now | del(.pending_published_at, .pending_at_epoch)'
        if [[ "$url" != none ]]; then
            log "完了: 取り込み候補を起票した ${url}"
            echo "完了: 取り込み候補を起票した ${url}"
        else
            log "完了: 取り込む価値のあるものは見つからなかった（${detail:-理由の記載なし}）"
            echo "完了: 取り込む価値のあるものは見つからなかった"
        fi
        remove_worktree_later
        return 0
    fi
    failures="$(state consecutive_failures)"
    update_state --argjson f "$(( ${failures:-0} + 1 ))" '.consecutive_failures = $f | .last_checked_at = $now | del(.pending_published_at, .pending_at_epoch)'
    log "未完了: ${detail:-理由の申告なし}。記録は進めず次回に回す"
    echo "未完了: ${detail:-理由の申告なし}。記録は進めず次回に回す"
    remove_worktree_later
}

case "${1:-}" in
    precheck) cmd_precheck ;;
    start) cmd_start ;;
    finish) shift; cmd_finish "$@" ;;
    *) echo "使い方: plugin-release-watch.sh precheck | start | finish ok|fail <Issue の URL か none> [<一言>]" >&2; exit 2 ;;
esac
