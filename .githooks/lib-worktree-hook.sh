# core.hooksPath が本体の .githooks を絶対パスで指していても、実行中のワークツリーにある同名の hook に引数と標準入力ごと置き換える。
run_worktree_hook() {
  local self="$1"
  shift
  local worktree_hook
  worktree_hook="$(git rev-parse --show-toplevel)/.githooks/$(basename "$self")"
  [ -f "$worktree_hook" ] || return 0
  [ "$(cd "$(dirname "$worktree_hook")" && pwd -P)" = "$(cd "$(dirname "$self")" && pwd -P)" ] && return 0
  exec bash "$worktree_hook" "$@"
}
