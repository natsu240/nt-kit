import type { Register } from 'claude-code'

/** 同梱のスクリプトを使う agent と、そのスクリプトの置き場所（プラグインの中の相対パス）。 */
const SCRIPT_DIRS: Record<string, string> = {
  'nt-developer:otel-analyst': 'skills/otel-analysis/scripts',
}

/** 依頼文の先頭に、agent が使うスクリプトの場所を足す。 */
function withScriptDir(prompt: string, dir: string): string {
  return `スクリプトの場所: ${dir}\n\n${prompt}`
}

export const register: Register = on => {
  on('agent.spawn', async ($, e, next) => {
    const relative = SCRIPT_DIRS[e.subagentType]
    if (relative === undefined) return next(e)
    return next({ ...e, prompt: withScriptDir(e.prompt, `${$.plugin.root}/${relative}`) })
  }).catch(($, e, next) => next(e))
}
