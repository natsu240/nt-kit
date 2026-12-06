#!/usr/bin/env bash

set -uo pipefail
unset GIT_DIR GIT_WORK_TREE

SCRIPT="$(cd "${BASH_SOURCE[0]%/*}" && pwd)/check-version-bump.sh"
[[ -f "$SCRIPT" ]] || { echo "check-version-bump.sh が見つかりません: $SCRIPT"; exit 1; }

failures=0
total=0

setup_repo() {
  REPO="$(mktemp -d)"
  git -C "$REPO" init -q -b main
  git -C "$REPO" config user.email test@example.com
  git -C "$REPO" config user.name test
  mkdir -p "$REPO/plugins/a/.claude-plugin"
  set_version 1.0.0
  echo "readme" > "$REPO/README.md"
  echo "body" > "$REPO/plugins/a/skill.md"
  git -C "$REPO" add -A
  git -C "$REPO" commit -q -m base
}

set_version() {
  printf '{"name":"a","version":"%s"}\n' "$1" > "$REPO/plugins/a/.claude-plugin/plugin.json"
}

commit_all() {
  git -C "$REPO" add -A
  git -C "$REPO" commit -q -m "$1"
}

run_case() {
  local expected=$1 label=$2 actual
  total=$((total + 1))
  (cd "$REPO" && bash "$SCRIPT" main feature >/dev/null 2>&1)
  if [[ $? -eq 0 ]]; then actual="pass"; else actual="deny"; fi
  if [[ "$actual" != "$expected" ]]; then
    failures=$((failures + 1))
    printf 'NG  期待=%-4s 実際=%-4s %s\n' "$expected" "$actual" "$label"
  fi
  rm -rf "$REPO"
}

setup_repo
git -C "$REPO" checkout -q -b feature
echo "changed" >> "$REPO/plugins/a/skill.md"
commit_all change
run_case deny "version を上げずに plugins/ を変更"

setup_repo
git -C "$REPO" checkout -q -b feature
echo "changed" >> "$REPO/plugins/a/skill.md"
set_version 1.0.1
commit_all change
run_case pass "version を上げて plugins/ を変更"

setup_repo
git -C "$REPO" checkout -q -b feature
echo "changed" >> "$REPO/README.md"
commit_all readme
run_case pass "README だけの変更"

setup_repo
git -C "$REPO" checkout -q -b feature
git -C "$REPO" checkout -q main
echo "other" >> "$REPO/plugins/a/skill.md"
set_version 1.0.1
commit_all "other pr"
git -C "$REPO" checkout -q feature
echo "changed" >> "$REPO/README.md"
commit_all readme
run_case pass "plugins/ に触れず、main 側だけが進んだ"

setup_repo
git -C "$REPO" checkout -q -b feature
echo "changed" >> "$REPO/plugins/a/skill.md"
set_version 1.0.1
commit_all change
git -C "$REPO" checkout -q main
echo "other" >> "$REPO/plugins/a/other.md"
set_version 1.0.1
commit_all "other pr"
git -C "$REPO" checkout -q feature
run_case deny "並行 PR が先に同じ version へ上げた"

setup_repo
git -C "$REPO" checkout -q -b feature
mkdir -p "$REPO/plugins/b/.claude-plugin"
echo '{"name":"b","version":"0.1.0"}' > "$REPO/plugins/b/.claude-plugin/plugin.json"
commit_all "new plugin"
run_case pass "新規プラグインの追加"

setup_repo
git -C "$REPO" checkout -q -b feature
git -C "$REPO" rm -rq plugins/a
commit_all "remove plugin"
run_case pass "プラグインの削除"

add_skill() {
  mkdir -p "$REPO/plugins/a/skills/$1"
  echo "body" > "$REPO/plugins/a/skills/$1/SKILL.md"
}

setup_repo
git -C "$REPO" checkout -q -b feature
add_skill new
set_version 1.0.1
commit_all "add skill"
run_case deny "skill を足したのに patch で上げた"

setup_repo
git -C "$REPO" checkout -q -b feature
add_skill new
set_version 1.1.0
commit_all "add skill"
run_case pass "skill を足して minor で上げた"

setup_repo
git -C "$REPO" checkout -q -b feature
mkdir -p "$REPO/plugins/a/hooks/guard"
echo "x" > "$REPO/plugins/a/hooks/guard/register.ts"
set_version 1.0.1
commit_all "add hook"
run_case deny "hook のフォルダを足したのに patch で上げた"

setup_repo
add_skill old
commit_all "base skill"
git -C "$REPO" checkout -q -b feature
git -C "$REPO" rm -rq plugins/a/skills/old
set_version 1.1.0
commit_all "remove skill"
run_case deny "skill を消したのに minor で上げた"

setup_repo
add_skill old
commit_all "base skill"
git -C "$REPO" checkout -q -b feature
git -C "$REPO" rm -rq plugins/a/skills/old
set_version 2.0.0
commit_all "remove skill"
run_case pass "skill を消して major で上げた"

setup_repo
git -C "$REPO" checkout -q -b feature
mkdir -p "$REPO/plugins/a/hooks/shell"
echo "x" > "$REPO/plugins/a/hooks/shell/strip.ts"
set_version 1.0.1
commit_all "add helper"
run_case pass "判定の部品だけのフォルダを足して patch で上げた"

setup_repo
add_skill old
commit_all "base skill"
git -C "$REPO" checkout -q -b feature
echo "changed" >> "$REPO/plugins/a/skills/old/SKILL.md"
set_version 1.0.1
commit_all "edit skill"
run_case pass "既存の skill の中身だけ変えて patch で上げた"

setup_repo
set_version 1.0.1
add_skill old
commit_all "base skill"
git -C "$REPO" checkout -q -b feature
git -C "$REPO" rm -rq plugins/a/skills/old
set_version 1.0.0
commit_all "reset version"
run_case pass "skill を消して version を 1.0.0 へ振り直した"

if [[ "$failures" -gt 0 ]]; then
  printf '\ncheck-version-bump: %d/%d 件が期待と違いました\n' "$failures" "$total"
  exit 1
fi
printf 'check-version-bump: %d 件すべて期待どおり\n' "$total"
