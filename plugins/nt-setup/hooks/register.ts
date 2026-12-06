import type { Register } from 'claude-code'
import { closeAfterTurn, countPrompt, keepOpen } from './automations-close/close'
import { register as guardAutomations } from './automations-close/guard'
import { register as guardBotSoul } from './bot-soul/guard'
import { register as checkupGaps, startCheckupGaps } from './checkup-gaps/register'
import { sync, takeNotices } from './copy-sync/sync'
import { register as issueHistory, startIssueHistory } from './issue-history/search'
import { isAttended } from './shell/chat-ui'
import { register as techNewsSent, startTechNewsSent } from './tech-news/sent'

// hooks.json の modules は1つしか読まれないので、ここでまとめる。
export const register: Register = (on, options) => {
  checkupGaps(on, options)
  guardBotSoul(on, options)
  guardAutomations(on, options)
  techNewsSent(on, options)
  issueHistory(on, options)

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await startCheckupGaps($)
    await startTechNewsSent($)
    await startIssueHistory($)
    // 最初の session.start は最初の入力より前に待たれるので、裏で走らせる。
    if (await isAttended($, e.isInteractive)) {
      $.clock.after(0, () => void sync($))
    }
    return started
  })

  on('turn.start', async ($, e, next) => {
    keepOpen(e.agentId)
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    await closeAfterTurn($, e).catch(() => undefined)
    return done
  })

  on('prompt.submit', async ($, e, next) => {
    countPrompt(e.isMeta)
    const notices = await takeNotices($, e.origin)
    return next(notices.length === 0 ? e : { ...e, context: [...(e.context ?? []), ...notices] })
  }).catch(($, e, next) => next(e))
}
