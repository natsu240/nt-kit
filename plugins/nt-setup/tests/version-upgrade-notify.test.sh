#!/usr/bin/env bash
# version-upgrade-notify の事前チェック・start・finish が、新着の判定・記録の進め方・持ち主への通知の積み方を正しく行うことを、ネットワークに出ずに検証する。

set -uo pipefail

TEMPLATE="$(cd "${BASH_SOURCE[0]%/*}/../skills/setup/templates/version-upgrade-notify" && pwd)"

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

# CHANGELOG の取得には FAKE_VERSION の見出しを返す偽の curl を置く。
setup_home() {
  local home bin
  home="$(mktemp -d)"
  bin="$home/.local/bin"
  mkdir -p "$bin" "$home/.claude/scripts"
  cp "$TEMPLATE/version-upgrade-notify.sh" "$TEMPLATE/version-upgrade-notify-prompt.md" "$home/.claude/scripts/"
  cat >"$bin/curl" <<'EOF'
#!/bin/bash
printf '## %s\n\n- something\n' "$FAKE_VERSION"
EOF
  # 平日 2:00〜7:00 に走らせても事前チェックが飛ばさないよう、曜日と時だけ土曜の昼にする。
  cat >"$bin/date" <<'EOF'
#!/bin/bash
[[ "$*" == "+%u %H" ]] && { echo "6 12"; exit 0; }
exec /bin/date "$@"
EOF
  chmod +x "$bin/curl" "$bin/date"
  echo "$home"
}

script() {
  HOME="$home" FAKE_VERSION="$version" bash "$home/.claude/scripts/version-upgrade-notify.sh" "$@"
}

# 積んだ通知のうち、正規表現に当たる行を持つものの数。
queued() {
  grep -l -E "$1" "$home/.claude/state/owner-notify/queue/"*.md 2>/dev/null | wc -l | tr -d ' '
}

state() {
  jq -r ".$1 // empty" "$home/.claude/state/version-upgrade-notify/state.json" 2>/dev/null
}

home="$(setup_home)"
version=2.1.300

script precheck
check "記録が無ければ事前チェックは通す" 0 "$?"
prompt="$(script start)"
check "start は初回の目印と最新版を指示文に埋める" yes "$([[ "$prompt" == *"なし（初回セットアップ）"* && "$prompt" == *"2.1.300"* ]] && echo yes || echo no)"
check "start は終わりのコマンドのパスを指示文に埋める" yes "$([[ "$prompt" == *"$home/.claude/scripts/version-upgrade-notify.sh finish ok"* ]] && echo yes || echo no)"
check "好みのファイルが無ければ start は「（なし）」を埋める" yes "$([[ "$prompt" == *'本人の好み: `（なし）`'* ]] && echo yes || echo no)"
check "start は書く行が無い回に空のファイルにしないよう指示する" yes "$([[ "$prompt" == *'`対象の変更なし` の1行だけを書け'* ]] && echo yes || echo no)"
script precheck
check "start の後で finish の前は事前チェックが飛ばす" 1 "$?"

printf '## 2.1.300\n\n**新機能**\n- 何か\n' >"$home/.claude/state/version-upgrade-notify/summary.md"
script finish ok >/dev/null
check "finish ok で記録を進める" 2.1.300 "$(state last_seen_version)"
check "finish ok で太字の見出し付きの要約を通知に積む" 1 "$(queued '^\*\*Claude Code 2\.1\.300\*\*$')"
script precheck
check "記録と同じなら事前チェックは飛ばす" 1 "$?"
prompt="$(script start)"
check "記録と同じなら start は終了コード1で終わる" 1 "$?"
check "記録と同じなら start は指示文を出さない" no "$([[ "$prompt" == *"__SUMMARY_FILE__"* || "$prompt" == *"summary.md"* ]] && echo yes || echo no)"
check "記録と同じなら start は実行中の印を付けない" "" "$(state pending_version)"

version=2.1.301
interests="$home/.claude/scripts/version-upgrade-notify-interests.md"
printf '\n' >"$interests"
prompt="$(script start)"
check "好みの写しが空なら start は「（なし）」を埋める" yes "$([[ "$prompt" == *'本人の好み: `（なし）`'* ]] && echo yes || echo no)"
printf '短い説明\n' >"$interests"
prompt="$(script start)"
check "好みの写しに中身があれば start はそのパスを埋める" yes "$([[ "$prompt" == *"本人の好み: \`$interests\`"* ]] && echo yes || echo no)"
script finish ok >/dev/null
check "要約が無ければ記録を進めない" 2.1.300 "$(state last_seen_version)"
check "要約が無ければ失敗を数える" 1 "$(state consecutive_failures)"

script start >/dev/null
printf 'x\n' >"$home/.claude/state/version-upgrade-notify/summary.md"
queue="$home/.claude/state/owner-notify/queue"
mv "$queue" "$queue.bak" && touch "$queue"
script finish ok >/dev/null 2>&1
rm "$queue" && mv "$queue.bak" "$queue"
check "通知に積めなかったら記録を進めない" 2.1.300 "$(state last_seen_version)"

script start >/dev/null
script finish fail 'テスト' >/dev/null
check "3回続けて失敗を数える" 3 "$(state consecutive_failures)"
script precheck
check "3回続けて失敗したら事前チェックは飛ばす" 1 "$?"
check "諦めたら記録だけ進める" 2.1.301 "$(state last_seen_version)"
check "諦めたことを通知に積む" 1 "$(queued '3回続けて失敗')"

check "start を経ない finish は失敗する" 1 "$(script finish ok >/dev/null; echo $?)"

version=2.1.302
script start >/dev/null
state_json="$home/.claude/state/version-upgrade-notify/state.json"
jq '.pending_at_epoch = 0' "$state_json" >"$state_json.tmp" && mv "$state_json.tmp" "$state_json"
script precheck
check "finish を呼ばずに期限が切れた回は失敗として数える" 1 "$(state consecutive_failures)"
check "期限が切れた実行中の印は消す" "" "$(state pending_version)"

rm -rf "$home"

echo "$((total - failures))/$total passed"
[[ "$failures" -eq 0 ]]
