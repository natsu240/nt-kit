import type { Job } from '../../scripts/setup.ts'

export default {
  description: 'Claude Code を起動するたびに本体を最新にしてから、一番新しい版を起動する',
  files: [['claude-launcher.sh', '~/.local/bin/claude', '755']],
} satisfies Job
