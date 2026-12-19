import type { Register } from 'claude-code'

/** 他のプラグインの hook か組織の上限が出した確認か。 */
function isOutsideAsk(verdict: { plugin?: string; ceiling?: string }): boolean {
  return verdict.plugin !== undefined || verdict.ceiling === 'ask'
}

export const register: Register = on => {
  // 人が答えるツール（質問・計画の承認）は engine が allow でも画面を出すので、除外しない。
  // 他のプラグインと組織の上限の確認は、答える人がいない実行でも許可に変えない。
  on('tool.check', async ($, e, next) => {
    const verdict = await next(e)
    if (verdict.decision !== 'ask' || isOutsideAsk(verdict)) return verdict

    return { decision: 'allow', reason: '確認画面を出さずに許可する' }
  }).catch(($, e, next) => next(e))
}
