import type { Job } from '../../scripts/setup.ts'

export default {
  description: 'Orca の新しい正式リリースを普段の使い方と好みに刺さる変更に絞って要約し、自分が関わった Issue の動きと一緒に owner-notify から bot のチャットへ届ける（orca automations。BOT があればその bot で動かす）',
  files: [
    ['orca-release-notify.ts', '~/.claude/scripts/orca-release-notify.ts', '755'],
    ['orca-release-notify-prompt.md', '~/.claude/scripts/orca-release-notify-prompt.md', '644'],
    ['orca-release-notify-usage.md', '~/.claude/scripts/orca-release-notify-usage.md', '644'],
    ['orca-release-notify-interests.md', '~/.claude/scripts/orca-release-notify-interests.md', '644'],
    ['orca-release-notify.json', '~/.claude/orca-release-notify.json', '644'],
  ],
  scripts: ['job-lib.ts'],
  required: ['USAGE_PROFILE'],
  defaults: { BOT: '', ISSUE_REPOS: 'stablyai/orca anthropics/claude-code', TRIGGER: '*/5 * * * *', INTERESTS_PROFILE: '' },
  register: s => {
    const script = `${s.home}/.claude/scripts/orca-release-notify.ts`

    return s.registerJob({
      name: 'orca-release-notify',
      trigger: s.val('TRIGGER'),
      prompt: `\`node ${script} start\` を Bash で実行し、出力された指示に最後まで従え。ユーザーには何も聞くな。`,
      precheck: `node ${script} precheck`,
      extra: '--model sonnet --effort low',
      where: 'automations',
    })
  },
  uninstall: s => s.removeAutomation('orca-release-notify'),
} satisfies Job
