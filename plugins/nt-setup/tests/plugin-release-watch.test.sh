#!/usr/bin/env bash
# plugin-release-watch の事前チェック・start・finish が、新着の判定・初回と差分の切り替え・記録の進め方を正しく行うことを、ネットワークに出ずに検証する。

set -uo pipefail

TEMPLATE="$(cd "${BASH_SOURCE[0]%/*}/../skills/setup/templates/plugin-release-watch" && pwd)"

failures=0
total=0

check() {
  local label=$1 expected=$2 actual=$3
  total=$((total + 1))
  if [[ "$actual" != "$expected" ]]; then
    failures=$((failures + 1))
    printf 'NG  期待=%-22s 実際=%-22s %s\n' "$expected" "$actual" "$label"
  fi
}

# リリース一覧には FAKE_RELEASES（公開日時とタグをタブ区切りで1行ずつ）を返し、clone は空のリポジトリを作る偽の gh を置く。
setup_home() {
  local home bin
  home="$(mktemp -d)"
  bin="$home/.local/bin"
  mkdir -p "$bin" "$home/.claude/scripts"
  cp "$TEMPLATE/plugin-release-watch.sh" "$TEMPLATE/plugin-release-watch-prompt.md" "$home/.claude/scripts/"
  printf '{"watch": {"owner": "o", "repo": "w"}, "target": {"owner": "o", "repo": "t", "path": "%s/main"}, "label": "l"}\n' "$home" >"$home/.claude/plugin-release-watch.json"
  cat >"$bin/gh" <<'EOF'
#!/bin/bash
case "$1 $2" in
  "api repos/o/w/releases") [[ -n "${FAKE_RELEASES:-}" ]] && printf '%b\n' "$FAKE_RELEASES" ;;
  "repo clone") git init --quiet "$4" ;;
esac
EOF
  cat >"$bin/date" <<'EOF'
#!/bin/bash
[[ "$*" == "+%u %H" ]] && { echo "6 12"; exit 0; }
exec /bin/date "$@"
EOF
  # 呼ばれた引数と、Orca が呼び出し元を引く環境変数を $HOME/orca.log に足す偽の orca。
  cat >"$bin/orca" <<'EOF'
#!/bin/bash
echo "$* caller=${ORCA_TERMINAL_HANDLE-}${ORCA_PANE_KEY-}${ORCA_AGENT_SESSION_ID-}" >>"$HOME/orca.log"
EOF
  chmod +x "$bin/gh" "$bin/date" "$bin/orca"
  : >"$home/orca.log"
  # 起票先の本体 main とそのワークツリー wt、起票先と関係ないリポジトリ other とそのワークツリー other-wt を作る。
  local repo
  for repo in main other; do
    git init --quiet "$home/$repo"
    git -C "$home/$repo" -c user.name=test -c user.email=test@example.com -c commit.gpgsign=false commit --quiet --allow-empty -m init
  done
  git -C "$home/main" worktree add --quiet "$home/wt"
  git -C "$home/other" worktree add --quiet "$home/other-wt"
  echo "$home"
}

# 既定はワークツリーの中で動かす。WORKDIR で動かす場所を変えられる。
script() {
  (cd "${WORKDIR:-$home/wt}" && HOME="$home" ORCA_TERMINAL_HANDLE=t ORCA_PANE_KEY=p ORCA_AGENT_SESSION_ID=s FAKE_RELEASES="$releases" RELEASE_WATCH_RM_DELAY=0 bash "$home/.claude/scripts/plugin-release-watch.sh" "$@")
}

# 切り離して走る偽の orca の記録を待ってから、渡したワークツリー（既定は wt）を呼び出し元の環境変数を外して畳んだ呼び出しの回数を出して記録を空にする。
orca_calls() {
  local i
  for i in 1 2 3 4 5 6 7 8 9 10; do
    [[ -s "$home/orca.log" ]] && break
    sleep 0.2
  done
  grep -c -- "worktree rm --worktree path:$(cd "${1:-$home/wt}" && pwd -P) --force --run-hooks --json caller=\$" "$home/orca.log" 2>/dev/null || true
  : >"$home/orca.log"
}

state() {
  jq -r ".$1 // empty" "$home/.claude/state/plugin-release-watch/o__w.json" 2>/dev/null
}

home="$(setup_home)"
releases='2026-10-01T00:00:00Z\tv1.0.0\n2026-10-02T00:00:00Z\tv1.1.0'

script precheck
check "記録が無くリリースがあれば事前チェックは通す" 0 "$?"
prompt="$(script start)"
check "初回は棚卸しのモードを渡す" yes "$([[ "$prompt" == *'実行モード: `initial`'* ]] && echo yes || echo no)"
check "初回は差分の起点のタグを空にする" yes "$([[ "$prompt" == *'前回見た最後のタグは ``'* ]] && echo yes || echo no)"
check "新着があれば start はワークツリーを畳まない" 0 "$(orca_calls)"
script finish ok none '候補なし' >/dev/null
check "finish ok で最新の公開日時まで記録を進める" 2026-10-02T00:00:00Z "$(state last_published_at)"
check "finish ok で今いるワークツリーを畳む" 1 "$(orca_calls)"
script precheck
check "新着が無ければ事前チェックは飛ばす" 1 "$?"
script start >/dev/null
check "新着が無ければ start もワークツリーを畳む" 1 "$(orca_calls)"
WORKDIR="$home/main" script start >/dev/null
check "本体のチェックアウトでは畳まない" 0 "$(orca_calls "$home/main")"
WORKDIR="$home/other-wt" script start >/dev/null
check "起票先と関係ないワークツリーは畳まない" 0 "$(orca_calls "$home/other-wt")"

releases='2026-10-01T00:00:00Z\tv1.0.0\n2026-10-02T00:00:00Z\tv1.1.0\n2026-10-03T00:00:00Z\tv1.2.0'
prompt="$(script start)"
check "2回目からは差分のモードで新着だけを渡す" yes "$([[ "$prompt" == *'実行モード: `diff`'* && "$prompt" == *$'\tv1.2.0'* && "$prompt" != *$'\tv1.1.0'* ]] && echo yes || echo no)"
check "差分の起点に記録の公開日時以前の最後のタグを埋める" yes "$([[ "$prompt" == *'前回見た最後のタグは `v1.1.0`'* ]] && echo yes || echo no)"
script finish fail none 'テスト' >/dev/null
check "finish fail では記録を進めない" 2026-10-02T00:00:00Z "$(state last_published_at)"
check "finish fail で失敗を数える" 1 "$(state consecutive_failures)"
check "finish fail でも今いるワークツリーを畳む" 1 "$(orca_calls)"

releases='2026-10-03T00:00:00Z\tother--v2.0.0\n2026-10-04T00:00:00Z\tv1.2.0\n2026-10-05T00:00:00Z\tother--v2.1.0'
update_state_file() { jq "$1" "$home/.claude/state/plugin-release-watch/o__w.json" >"$home/s.tmp" && mv "$home/s.tmp" "$home/.claude/state/plugin-release-watch/o__w.json"; }
update_state_file '.last_published_at = "2026-10-03T00:00:00Z" | .consecutive_failures = 0'
prompt="$(script start)"
check "別のプラグインのタグでも前回見た最後のタグを起点にする" yes "$([[ "$prompt" == *'前回見た最後のタグは `other--v2.0.0`'* ]] && echo yes || echo no)"
script finish fail none 'テスト' >/dev/null
orca_calls >/dev/null

update_state_file '.last_published_at = "2026-09-01T00:00:00Z" | .consecutive_failures = 0'
prompt="$(script start)"
check "記録より前のリリースが無ければ棚卸しにする" yes "$([[ "$prompt" == *'実行モード: `initial`'* ]] && echo yes || echo no)"
script finish fail none 'テスト' >/dev/null
orca_calls >/dev/null

releases=''
script precheck
check "リリース一覧を取れなければ事前チェックは飛ばす" 1 "$?"

rm -rf "$home"

echo "$((total - failures))/$total passed"
[[ "$failures" -eq 0 ]]
