import type { EngineInterface, Register } from 'claude-code'
import { isAttendedSession } from '../shell/attended'
import { failedGuard } from '../shell/guard'
import { agentBashDenial } from './readonly'
import { denied } from '../otel/denials'

type AgentCall = { run_in_background?: boolean; agentId?: string }

/** 人が見ているセッションのメインが前で走らせる Agent は、終わるまで画面が止まるので裏へ回す。 */
async function inBackground($: EngineInterface, e: AgentCall): Promise<boolean> {
  return e.agentId === undefined && e.run_in_background === false && (await isAttendedSession($))
}

async function agentType($: EngineInterface, agentId: string): Promise<string | undefined> {
  return (await $.agent.list()).find(a => a.id === agentId)?.type
}

export const register: Register = on => {
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const type = e.agentId === undefined ? undefined : await agentType($, e.agentId)
    if (type === undefined) return next(e)
    const reason = agentBashDenial(type, e.command)

    return reason === undefined ? next(e) : denied($, e, type.split(':').at(-1) ?? type, reason)
  }).catch(($, e, next) => (next.called ? next(e) : { deny: failedGuard('Bash', next.error) }))

  on('tool.call', { tool: 'Agent' }, async ($, e, next) => {
    return next((await inBackground($, e as AgentCall)) ? { ...e, run_in_background: true } : e)
  }).catch(($, e, next) => (next.called ? next(e) : { deny: failedGuard('Agent', next.error) }))
}
