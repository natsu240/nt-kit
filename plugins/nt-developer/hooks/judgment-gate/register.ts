import type { EngineInterface, Register } from 'claude-code'
import { HANDOFF } from '../handoff/register'
import { denied } from '../otel/denials'
import { isAttendedSession } from '../shell/attended'
import { failedGuard } from '../shell/guard'
import { isOwnAsk } from '../shell/own-ask'
import { askedQuestions, calledSkills, isSkillNamed } from '../shell/records'
import { currentTurn } from '../shell/turn'
import { CONFIRM_BY_TOOL, implementDenial, multiSentenceQuestion, oneSentenceDenial, PLAN_CONFIRM } from './rules'

type AskInput = { questions?: { question: string }[] }

async function startDenial($: EngineInterface): Promise<string | undefined> {
  if (!(await isAttendedSession($))) return undefined

  return implementDenial(await calledSkills($), await askedQuestions($), await currentTurn($))
}

export const register: Register = on => {
  on('tool.call', { tool: 'AskUserQuestion' }, async ($, e, next) => {
    if (isOwnAsk(e)) return next(e)
    if (e.metadata?.source === PLAN_CONFIRM) return denied($, e, 'judgment-gate', CONFIRM_BY_TOOL)
    const long = multiSentenceQuestion((e as unknown as AskInput).questions ?? [])
    if (long !== undefined) return denied($, e, 'judgment-gate', oneSentenceDenial(long))

    return next(e)
  }).catch(($, e, next) => (next.called ? next(e) : { deny: failedGuard('AskUserQuestion', next.error) }))

  on('tool.call', { tool: 'Skill' }, async ($, e, next) => {
    if (e.agentId !== undefined || !isSkillNamed(e.skill, ['implement'])) return next(e)

    const reason = await startDenial($)

    return reason === undefined ? next(e) : denied($, e, 'judgment-gate', reason)
  }).catch(($, e, next) => (next.called ? next(e) : { deny: failedGuard('Skill', next.error) }))

  on('tool.call', { tool: HANDOFF }, async ($, e, next) => {
    if (e.agentId !== undefined || (e as unknown as { skill?: string }).skill !== 'implement') return next(e)

    const reason = await startDenial($)

    return reason === undefined ? next(e) : denied($, e, 'judgment-gate', reason)
  }).catch(($, e, next) => (next.called ? next(e) : { deny: failedGuard('handoff', next.error) }))
}
