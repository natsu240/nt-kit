# shellcheck shell=bash
# Orca の新しい正式リリースを普段の使い方と好みに刺さる変更に絞って要約し、自分の Issue の動きと一緒に owner-notify から Slack の DM へ届ける（orca automations。BOT があればその bot で動かす）
FILES=(
  "orca-release-notify.sh|~/.claude/scripts/orca-release-notify.sh|755"
  "orca-release-notify-prompt.md|~/.claude/scripts/orca-release-notify-prompt.md|644"
  "orca-release-notify-usage.md|~/.claude/scripts/orca-release-notify-usage.md|644"
  "orca-release-notify-interests.md|~/.claude/scripts/orca-release-notify-interests.md|644"
  "orca-release-notify.json|~/.claude/orca-release-notify.json|644"
)
REQUIRED=(USAGE_PROFILE)
DEFAULTS=("BOT=" "ISSUE_REPOS=stablyai/orca anthropics/claude-code" "TRIGGER=*/5 * * * *" "INTERESTS_PROFILE=")

job_register() {
  local script="$HOME/.claude/scripts/orca-release-notify.sh"
  register_job orca-release-notify "$(val TRIGGER)" \
    "/goal \`bash $script start\` を Bash で実行し、出力された指示に最後まで従え。ユーザーには何も聞くな。" \
    "bash $script precheck" "--model sonnet --effort low" automations
}

job_uninstall() {
  [[ -n "$DRY_REGISTER" ]] || orca_remove_by_name orca-release-notify
}
