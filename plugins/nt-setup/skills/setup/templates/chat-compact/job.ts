import type { Job } from '../../scripts/setup.ts'

export default {
  description: 'bot の長く続くチャットが1時間以上あき、前回の圧縮の後に新しいやり取りがあれば /compact を送って会話を圧縮する（launchd・systemd で10分おき）',
  files: [['chat-compact.ts', '~/.claude/scripts/chat-compact.ts', '755']],
  scripts: ['job-lib.ts'],
  launchdPlist: 'com.claude.chat-compact.plist',
  systemdUnits: ['claude-chat-compact.service', 'claude-chat-compact.timer'],
  required: ['BOT'],
} satisfies Job
