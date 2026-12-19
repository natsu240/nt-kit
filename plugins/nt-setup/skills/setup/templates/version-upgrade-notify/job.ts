import type { Job } from '../../scripts/setup.ts'

export default {
  description: 'Claude Code の新バージョンが出たら日本語で要約し、owner-notify から bot のチャットへ届ける（orca automations。BOT があればその bot で動かす）',
  files: [
    ['version-upgrade-notify.ts', '~/.claude/scripts/version-upgrade-notify.ts', '755'],
    ['version-upgrade-notify-prompt.md', '~/.claude/scripts/version-upgrade-notify-prompt.md', '644'],
    ['version-upgrade-notify-interests.md', '~/.claude/scripts/version-upgrade-notify-interests.md', '644'],
  ],
  scripts: ['job-lib.ts'],
  defaults: { BOT: '', TRIGGER: '*/5 * * * *', INTERESTS_PROFILE: '' },
  register: s => {
    const script = `${s.home}/.claude/scripts/version-upgrade-notify.ts`

    return s.registerJob({
      name: 'version-upgrade-notify',
      trigger: s.val('TRIGGER'),
      prompt: `\`node ${script} start\` を Bash で実行し、出力された指示に最後まで従え。ユーザーには何も聞くな。`,
      precheck: `node ${script} precheck`,
      extra: '--model haiku --effort low',
      where: 'automations',
    })
  },
  uninstall: s => s.removeAutomation('version-upgrade-notify'),
} satisfies Job
