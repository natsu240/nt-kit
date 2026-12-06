#!/usr/bin/env bash
# orca-release-notify の事前チェック・start・finish が、新着の判定・記録の進め方・持ち主への通知の積み方を正しく行うことを、ネットワークに出ずに検証する。

set -uo pipefail

TEMPLATE="$(cd "${BASH_SOURCE[0]%/*}/../skills/setup/templates/orca-release-notify" && pwd)"

failures=0
total=0

check() {
  local label=$1 expected=$2 actual=$3
  total=$((total + 1))
  if [[ "$actual" != "$expected" ]]; then
    failures=$((failures + 1))
    printf 'NG  期待=%-12s 実際=%-12s %s\n' "$expected" "$actual" "$label"
  fi
}

# gh はリリース一覧に FAKE_RELEASES を、Issue の検索に1件を返して検索語を $HOME/gh-query に残す。
setup_home() {
  local home bin
  home="$(mktemp -d)"
  bin="$home/.local/bin"
  mkdir -p "$bin" "$home/.claude/scripts"
  cp "$TEMPLATE/orca-release-notify.sh" "$TEMPLATE/orca-release-notify-prompt.md" "$home/.claude/scripts/"
  printf '{"issue_repos": "stablyai/orca anthropics/claude-code"}\n' >"$home/.claude/orca-release-notify.json"
  cat >"$bin/gh" <<'EOF'
#!/bin/bash
case "$*" in
  "api repos/stablyai/orca/releases/tags/"*)
    [[ -z "${FAKE_NOTES_FAIL:-}" ]] || exit 1
    tag="${2##*/}"
    echo "notes of $tag"
    ;;
  "api repos/stablyai/orca/releases"*) printf '%s' "$FAKE_RELEASES" ;;
  "api user"*) echo me ;;
  *search/issues*)
    printf '%s\n' "$*" >"$HOME/gh-query"
    echo '{"items":[{"repository_url":"https://api.github.com/repos/stablyai/orca","number":37646,"title":"何かの不具合","state":"open","state_reason":null,"closed_at":null,"assignees":[{"login":"dev"}]},{"repository_url":"https://api.github.com/repos/anthropics/claude-code","number":106868,"title":"自分だけが書いた","state":"open","state_reason":null,"closed_at":null,"assignees":[]}]}'
    ;;
  "api repos/stablyai/orca/issues/37646/comments"*)
    printf '%s\n' "$2" >"$HOME/gh-comments-url"
    echo '[{"user":{"login":"dev"},"created_at":"2020-01-01T01:00:00Z","body":"直した"},{"user":{"login":"me"},"created_at":"2020-01-01T02:00:00Z","body":"ありがとう"}]'
    ;;
  "api repos/anthropics/claude-code/issues/106868/comments"*)
    echo '[{"user":{"login":"me"},"created_at":"2020-01-01T02:00:00Z","body":"追記"}]'
    ;;
  *) exit 1 ;;
esac
EOF
  # 平日 2:00〜7:00 に走らせても事前チェックが飛ばさないよう、曜日と時だけ土曜の昼にする。
  cat >"$bin/date" <<'EOF'
#!/bin/bash
[[ "$*" == "+%u %H" ]] && { echo "6 12"; exit 0; }
exec /bin/date "$@"
EOF
  chmod +x "$bin"/*
  echo "$home"
}

script() {
  HOME="$home" FAKE_RELEASES="$releases" bash "$home/.claude/scripts/orca-release-notify.sh" "$@"
}

# 積んだ通知のうち、正規表現に当たる行を持つものの数。
queued() {
  grep -l -E "$1" "$home/.claude/state/owner-notify/queue/"*.md 2>/dev/null | wc -l | tr -d ' '
}

state() {
  jq -r ".$1 // empty" "$home/.claude/state/orca-release-notify/state.json" 2>/dev/null
}

release() {
  printf '{"tag_name": "%s", "published_at": "%s", "draft": false, "prerelease": %s}' "$1" "$2" "${3:-false}"
}

home="$(setup_home)"
releases="[$(release v1.4.262 2026-11-17T10:00:00Z), $(release v1.4.261 2026-11-16T10:00:00Z), $(release android-v0.0.67 2026-11-18T10:00:00Z true)]"

script precheck
check "記録が無ければ事前チェックは通す" 0 "$?"
prompt="$(script start)"
check "初回の start は最新の正式リリース1件だけを指示文に埋める" yes "$([[ "$prompt" == *"- v1.4.262"* && "$prompt" != *"v1.4.261"* ]] && echo yes || echo no)"
check "start はプレリリースを無視する" no "$([[ "$prompt" == *"android-v0.0.67"* ]] && echo yes || echo no)"
check "初回の start は Open の Issue を探す" yes "$(grep -q 'author:me is:issue repo:stablyai/orca repo:anthropics/claude-code is:open' "$home/gh-query" && echo yes || echo no)"
input="$home/.claude/state/orca-release-notify/input"
check "start はリリースノートをファイルに書いて指示文にはパスだけ埋める" yes "$(grep -qx 'notes of v1.4.262' "$input/release-notes.md" && [[ "$prompt" == *"$input/release-notes.md"* && "$prompt" != *"notes of"* ]] && echo yes || echo no)"
check "start は Issue の状態と担当をファイルに書く" yes "$(grep -q '^## stablyai/orca#37646 何かの不具合' "$input/issues.md" && grep -qx -- '- 担当: dev' "$input/issues.md" && echo yes || echo no)"
check "初回は最後の他人のコメントだけを載せ、自分のコメントは載せない" yes "$(grep -qx '直した' "$input/issues.md" && ! grep -q 'ありがとう\|追記' "$input/issues.md" && echo yes || echo no)"
check "初回は他人のコメントが無い Open の Issue も今の状態を載せる" 1 "$(grep -c '^## anthropics/claude-code#106868' "$input/issues.md")"
check "start は終わりのコマンドのパスを指示文に埋める" yes "$([[ "$prompt" == *"$home/.claude/scripts/orca-release-notify.sh finish ok"* ]] && echo yes || echo no)"
check "好みのファイルが無ければ start は「（なし）」を埋める" yes "$([[ "$prompt" == *'本人の好み: `（なし）`'* ]] && echo yes || echo no)"
check "start は書く行が無い回に空のファイルにしないよう指示する" yes "$([[ "$prompt" == *'`対象の変更なし` の1行だけを書け'* ]] && echo yes || echo no)"
script precheck
check "start の後で finish の前は事前チェックが飛ばす" 1 "$?"

printf '## v1.4.262\n\n- 何か\n' >"$home/.claude/state/orca-release-notify/summary.md"
script finish ok >/dev/null
check "finish ok でリリースの記録を進める" 2026-11-17T10:00:00Z "$(state last_published_at)"
check "finish ok で Issue の確認時刻を進める" yes "$([[ -n "$(state last_issue_check_at)" ]] && echo yes || echo no)"
check "finish ok で太字の見出し付きの要約を通知に積む" 1 "$(queued '^\*\*Orca v1\.4\.262\*\*$')"
script precheck
check "記録と同じなら事前チェックは飛ばす" 1 "$?"
prompt="$(script start)"
check "記録と同じなら start は終了コード1で終わる" 1 "$?"
check "記録と同じなら start は実行中の印を付けない" "" "$(state pending_tags)"

releases="[$(release v1.4.264 2026-11-19T10:00:00Z), $(release v1.4.263 2026-11-18T10:00:00Z), $(release v1.4.262 2026-11-17T10:00:00Z)]"
since="$(state last_issue_check_at)"
interests="$home/.claude/scripts/orca-release-notify-interests.md"
printf '\n' >"$interests"
prompt="$(script start)"
check "好みの写しが空なら start は「（なし）」を埋める" yes "$([[ "$prompt" == *'本人の好み: `（なし）`'* ]] && echo yes || echo no)"
printf '短い説明\n' >"$interests"
prompt="$(script start)"
check "好みの写しに中身があれば start はそのパスを埋める" yes "$([[ "$prompt" == *"本人の好み: \`$interests\`"* ]] && echo yes || echo no)"
check "2回目以降の start は記録より新しいリリースを古い順に全部埋める" yes "$([[ "$prompt" == *$'- v1.4.263\n- v1.4.264'* && "$prompt" != *"v1.4.262"* ]] && echo yes || echo no)"
check "2回目以降の start は前回の確認時刻より後に動いた Issue を探す" yes "$(grep -q "updated:>=$since" "$home/gh-query" && echo yes || echo no)"
check "2回目以降の start は前回の確認時刻より後のコメントを取る" yes "$(grep -q "since=$since" "$home/gh-comments-url" && echo yes || echo no)"
check "2回目以降は前回の確認時刻より前のコメントしか無い Issue を載せない" "（なし）" "$(cat "$input/issues.md")"
script finish ok >/dev/null
check "要約が無ければ記録を進めない" 2026-11-17T10:00:00Z "$(state last_published_at)"
check "要約が無ければ Issue の確認時刻を進めない" "$since" "$(state last_issue_check_at)"
check "要約が無ければ失敗を数える" 1 "$(state consecutive_failures)"

script start >/dev/null
printf 'x\n' >"$home/.claude/state/orca-release-notify/summary.md"
queue="$home/.claude/state/owner-notify/queue"
mv "$queue" "$queue.bak" && touch "$queue"
script finish ok >/dev/null 2>&1
rm "$queue" && mv "$queue.bak" "$queue"
check "通知に積めなかったら記録を進めない" 2026-11-17T10:00:00Z "$(state last_published_at)"

script start >/dev/null
script finish fail 'テスト' >/dev/null
check "3回続けて失敗を数える" 3 "$(state consecutive_failures)"
script precheck
check "3回続けて失敗したら事前チェックは飛ばす" 1 "$?"
check "諦めたら記録だけ進める" 2026-11-19T10:00:00Z "$(state last_published_at)"
check "諦めたことを通知に積む" 1 "$(queued 'v1\.4\.263・v1\.4\.264 がリリースされましたが、要約の生成に3回続けて失敗')"

check "start を経ない finish は失敗する" 1 "$(script finish ok >/dev/null; echo $?)"

releases="[$(release v1.4.265 2026-11-20T10:00:00Z)]"
script start >/dev/null
state_json="$home/.claude/state/orca-release-notify/state.json"
jq '.pending_at_epoch = 0' "$state_json" >"$state_json.tmp" && mv "$state_json.tmp" "$state_json"
script precheck
check "finish を呼ばずに期限が切れた回は失敗として数える" 1 "$(state consecutive_failures)"
check "期限が切れた実行中の印は消す" "" "$(state pending_tags)"

FAKE_NOTES_FAIL=1 script start >/dev/null
check "リリースノートを取れなければ start は終了コード1で終わる" 1 "$?"
check "リリースノートを取れなければ失敗を数える" 2 "$(state consecutive_failures)"
check "リリースノートを取れなければ実行中の印を付けない" "" "$(state pending_tags)"

rm -rf "$home"

echo "$((total - failures))/$total passed"
[[ "$failures" -eq 0 ]]
