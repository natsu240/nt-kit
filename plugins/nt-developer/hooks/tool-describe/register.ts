import type { Register } from 'claude-code'

/** 説明が長く使う場面の限られる組み込みのツール。ToolSearch で読み込んでから使わせる。 */
const DEFERRED = /^(Artifact|Workflow)$/

export const register: Register = on => {
  on('tool.describe', { tool: DEFERRED }, async ($, e, next) => ({ ...(await next(e)), isDeferred: true }))
    .catch(($, e, next) => next(e))
}
