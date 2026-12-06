#!/usr/bin/env bash
# owner-notify の事前チェックと取り出しが、積んだ通知だけを古い順に1回ずつ出すことを検証する。

set -uo pipefail

SCRIPT="$(cd "${BASH_SOURCE[0]%/*}/../skills/setup/templates/owner-notify" && pwd)/owner-notify.sh"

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

script() {
  HOME="$home" bash "$SCRIPT" "$@"
}

home="$(mktemp -d)"
queue="$home/.claude/state/owner-notify/queue"

script precheck
check "キューが無ければ事前チェックは飛ばす" 1 "$?"
mkdir -p "$queue"
printf '書きかけ\n' >"$queue/.1-a.md.tmp"
script precheck
check "書きかけの通知だけなら事前チェックは飛ばす" 1 "$?"

printf '二件目\n' >"$queue/2000-b.md"
printf '**一件目**\n\n- 項目\n' >"$queue/1000-a.md"
script precheck
check "積んだ通知があれば事前チェックは通す" 0 "$?"
out="$(script take)"
check "古い順に区切り線でつないで出す" "$(printf '**一件目**\n\n- 項目\n\n---\n\n二件目')" "$out"
check "出した通知は sent へ移す" "1000-a.md 2000-b.md" "$(ls "$home/.claude/state/owner-notify/sent" | tr '\n' ' ' | sed 's/ $//')"
check "書きかけの通知は残す" yes "$([[ -f "$queue/.1-a.md.tmp" ]] && echo yes || echo no)"
script precheck
check "出し終えたら事前チェックは飛ばす" 1 "$?"
check "積んだ通知が無ければ何も出さない" "" "$(script take)"

rm -rf "$home"

echo "$((total - failures))/$total passed"
[[ "$failures" -eq 0 ]]
