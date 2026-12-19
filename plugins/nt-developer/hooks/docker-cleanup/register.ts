import type { EngineInterface, Register } from 'claude-code'
import { downProject, removedWorktrees, worktreeProject } from '../shell/compose'
import { effectiveCwd } from '../shell/effective-cwd'
import { composeUps, recordUp, upProject } from './session'

/** コマンドが compose up したプロジェクトを、会話の終わりに down する対象として記録する。 */
async function recordComposeUps($: EngineInterface, command: string): Promise<void> {
  const ups = composeUps(command)
  if (ups.length === 0) return

  const cwd = await effectiveCwd($, command, await $.session.cwd())
  const names: string[] = []
  for (const options of ups) names.push(await upProject($, options, cwd))
  await recordUp($, names.filter(name => name !== ''))
}

/** Claude がワークツリーを消したら、そのワークツリーの compose を down する。設定はフォルダが消える前に読む。compose up したプロジェクトは記録する。 */
export const register: Register = on => {
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const paths = removedWorktrees(e.command)
    const projects: string[] = []
    for (const path of paths) projects.push(await worktreeProject($, path))
    const result = await next(e)
    if (result.deny !== undefined) return result

    await recordComposeUps($, e.command).catch(() => undefined)
    if (result.isError !== true) for (const name of projects) await downProject($, name)

    return result
  }).catch(($, e, next) => next(e))
}
