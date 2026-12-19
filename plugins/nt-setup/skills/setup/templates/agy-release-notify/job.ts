import type { Job } from '../../scripts/setup.ts'

export default {
  description: 'Antigravity CLI（agy）の新しい正式リリースを普段の使い方と好みに刺さる変更に絞って要約し、owner-notify から bot のチャットへ届ける（orca automations。BOT があればその bot で動かす）',
  files: [
    ['agy-release-notify.ts', '~/.claude/scripts/agy-release-notify.ts', '755'],
    ['agy-release-notify-prompt.md', '~/.claude/scripts/agy-release-notify-prompt.md', '644'],
    ['agy-release-notify-usage.md', '~/.claude/scripts/agy-release-notify-usage.md', '644'],
    ['agy-release-notify-interests.md', '~/.claude/scripts/agy-release-notify-interests.md', '644'],
  ],
  scripts: ['job-lib.ts'],
  required: ['USAGE_PROFILE'],
  defaults: { BOT: '', TRIGGER: '*/5 * * * *', INTERESTS_PROFILE: '' },
  register: s => {
    const script = `${s.home}/.claude/scripts/agy-release-notify.ts`

    return s.registerJob({
      name: 'agy-release-notify',
      trigger: s.val('TRIGGER'),
      prompt: `\`node ${script} start\` を Bash で実行し、出力された指示に最後まで従え。ユーザーには何も聞くな。`,
      precheck: `node ${script} precheck`,
      extra: '--model sonnet --effort low',
      where: 'automations',
    })
  },
  uninstall: s => s.removeAutomation('agy-release-notify'),
} satisfies Job
