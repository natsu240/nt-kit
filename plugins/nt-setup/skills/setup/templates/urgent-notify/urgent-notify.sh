#!/bin/bash
# 引数のファイルに書かれた出来事を Opus の claude -p に読ませ、知らせる文面を出す。知らせることが無いときと失敗したときは何も出さず、失敗は記録だけに残す。
set -euo pipefail

export TZ=Asia/Tokyo
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"

STATE_DIR="$HOME/.claude/state/urgent-notify"
LOG_FILE="$STATE_DIR/urgent-notify.log"
PROMPT_FILE="$HOME/.claude/scripts/urgent-notify-prompt.md"
NOTHING="なし"
# 呼び出す bot の Bash ツールの上限（10分）より先に切る。
OPUS_TIMEOUT="${URGENT_NOTIFY_TIMEOUT:-540}"
GW=mcp__plugin_nt-developer_google-workspace__
# 外から来た文面を読ませるので、dontAsk でここに並べた読み取りだけを許す。
READ_TOOLS=(
  "Bash(gh auth status:*)" "Bash(gh pr view:*)" "Bash(gh pr list:*)" "Bash(gh issue view:*)" "Bash(gh issue list:*)" "Bash(gh search:*)"
  mcp__claude_ai_Slack__slack_read_channel mcp__claude_ai_Slack__slack_read_thread mcp__claude_ai_Slack__slack_read_canvas
  mcp__claude_ai_Slack__slack_read_file mcp__claude_ai_Slack__slack_read_user_profile mcp__claude_ai_Slack__slack_search_public
  mcp__claude_ai_Slack__slack_search_public_and_private mcp__claude_ai_Slack__slack_search_channels mcp__claude_ai_Slack__slack_search_users
  mcp__claude_ai_Notion__notion-search mcp__claude_ai_Notion__notion-fetch mcp__claude_ai_Notion__notion-get-comments
  mcp__claude_ai_Notion__notion-query-data-sources mcp__claude_ai_Notion__notion-query-meeting-notes
  "${GW}search_gmail_messages" "${GW}get_gmail_message_content" "${GW}get_gmail_messages_content_batch"
  "${GW}get_gmail_thread_content" "${GW}get_gmail_threads_content_batch" "${GW}list_calendars" "${GW}get_events"
  "${GW}search_drive_files" "${GW}list_drive_items" "${GW}get_drive_file_content" "${GW}search_docs" "${GW}get_doc_content"
  "${GW}get_doc_as_markdown" "${GW}list_document_comments" "${GW}list_spreadsheets" "${GW}get_spreadsheet_info"
  "${GW}read_sheet_values" "${GW}list_spreadsheet_comments" "${GW}get_presentation" "${GW}list_task_lists" "${GW}list_tasks" "${GW}get_task"
)

log() {
  printf '[%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$1" >>"$LOG_FILE"
}

# Link: 行が持ち主の PR のコメント・レビューを指すメンションなら 0 を返す。判定できなければ 1 を返す。
is_own_pr_mention() {
  local event=$1 link slug number me pr
  grep -m1 '^\[Orca event: ' <<<"$event" | grep -qF '[Orca event: GitHub · mentioned · ' || return 1
  link=$(grep -m1 '^Link: ' <<<"$event") || return 1
  [[ "$link" =~ ^Link:\ https://github\.com/([^/]+/[^/]+)/pull/([0-9]+)#(issuecomment|discussion_r|pullrequestreview)-?[0-9]+$ ]] || return 1
  slug=${BASH_REMATCH[1]}
  number=${BASH_REMATCH[2]}
  me=$(gh api user --jq .login 2>/dev/null) || return 1
  pr=$(gh pr view "$number" -R "$slug" --json author 2>/dev/null) || return 1

  jq -e --arg me "$me" '.author.login == $me' <<<"$pr" >/dev/null
}

mkdir -p "$STATE_DIR"
event_file="${1:?出来事を書いたファイルを渡せ}"

if [[ ! -f "$event_file" || "$(cd "$(dirname "$event_file")" && pwd -P)" != "$(cd "$STATE_DIR" && pwd -P)" ]]; then
  log "出来事のファイルが ${STATE_DIR} に無いので飛ばした: $event_file"
  exit 0
fi

event="$(cat "$event_file")"
rm -f "$event_file"

if [[ -z "$event" ]]; then
  log "出来事が空なので飛ばした"
  exit 0
fi

if is_own_pr_mention "$event"; then
  log "自分の PR のメンションなので飛ばした: $(head -n 1 <<<"$event")"
  exit 0
fi

prompt="$(cat "$PROMPT_FILE")

## この回を起こした出来事

$event"

log "開始: $(head -n 1 <<<"$event")"
set +e
result=$(cd "$STATE_DIR" && OTEL_RESOURCE_ATTRIBUTES="job=urgent-notify" \
  /usr/bin/perl -e 'alarm shift; exec @ARGV' "$OPUS_TIMEOUT" \
  claude -p --model opus --permission-mode dontAsk --tools Bash --allowedTools "${READ_TOOLS[@]}" \
  --output-format json "$prompt" 2>>"$LOG_FILE")
status=$?
set -e
log "終了コード $status $(jq -r '"turns=\(.num_turns) cost=$\(.total_cost_usd)"' <<<"$result" 2>/dev/null || true)"

if [[ $status -ne 0 ]]; then
  log "Opus で読めなかったので知らせずに飛ばした（${OPUS_TIMEOUT}秒で打ち切り）: $(head -n 1 <<<"$event")"
  exit 0
fi

text="$(jq -r '.result // empty' <<<"$result" 2>/dev/null || true)"
trimmed="$(tr -d '[:space:]' <<<"$text")"

[[ -n "$trimmed" && "$trimmed" != "$NOTHING" ]] || exit 0
printf '%s\n' "$text"
