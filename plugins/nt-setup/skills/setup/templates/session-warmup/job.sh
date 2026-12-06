# shellcheck shell=bash
# 決まった時刻に claude へ「ok」と1回話しかけ、利用枠の5時間の区切りを朝に寄せる（orca automations）
REQUIRED=()
DEFAULTS=("HOUR=7" "MINUTE=0" "DAYS=weekdays")

job_register() {
  local days="1-5"
  [[ "$(val DAYS)" == daily ]] && days="*"
  register_orca session-warmup "$(val MINUTE) $(val HOUR) * * $days" \
    "ok とだけ返して終われ。ツールは使うな。" "" "--model haiku --effort low" automations
}

job_post_install() {
  unregister_launchd com.claude.session-warmup
  rm -f "$HOME/.claude/scripts/session-warmup.sh"
}

job_uninstall() {
  [[ -n "$DRY_REGISTER" ]] || orca_remove_by_name session-warmup
}
