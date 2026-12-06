#!/usr/bin/env bash
# claude の差し込みスクリプトが、起動したフォルダに応じた project と worktree を OTEL_RESOURCE_ATTRIBUTES に足し、引数をそのまま本物の claude へ渡すことを検証する。

set -uo pipefail

SHIM="$(cd "${BASH_SOURCE[0]%/*}/../skills/setup/templates/otel" && pwd)/claude-otel-shim.sh"

failures=0
total=0

check() {
  local label=$1 expected=$2 actual=$3
  total=$((total + 1))
  if [[ "$actual" != "$expected" ]]; then
    failures=$((failures + 1))
    printf 'NG  期待=%s 実際=%s %s\n' "$expected" "$actual" "$label"
  fi
}

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

mkdir -p "$work/shim" "$work/real"
cp "$SHIM" "$work/shim/claude"
printf '#!/bin/bash\nprintf "%%s|%%s\\n" "${OTEL_RESOURCE_ATTRIBUTES:-}" "$*"\n' >"$work/real/claude"
chmod +x "$work/shim/claude" "$work/real/claude"

git init -q "$work/my repo"
git -C "$work/my repo" -c user.email=t@example.com -c user.name=t commit -q --allow-empty -m init
git -C "$work/my repo" worktree add -q "$work/worktrees/issue-1" -b issue-1
mkdir -p "$work/plain"

# 差し込みのフォルダをシンボリックリンク経由でも PATH に並べ、自分自身を本物と取り違えないことも確かめる。
ln -s "$work/shim" "$work/shim-link"
run() {
  local dir=$1 attrs=$2
  shift 2
  (
    cd "$dir" || exit 1
    if [[ -n "$attrs" ]]; then export OTEL_RESOURCE_ATTRIBUTES="$attrs"; else unset OTEL_RESOURCE_ATTRIBUTES; fi
    PATH="$work/shim-link:$work/shim:$work/real:/usr/bin:/bin" "$work/shim-link/claude" "$@"
  )
}

check "本体のチェックアウト" "project=my_repo|" "$(run "$work/my repo" "")"
check "ワークツリーは本体のフォルダ名とワークツリー名" "project=my_repo,worktree=issue-1|" "$(run "$work/worktrees/issue-1" "")"
check "作業ツリーの無いワークツリーの .git の中でも起動する" "project=my_repo|" "$(run "$work/my repo/.git/worktrees/issue-1" "")"
check "git の外はフォルダ名" "project=plain|" "$(run "$work/plain" "")"
check "既にある project は上書きしない" "project=x,job=y|" "$(run "$work/plain" "project=x,job=y")"
check "project を渡されてもワークツリー名は足す" "project=x,job=y,worktree=issue-1|" "$(run "$work/worktrees/issue-1" "project=x,job=y")"
check "既にある worktree は上書きしない" "project=x,worktree=w|" "$(run "$work/worktrees/issue-1" "project=x,worktree=w")"
check "他の属性の後ろに足す" "job=y,project=plain|" "$(run "$work/plain" "job=y")"
check "引数をそのまま渡す" "project=plain|-p hello world" "$(run "$work/plain" "" -p 'hello world')"
check "本物が無ければ 127" "127" "$(cd "$work/plain" && PATH="$work/shim:/usr/bin:/bin" "$work/shim/claude" >/dev/null 2>&1; echo $?)"

echo "$((total - failures))/$total passed"
[[ "$failures" -eq 0 ]]
