import type { Job } from '../../scripts/setup.ts'

export default {
  description: 'Keychain の認証情報と claude プロセスの状態を5分おきに記録する',
  files: [['credential-drift-watch.ts', '~/.claude/scripts/credential-drift-watch.ts', '755']],
  scripts: ['job-lib.ts'],
  launchdPlist: 'com.claude.credential-drift-watch.plist',
  onlyOs: 'Darwin',
} satisfies Job
