import type { EngineInterface, Register, TurnCompleteInput } from 'claude-code'
import { isAttendedSession } from '../shell/attended'
import { failedGuard } from '../shell/guard'
import { judgeReport } from './report'
import { skillGateDenial } from '../shell/skill-gate'
import { currentTurn, startTurn, updateTurn } from '../shell/turn'
import { delegatesWebResearch, forkDenial, genericAgentDenial, PHANTOM_AGENT_CALL, printsAgentCall, teamDenial, WEB_RESEARCH_DELEGATION } from './rules'
import { denied } from '../otel/denials'

type AgentCall = { subagent_type?: string; team_name?: string; prompt?: string; description?: string; run_in_background?: boolean; agentId?: string }

/** メインのループの依頼が、外部ウェブ調査の丸投げか research 未起動の researcher なら拒否文を返す。design-reviewer は前提を疑うために自分で公式ドキュメントを調べる役なので止めない。 */
async function researchDelegationDenial($: EngineInterface, e: AgentCall, subagentType: string): Promise<string | undefined> {
  if (e.agentId !== undefined || subagentType === 'claude-code-guide' || subagentType === 'nt-developer:otel-analyst' || subagentType === 'nt-developer:design-reviewer' || subagentType.startsWith('nt-developer:deep-review-')) return undefined
  if (subagentType === 'nt-developer:researcher') return skillGateDenial($, undefined, 'research', 'Agent(nt-developer:researcher)')
  return delegatesWebResearch(`${e.prompt ?? ''} ${e.description ?? ''}`) ? WEB_RESEARCH_DELEGATION : undefined
}

/** Agent の起動を止める理由を1つ返す。複数当たるときは先に調べたものを返す。 */
async function agentDenial($: EngineInterface, e: AgentCall): Promise<string | undefined> {
  const subagentType = e.subagent_type ?? ''
  const sync = genericAgentDenial(subagentType)
  if (sync !== undefined) return sync
  const research = await researchDelegationDenial($, e, subagentType)
  if (research !== undefined) return research
  const shape = forkDenial(subagentType) ?? teamDenial(e.team_name ?? '')
  if (shape !== undefined) return shape
  if (subagentType === 'nt-developer:browser-operator' && !(await $.env.get('NT_UNATTENDED'))) {
    const browser = await skillGateDenial($, e.agentId, 'browserOperation', 'Agent(nt-developer:browser-operator)')
    if (browser !== undefined) return browser
  }
  if (subagentType === 'nt-developer:otel-analyst') return skillGateDenial($, e.agentId, 'otelAnalysis', 'Agent(nt-developer:otel-analyst)')
  return undefined
}

/** 人が見ているセッションのメインが前で走らせる Agent は、終わるまで画面が止まるので裏へ回す。 */
async function inBackground($: EngineInterface, e: AgentCall): Promise<boolean> {
  return e.agentId === undefined && e.run_in_background === false && (await isAttendedSession($))
}

/** メインのターンが Agent の呼び出しを本文へ印字しただけで終わったら、訂正を求める入力を送る。印字はツール呼び出しではないので tool.call には現れない。 */
export async function remindPhantomAgentCall($: EngineInterface, e: TurnCompleteInput): Promise<void> {
  if (e.agentId !== undefined || e.reason !== 'answer' || !printsAgentCall(e.answer)) return
  const turn = await currentTurn($)
  // 送った訂正への応答でまた印字しても、もう一度は送らない
  if (turn.agentCalls > 0 || turn.prompt === PHANTOM_AGENT_CALL) return
  await startTurn($, PHANTOM_AGENT_CALL)
  $.clock.after(1, () => void $.prompt.submit({ text: PHANTOM_AGENT_CALL }).catch(() => undefined))
}

export const register: Register = on => {
  on('tool.call', { tool: 'Agent' }, async ($, e, next) => {
    if (e.agentId === undefined) await updateTurn($, turn => ({ ...turn, agentCalls: turn.agentCalls + 1 }))
    const call = e as AgentCall
    const reason = await agentDenial($, call)
    if (reason !== undefined) return denied($, e, 'guard-agent', reason)

    return next((await inBackground($, call)) ? { ...e, run_in_background: true } : e)
  }).catch(($, e, next) => (next.called ? next(e) : { deny: failedGuard('Agent', next.error) }))

  on('agent.report', async ($, e, next) => {
    const result = await next(e)
    if (result.consumed !== undefined) return result

    return { ...result, text: await judgeReport($, e, result.text).catch(() => result.text) }
  }).catch(($, e, next) => next(e))
}
