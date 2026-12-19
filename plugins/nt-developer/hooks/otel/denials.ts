import type { EngineInterface } from 'claude-code'
import { mainRoot } from '../shell/repo'
import { DENIAL_INDEX, ensureIndexTemplate, esRequest } from './es'

type Call = { tool: string; agentId?: string }

const REASON_LIMIT = 200
const ES_TIMEOUT_MS = 2_000

/** 止めていない記録の reason の書き出し。拒否を数える集計はこれで始まる記録を除く。 */
export const NOTE_PREFIXES = ['note: ', 'followup: '] as const

async function recordDenial($: EngineInterface, call: Call, mod: string, reason: string): Promise<void> {
  await ensureIndexTemplate($, DENIAL_INDEX, 'hooks/otel/denials-index-template.json')
  const cwd = await $.session.cwd()
  const now = await $.clock.now()
  const root = (await mainRoot($, cwd)) ?? cwd
  const doc = {
    '@timestamp': new Date(now).toISOString(),
    mod,
    tool: call.tool,
    reason: reason.slice(0, REASON_LIMIT),
    session_id: await $.session.id(),
    ...(call.agentId === undefined ? {} : { agent_id: call.agentId }),
    project: root.slice(root.lastIndexOf('/') + 1),
  }
  await esRequest($, `/${DENIAL_INDEX}/_doc`, doc, 'POST', ES_TIMEOUT_MS)
}

/** tool.call で返す拒否を作り、mod が止めたことを Elasticsearch に残す。記録は待たないので、Elasticsearch が止まっていても拒否はそのまま返る。 */
export function denied($: EngineInterface, call: Call, mod: string, reason: string): { deny: string } {
  void recordDenial($, call, mod, reason).catch(() => undefined)
  return { deny: reason }
}
