import type { EngineInterface, Register } from 'claude-code'
import { planDecisionDenial, sessionSplitDenial, unreadPlanDenial } from '../plan-gate/rules'
import { failedGuard } from '../shell/guard'
import { isSkillNamed } from '../shell/records'
import { isScratchPath } from '../shell/state-change'
import { denied } from '../otel/denials'

/** commit・pr へ進む前に、計画の「決めたこと」等が揃っているかを見る。 */
async function shipDecisionDenial($: EngineInterface, skill: string): Promise<string | undefined> {
  if (!isSkillNamed(skill, ['commit', 'pr'])) return undefined
  const cwd = await $.session.cwd()
  return (await isScratchPath($, cwd)) ? undefined : planDecisionDenial($, cwd)
}

export const register: Register = on => {
  on('tool.call', { tool: 'Skill' }, async ($, e, next) => {
    const reason = (await unreadPlanDenial($, e.skill)) ?? (await sessionSplitDenial($, e.skill)) ?? (await shipDecisionDenial($, e.skill))
    return reason === undefined ? next(e) : denied($, e, 'guard-skill', reason)
  }).catch(($, e, next) => (next.called ? next(e) : { deny: failedGuard('Skill', next.error) }))
}
