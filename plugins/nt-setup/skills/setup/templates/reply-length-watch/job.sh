# shellcheck shell=bash
# 毎週月曜 9時に、Claude の応答の長さと長さへの不満の週ごとの集計を Slack の DM（SLACK_DM が空なら bot のチャット）に知らせる（Orca の bot が時刻で起動）
REQUIRED=(BOT)
DEFAULTS=("SLACK_DM=")

REPLY_LENGTH_FORBID="Slack・GitHub・メール・カレンダー・ドキュメント・Notion に書き込むな。\`orca bot reply\`・\`orca slack\` を使うな。"

job_register() {
  register_bot reply-length-watch "$(val BOT)" \
    "Skill ツールで nt-developer:otel-analysis を起動してから、mcp__nt-developer__otel_query を name に reply_length_weekly を渡して1回だけ呼び、返った文面をそのまま最後のメッセージに書け。サブエージェントは使うな。ユーザーには何も聞くな。" \
    "0 9 * * 1" "" "--model sonnet --effort low" "$(dm_or_chat)" "$REPLY_LENGTH_FORBID"
}

job_uninstall() {
  [[ -n "$DRY_REGISTER" ]] || orca_remove_by_name reply-length-watch
}
