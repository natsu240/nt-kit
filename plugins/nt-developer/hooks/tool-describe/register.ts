import type { Register } from 'claude-code'

/** 説明が長く使う場面の限られる組み込みのツール。ToolSearch で読み込んでから使わせる。 */
const DEFERRED = /^(Artifact|Workflow)$/
const WEB_TOOL = /^(WebFetch|WebSearch)$/

const WEB_RULE = '外部の公開情報を調べるときは、先に Skill ツールで nt-developer:research を起動しろ。'

/** 説明の末尾にルールを足す。 */
export function withRule(description: string, rule: string): string {
  return description.includes(rule) ? description : `${description}\n\n${rule}`
}

export const register: Register = on => {
  on('tool.describe', { tool: DEFERRED }, async ($, e, next) => ({ ...(await next(e)), isDeferred: true }))
    .catch(($, e, next) => next(e))

  on('tool.describe', { tool: WEB_TOOL }, async ($, e, next) => {
    const described = await next(e)
    return { ...described, description: withRule(described.description, WEB_RULE) }
  }).catch(($, e, next) => next(e))
}
