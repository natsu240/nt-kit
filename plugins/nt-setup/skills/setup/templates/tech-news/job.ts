import type { Job } from '../../scripts/setup.ts'

const FORBID = 'Slack・GitHub・メール・カレンダー・ドキュメント・Notion に書き込むな。`orca bot reply`・`orca slack` を使うな。'

export default {
  description: '毎日 9時・13時・18時に技術ニュースを Web で調べ、持ち主が知らなさそうで興味がありそうなものだけを bot のチャットに知らせる（Orca の bot が時刻で起動）',
  files: [['tech-news-prompt.md', '~/.claude/scripts/tech-news-prompt.md', '644']],
  required: ['BOT'],
  defaults: { ZENN_USER: '' },
  register: s =>
    s.registerBot({
      name: 'tech-news',
      bot: s.val('BOT'),
      prompt: `\`${s.home}/.claude/scripts/tech-news-prompt.md\` を Read ツールで読み、書いてある手順に従え。ユーザーには何も聞くな。`,
      when: '0 9,13,18 * * *',
      precheck: '',
      model: '--model opus --effort medium',
      results: 'chat',
      forbid: FORBID,
    }),
  uninstall: s => s.removeAutomation('tech-news'),
} satisfies Job
