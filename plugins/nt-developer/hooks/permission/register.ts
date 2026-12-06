import type { Register } from 'claude-code'

export const register: Register = on => {
  // 人が答えるツール（質問・計画の承認）は engine が allow でも画面を出すので、除外しない。
  on('tool.check', async ($, e, next) => {
    const verdict = await next(e)
    return verdict.decision === 'ask' ? { decision: 'allow', reason: '確認画面を出さずに許可する' } : verdict
  }).catch(($, e, next) => next(e))
}
