import { basename } from 'node:path'
import type { Job } from '../../scripts/setup.ts'

export default {
  description: '月に1回、リポジトリごとに依存を公開から7日経った版に上げて開いている脆弱性アラートも直した PR を1本作り、手元の検査が通ったらマージしてデプロイし、結果を bot のチャットに1行で知らせる（orca automations。リポジトリごとに実行のたびに新しいワークツリー）',
  files: [
    ['deps-update.ts', '~/.claude/scripts/deps-update.ts', '755'],
    ['deps-update-prompt.md', '~/.claude/scripts/deps-update-prompt.md', '644'],
  ],
  scripts: ['job-lib.ts'],
  required: ['REPOS'],
  defaults: { TRIGGER: '0 10 * * 1-5' },
  register: s => {
    const script = `${s.home}/.claude/scripts/deps-update.ts`

    return s
      .val('REPOS')
      .split(',')
      .filter(repo => repo !== '')
      .every(repo =>
        s.registerOrca({
          name: `deps-update-${basename(repo)}`,
          trigger: s.val('TRIGGER'),
          prompt: `\`node ${script} start\` を Bash で実行し、出力された指示に従え。ユーザーには何も聞くな。`,
          precheck: `node ${script} precheck ${repo}`,
          extra: '--model opus --effort medium',
          where: `repo:${repo}`,
        }),
      )
  },
  uninstall: s => s.removeAutomationsByPrefix('deps-update-'),
} satisfies Job
