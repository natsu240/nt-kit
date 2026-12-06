import type { Register } from 'claude-code'
import { downProject, removedWorktrees, worktreeProject } from '../shell/compose'

/** Claude がワークツリーを消したら、そのワークツリーの compose を down する。設定はフォルダが消える前に読む。 */
export const register: Register = on => {
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const paths = removedWorktrees(e.command)
    if (paths.length === 0) return next(e)
    const projects: string[] = []
    for (const path of paths) projects.push(await worktreeProject($, path))
    const result = await next(e)
    if (result.deny === undefined && result.isError !== true) for (const name of projects) await downProject($, name)
    return result
  }).catch(($, e, next) => next(e))
}
