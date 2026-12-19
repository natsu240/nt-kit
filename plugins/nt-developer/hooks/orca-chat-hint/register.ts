import type { Register } from 'claude-code'

const LIST_NOTE = 'ListAgents に Orca のチャットは出ない。'

/** ListAgents の結果に、Orca のチャットが一覧に出ないことを添える。 */
export const register: Register = on => {
  on('tool.call', { tool: 'ListAgents' }, async ($, e, next) => {
    const result = await next(e)
    if (result.deny !== undefined || result.isError === true) return result

    return { ...result, context: [...(result.context ?? []), LIST_NOTE] }
  }).catch(($, e, next) => next(e))
}
