import type { Job } from '../../scripts/setup.ts'

export default {
  description: 'nt-kit のプラグインを Claude Code を起動していない間も最新にする',
  files: [['nt-plugin-auto-update.sh', '~/.claude/scripts/nt-plugin-auto-update.sh', '755']],
  defaults: { INTERVAL_SECONDS: '10' },
  launchdPlist: 'com.claude.nt-plugin-auto-update.plist',
  systemdUnits: ['claude-nt-plugin-auto-update.service', 'claude-nt-plugin-auto-update.timer'],
} satisfies Job
