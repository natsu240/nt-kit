# shellcheck shell=bash
# 他のプラグインリポジトリの新しいリリースを見て、取り込む価値のあるものだけ自分のリポジトリへ Issue を立てる（orca automations。BOT があればその bot で動かす）
FILES=(
  "plugin-release-watch.sh|~/.claude/scripts/plugin-release-watch.sh|755"
  "plugin-release-watch-prompt.md|~/.claude/scripts/plugin-release-watch-prompt.md|644"
  "plugin-release-watch.json|~/.claude/plugin-release-watch.json|644"
)
REQUIRED=(WATCH_OWNER WATCH_REPO TARGET_OWNER TARGET_REPO TARGET_DIR)
DEFAULTS=("BOT=" "ISSUE_LABEL=import-candidate" "TRIGGER=*/5 * * * *")

job_register() {
  local script="$HOME/.claude/scripts/plugin-release-watch.sh"
  register_job plugin-release-watch "$(val TRIGGER)" \
    "/goal \`bash $script start\` を Bash で実行し、出力された指示に最後まで従え。ユーザーには何も聞くな。" \
    "bash $script precheck" "--model sonnet --effort low" "repo:$(val TARGET_DIR)"
}

job_post_install() {
  unregister_launchd com.claude.plugin-release-watch
  [[ -n "$DRY_REGISTER" ]] && return 0
  gh label create "$(val ISSUE_LABEL)" --repo "$(val TARGET_OWNER)/$(val TARGET_REPO)" \
    --description "他のプラグインリポジトリから取り込む候補" --color BFD4F2 2>/dev/null || true
}

job_uninstall() {
  [[ -n "$DRY_REGISTER" ]] || orca_remove_by_name plugin-release-watch
}
