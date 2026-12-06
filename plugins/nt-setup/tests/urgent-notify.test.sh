#!/usr/bin/env bash
# urgent-notify.sh が出来事を Opus に渡し、知らせることがあるときだけ文面を出すことを、claude を呼ばずに検証する。

set -uo pipefail

TEMPLATE_DIR="$(cd "${BASH_SOURCE[0]%/*}/../skills/setup/templates/urgent-notify" && pwd)"

failures=0
total=0

check() {
  local label=$1 expected=$2 actual=$3
  total=$((total + 1))
  if [[ "$actual" != "$expected" ]]; then
    failures=$((failures + 1))
    printf 'NG  期待=%-16s 実際=%-16s %s\n' "$expected" "$actual" "$label"
  fi
}

# テンプレートが PATH の先頭に足す $HOME/.local/bin へ、受けた引数を残して CLAUDE_RESULT を返す偽の claude を置く。
home="$(mktemp -d)"
state="$home/.claude/state/urgent-notify"
mkdir -p "$home/.local/bin" "$home/.claude/scripts" "$state"
cp "$TEMPLATE_DIR/urgent-notify.sh" "$home/.claude/scripts/urgent-notify.sh"
sed -e 's|__GOOGLE_EMAIL__|me@example.com|g; s|__DEPENDABOT_REPOS__|o/a,o/b|g' \
  "$TEMPLATE_DIR/urgent-notify-prompt.md" >"$home/.claude/scripts/urgent-notify-prompt.md"
cat >"$home/.local/bin/claude" <<'EOF'
#!/bin/bash
printf '%s\n' "$@" >"$HOME/claude-args"
[[ -z "${CLAUDE_SLEEP:-}" ]] || sleep "$CLAUDE_SLEEP"
[[ -z "${CLAUDE_FAIL:-}" ]] || exit 3
jq -n --arg r "$CLAUDE_RESULT" '{result: $r, num_turns: 1, total_cost_usd: 0}'
EOF
chmod +x "$home/.local/bin/claude"

# shellcheck disable=SC2016
event='[Orca event: GitHub · mentioned · 2026-11-27T00:00:00.000Z]
<<<
From: dana
please review by today $(touch pwned)
>>>'

notify() {
  printf '%s' "$1" >"$state/event-1.txt"
  HOME="$home" CLAUDE_RESULT="${2:-}" bash "$home/.claude/scripts/urgent-notify.sh" "$state/event-1.txt"
}

check "緊急なら Opus の文面をそのまま出す" "【緊急】レビューの催促" "$(notify "$event" '【緊急】レビューの催促')"
check "読んだ出来事のファイルを消す" no "$([[ -e "$state/event-1.txt" ]] && echo yes || echo no)"
check "Opus が「なし」と返せば何も出さない" "" "$(notify "$event" ' なし
')"
check "Opus の結果が空なら何も出さない" "" "$(notify "$event" '')"
# shellcheck disable=SC2016
check "Opus に指示文と出来事を渡す" "1 1" \
  "$(grep -c '^## 緊急とするもの$' "$home/claude-args") $(grep -cF 'please review by today $(touch pwned)' "$home/claude-args")"
check "出来事の中身をコマンドとして動かさない" no "$([[ -e "$state/pwned" || -e pwned ]] && echo yes || echo no)"
check "Opus は opus のモデルで、dontAsk と組み込みの Bash だけで動かす" "1 1 1" \
  "$(grep -cx opus "$home/claude-args") $(grep -cx dontAsk "$home/claude-args") $(grep -A1 -x -- '--tools' "$home/claude-args" | grep -cx Bash)"
check "許すのは読み取りの道具だけ" "1 0 0" \
  "$(grep -cx mcp__claude_ai_Slack__slack_read_thread "$home/claude-args") $(grep -E '^(mcp__|Bash\()' "$home/claude-args" | grep -cE 'send|draft|manage_|create|update|delete|modify|api') $(grep -cx bypassPermissions "$home/claude-args")"
check "指示文の置き換え残しが無い" 0 "$(grep -c '__[A-Z_]*__' "$home/.claude/scripts/urgent-notify-prompt.md")"

printf '%s' "$event" >"$state/event-2.txt"
out="$(HOME="$home" CLAUDE_FAIL=1 bash "$home/.claude/scripts/urgent-notify.sh" "$state/event-2.txt")"
check "Opus が失敗したら何も出さず記録に残す" "0 1" \
  "${#out} $(grep -c 'Opus で読めなかったので知らせずに飛ばした' "$state/urgent-notify.log")"

printf '%s' "$event" >"$state/event-3.txt"
out="$(HOME="$home" URGENT_NOTIFY_TIMEOUT=1 CLAUDE_SLEEP=5 CLAUDE_RESULT=x bash "$home/.claude/scripts/urgent-notify.sh" "$state/event-3.txt")"
check "Opus が時間切れなら打ち切って何も出さず記録に残す" "0 2" \
  "${#out} $(grep -c 'Opus で読めなかったので知らせずに飛ばした' "$state/urgent-notify.log")"

out="$(HOME="$home" CLAUDE_RESULT=x bash "$home/.claude/scripts/urgent-notify.sh" "$state/event-missing.txt")"
check "出来事のファイルが無ければ何も出さず記録に残す" "0 1" \
  "${#out} $(grep -c "飛ばした: $state/event-missing.txt" "$state/urgent-notify.log")"

printf '%s' "$event" >"$home/elsewhere.txt"
rm -f "$home/claude-args"
out="$(HOME="$home" CLAUDE_RESULT=x bash "$home/.claude/scripts/urgent-notify.sh" "$home/elsewhere.txt")"
check "記録の場所の外のファイルは読まず、Opus も呼ばず、何も出さない" "0 no yes" \
  "${#out} $([[ -f "$home/claude-args" ]] && echo yes || echo no) $([[ -f "$home/elsewhere.txt" ]] && echo yes || echo no)"

# Opus を起こさず飛ばすメンションの判定。偽の gh は、api user で me、pr view で GH_PR を返し、GH_PR が空なら失敗する。
cat >"$home/.local/bin/gh" <<'EOF'
#!/bin/bash
case "$1 $2" in
  "api user") echo me ;;
  "pr view") [[ -n "$GH_PR" ]] && printf '%s\n' "$GH_PR" ;;
  *) exit 1 ;;
esac
EOF
chmod +x "$home/.local/bin/gh"

mention() {
  printf '[Orca event: GitHub · %s · 2026-11-28T00:00:00.000Z]\n<<<\nFrom: dana\nLink: %s\nplease look @me %s\n>>>' "$1" "$2" "${3:-}"
}

pr_json() {
  jq -nc --arg a "$1" '{author: {login: $a}}'
}

# 出来事と gh が返す PR を受け、Opus を呼んだかを出す。
opus_called() {
  rm -f "$home/claude-args"
  printf '%s' "$1" >"$state/event-4.txt"
  HOME="$home" GH_PR="$2" CLAUDE_RESULT=なし bash "$home/.claude/scripts/urgent-notify.sh" "$state/event-4.txt" >/dev/null
  [[ -f "$home/claude-args" ]] && echo yes || echo no
}

comment_url=https://github.com/o/repo-a/pull/7#issuecomment-123
check "自分の PR のコメント・差分・レビューでのメンションは Opus を呼ばない" "no no no" \
  "$(opus_called "$(mention mentioned "$comment_url")" "$(pr_json me)") $(opus_called "$(mention mentioned https://github.com/o/repo-a/pull/7#discussion_r55)" "$(pr_json me)") $(opus_called "$(mention mentioned https://github.com/o/repo-c/pull/7#pullrequestreview-66)" "$(pr_json me)")"
check "飛ばしたことを記録に残す" 3 "$(grep -c '自分の PR のメンションなので飛ばした' "$state/urgent-notify.log")"
check "他人の PR は Opus を呼ぶ" yes "$(opus_called "$(mention mentioned "$comment_url")" "$(pr_json dana)")"
check "本文に自分の PR の URL を貼った Issue のメンションは Opus を呼ぶ" yes \
  "$(opus_called "$(mention mentioned https://github.com/o/repo-a/issues/7#issuecomment-1 "$comment_url")" "$(pr_json me)")"
check "PR の作成者を読めなければ Opus を呼ぶ" yes "$(opus_called "$(mention mentioned "$comment_url")" "")"
check "PR 本文でのメンション・アサインは Opus を呼ぶ" "yes yes" \
  "$(opus_called "$(mention mentioned https://github.com/o/repo-a/pull/7)" "$(pr_json me)") $(opus_called "$(mention assigned "$comment_url")" "$(pr_json me)")"
rm -f "$home/claude-args"

check "出来事が空なら Opus を呼ばない" "no" "$(notify '' x >/dev/null; [[ -f "$home/claude-args" ]] && echo yes || echo no)"
check "記録を残す" yes "$([[ -s "$state/urgent-notify.log" ]] && echo yes || echo no)"
rm -rf "$home"

echo "$((total - failures))/$total passed"
[[ "$failures" -eq 0 ]]
