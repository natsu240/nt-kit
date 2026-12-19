import type { Job } from '../../scripts/setup.ts'

const FORBID = 'Slack・GitHub・メール・カレンダー・ドキュメント・Notion に書き込むな。`orca bot reply`・`orca slack` を使うな。'

export default {
  description: '毎週月曜 9時に、Claude の応答の長さと長さへの不満の週ごとの集計を bot のチャットに知らせる（Orca の bot が時刻で起動）',
  required: ['BOT'],
  register: s =>
    s.registerBot({
      name: 'reply-length-watch',
      bot: s.val('BOT'),
      prompt: 'Skill ツールで nt-developer:otel-analysis を起動してから、mcp__nt-developer__otel_query を name に reply_length_weekly を渡して1回だけ呼び、返った文面のうち表はそのまま、長さの不満を言ったセッションの一覧は件数の1行にして最後のメッセージに書け。サブエージェントは使うな。ユーザーには何も聞くな。',
      when: '0 9 * * 1',
      precheck: '',
      model: '--model sonnet --effort low',
      results: 'chat',
      forbid: FORBID,
    }),
  uninstall: s => s.removeAutomation('reply-length-watch'),
} satisfies Job
