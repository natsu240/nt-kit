import type { EngineInterface, Register } from 'claude-code'

const GIT_WRITE = /(^|[;&|(\s])git\s+(-C\s+\S+\s+)?(commit|push)\b/

/** orca automations の共有の作業場所で動いているセッションか。 */
async function inAutomations($: EngineInterface): Promise<boolean> {
  const [home, root] = await Promise.all([$.env.get('HOME'), $.session.root()])

  return root === `${home}/.claude/state/nt-setup/automations`
}

/** orca automations のジョブで、後から戻る操作と git の commit・push を止める。 */
export const register: Register = on => {
  on('tool.call', { tool: 'SendMessage' }, async ($, e, next) => {
    if (!(await inAutomations($))) return next(e)

    return { deny: '🚫 orca automations のジョブでは SendMessage を使うな。この1回の実行はこのターンだけで完結させろ。' }
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    if (!GIT_WRITE.test(String((e as { command?: unknown }).command ?? '')) || !(await inAutomations($))) return next(e)

    return { deny: '🚫 orca automations のジョブでは git commit・git push をするな。' }
  }).catch(($, e, next) => next(e))
}
