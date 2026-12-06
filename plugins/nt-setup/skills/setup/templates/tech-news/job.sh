# shellcheck shell=bash
# 毎日 9時・13時・18時に技術ニュースを Web で調べ、持ち主が知らなさそうで興味がありそうなものだけを Slack の DM（SLACK_DM が空なら bot のチャット）に知らせる（Orca の bot が時刻で起動）
FILES=(
  "tech-news-prompt.md|~/.claude/scripts/tech-news-prompt.md|644"
)
REQUIRED=(BOT SLACK_USER)
DEFAULTS=("SLACK_DM=" "ZENN_USER=")

TECH_NEWS_FORBID="Slack・GitHub・メール・カレンダー・ドキュメント・Notion に書き込むな。\`orca bot reply\` と、\`orca slack find\` 以外の \`orca slack\` を使うな。"

job_register() {
  register_bot tech-news "$(val BOT)" \
    "\`$HOME/.claude/scripts/tech-news-prompt.md\` を Read ツールで読み、書いてある手順に従え。ユーザーには何も聞くな。" \
    "0 9,13,18 * * *" "" "--model opus --effort medium" "$(dm_or_chat)" "$TECH_NEWS_FORBID"
}

job_uninstall() {
  [[ -n "$DRY_REGISTER" ]] || orca_remove_by_name tech-news
}
