import type { Register } from 'claude-code'
import type { FoundDoc, NkDeveloper } from '../types'
import { assertParsed, makeDoc } from './doc-search/rules'
import { mcpTextOf, searchGeneric } from './doc-search/run'
import { isAttended, toast } from './shell/chat-ui'
import { notifyBot, recordFailure } from './shell/notify-bot'
import { announceFixes } from './shell/fixes'
import { failedGuard } from './shell/guard'
import { AgentCancelled } from './shell/agents'
import { addPeriods, BULLET, codeBlockLines } from './shell/period'
import { denied } from './otel/denials'

function checkedDocs(text: string, docs: FoundDoc[], limit: number): { docs: FoundDoc[]; error?: string } {
  try {
    return { docs: assertParsed(text, docs, limit) }
  } catch (error) {
    return { docs: [], error: String(error instanceof Error ? error.message : error) }
  }
}

/** 窓口の既定の答え。$ を使う処理は、このプラグインが各イベントに付けた hook が答える。 */
const nkDeveloper: NkDeveloper = {
  search: async () => [],
  author: async () => ({ mergeable: false }),
  doc: async e => makeDoc(e.source, e.open, e.title, e.url, e.snippet),
  mcpText: async () => ({ text: '', failure: 'nt-developer が答えなかった' }),
  checkParsed: async e => checkedDocs(e.text, e.docs, e.limit),
  deny: async e => ({ deny: e.reason }),
  guardFailed: async e => failedGuard(e.label, { kind: e.kind, message: e.message } as never),
  periods: async e => addPeriods(e.path, e.text, e.complete),
  lineKinds: async e => ({ code: codeBlockLines(e.lines), bullet: e.lines.map(line => BULLET.test(line)) }),
  announceFixes: async () => undefined,
  toast: async () => undefined,
  attended: async e => e.isInteractive,
  notifyOwner: async () => 'nt-developer が答えなかった',
  recordFailure: async () => 'nt-developer が答えなかった',
}

export const register: Register = on => {
  on('engine.create', async ($, e, next) => {
    const beneath = await next(e)

    return { ...beneath, nkDeveloper }
  })

  on('nkDeveloper.search', async ($, e, next) => {
    const added = await next(e)
    if (added.deny !== undefined) return added

    const generic = await searchGeneric($, e, next.signal).catch(error => {
      if (error instanceof AgentCancelled) return []
      throw error
    })

    return { value: [...generic, ...added.value] }
  })

  on('nkDeveloper.mcpText', async ($, e, next) => ({ value: await mcpTextOf($, e, next.signal) }))
  on('nkDeveloper.deny', async ($, e) => ({ value: denied($, e, e.mod, e.reason) }))
  on('nkDeveloper.announceFixes', async ($, e) => ({ value: announceFixes($, e.service, e.fixes) }))
  on('nkDeveloper.attended', async ($, e) => ({ value: await isAttended($, e.isInteractive) }))
  on('nkDeveloper.notifyOwner', async ($, e) => ({ value: await notifyBot($, e.subject, e.body) }))
  on('nkDeveloper.recordFailure', async ($, e) => ({ value: await recordFailure($, e.subject, e.body) }))
  on('nkDeveloper.toast', async ($, e) => {
    await toast($, e.text)

    return { value: undefined }
  })
}
