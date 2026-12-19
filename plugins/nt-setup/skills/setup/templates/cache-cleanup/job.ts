import { rmSync } from 'node:fs'
import type { Job } from '../../scripts/setup.ts'

export default {
  description: 'uv・npm・Homebrew のキャッシュと古い Podman イメージ・アプリ更新ファイル・Claude Code の旧版を毎日3時に消す',
  files: [['cache-cleanup.sh', '~/.claude/scripts/cache-cleanup.sh', '755']],
  launchdPlist: 'com.claude.cache-cleanup.plist',
  systemdUnits: ['claude-cache-cleanup.service', 'claude-cache-cleanup.timer'],
  // mac-cache-cleanup から改名したので、旧名の登録・写し・記録を外す。
  postInstall: s => {
    if (s.dry) return

    if (process.platform === 'darwin') {
      s.run(['launchctl', 'bootout', `gui/${process.getuid?.() ?? ''}/com.claude.mac-cache-cleanup`], { capture: true, check: false, merge: true })
      rmSync(`${s.home}/Library/LaunchAgents/com.claude.mac-cache-cleanup.plist`, { force: true })
    }
    for (const path of ['.claude/scripts/mac-cache-cleanup.sh', '.claude/state/nt-setup/mac-cache-cleanup.json']) rmSync(`${s.home}/${path}`, { force: true })
  },
} satisfies Job
