import type { Job } from '../../scripts/setup.ts'

export default {
  description: 'Docker / Podman の名前の無いボリューム・タグの無いイメージ・ビルドの作業用コンテナを1日ごとに消す',
  files: [['nt-container-cleanup.sh', '~/.claude/scripts/nt-container-cleanup.sh', '755']],
  launchdPlist: 'com.claude.nt-container-cleanup.plist',
  systemdUnits: ['claude-nt-container-cleanup.service', 'claude-nt-container-cleanup.timer'],
} satisfies Job
