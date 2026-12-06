# shellcheck shell=bash
# Claude Code の新バージョンが出たら日本語で要約し、owner-notify から Slack の DM へ届ける（orca automations。BOT があればその bot で動かす）
FILES=(
  "version-upgrade-notify.sh|~/.claude/scripts/version-upgrade-notify.sh|755"
  "version-upgrade-notify-prompt.md|~/.claude/scripts/version-upgrade-notify-prompt.md|644"
  "version-upgrade-notify-interests.md|~/.claude/scripts/version-upgrade-notify-interests.md|644"
)
REQUIRED=()
DEFAULTS=("BOT=" "TRIGGER=*/5 * * * *" "INTERESTS_PROFILE=")

job_register() {
  local script="$HOME/.claude/scripts/version-upgrade-notify.sh"
  register_job version-upgrade-notify "$(val TRIGGER)" \
    "/goal \`bash $script start\` を Bash で実行し、出力された指示に最後まで従え。ユーザーには何も聞くな。" \
    "bash $script precheck" "--model haiku --effort low" automations
}

job_post_install() {
  unregister_launchd com.claude.version-upgrade-notify
}

job_uninstall() {
  [[ -n "$DRY_REGISTER" ]] || orca_remove_by_name version-upgrade-notify
}
