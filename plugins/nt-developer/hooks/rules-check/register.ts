import type { Register } from 'claude-code'
import { denied } from '../otel/denials'
import { gitCommandCategory } from '../shell/git-category'
import { checkCommit, MOD } from './run'

export const register: Register = on => {
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    if (gitCommandCategory(e.command) !== 'commit') return next(e)
    const checked = await checkCommit($, e.command)
    if (checked.deny !== undefined) return denied($, e, MOD, checked.deny, checked.detail)

    const result = await next(e)
    if (checked.note === undefined || result.deny !== undefined) return result

    return { ...result, context: [...(result.context ?? []), checked.note] }
  }).catch(($, e, next) => next(e))
}
