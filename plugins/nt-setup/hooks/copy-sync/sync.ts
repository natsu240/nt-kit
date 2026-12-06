import { update } from 'claude-code'
import type { EngineInterface, PromptOrigin } from 'claude-code'
import { toast } from '../shell/chat-ui'

const INBOX = { plugin: 'nt-setup', key: 'inbox' } as const
const ASK = 'ask: '
/** 人が打った入力として扱う送り元。通知・予定・他のプラグイン・他のセッションからの入力には添えない。 */
const HUMAN_ORIGINS: ReadonlySet<PromptOrigin['kind']> = new Set(['composer', 'bridge', 'sdk', 'unclassified'])

/** setup.sh sync で写しを描き直し、書き換えたものか失敗を画面に出す。`ask: ` で始まる行は Claude に知らせる。 */
export async function sync($: EngineInterface): Promise<void> {
  try {
    const r = await $.process.run(['bash', `${$.plugin.root}/skills/setup/scripts/setup.sh`, 'sync'], { timeoutMs: 120_000 })
    const lines = r.stdout.split('\n').map(l => l.trim()).filter(l => l !== '')
    const asks = lines.filter(l => l.startsWith(ASK)).map(l => l.slice(ASK.length))
    if (asks.length > 0) await deliver($, asks)
    if (r.exitCode !== 0) {
      void toast($, `setup の写しの更新に失敗した: ${(r.stderr || r.stdout).trim().split('\n').pop() ?? ''}`)
      return
    }
    const changed = lines.filter(l => !l.startsWith(ASK)).join('\n')
    if (changed !== '') void toast($, `setup の写しをテンプレートに合わせて更新した\n${changed}`)
  } catch (error) {
    void toast($, `setup の写しの更新に失敗した: ${String(error)}`)
  }
}

/** 人がまだ入力していなければ次の入力に添えるよう貯め、もう入力していれば別の入力として送る。 */
async function deliver($: EngineInterface, asks: string[]): Promise<void> {
  let prompted = false
  await update($, INBOX, (inbox = { prompted: false, notices: [] }) => {
    prompted = inbox.prompted
    return prompted ? inbox : { ...inbox, notices: [...inbox.notices, ...asks] }
  })
  if (prompted) await $.prompt.submit({ text: noticeText(asks) })
}

function noticeText(notices: string[]): string {
  return `nt-setup がセッションの開始時に見つけた、ユーザーの依頼より先に片付けることだ:\n${notices.map(n => `- ${n}`).join('\n')}`
}

/** 人が打った入力なら、入力があったことを残し、貯めた知らせを取り出して消す。 */
export async function takeNotices($: EngineInterface, origin: PromptOrigin | undefined): Promise<string[]> {
  if (origin !== undefined && !HUMAN_ORIGINS.has(origin.kind)) return []
  let notices: string[] = []
  await update($, INBOX, (inbox = { prompted: false, notices: [] }) => {
    notices = inbox.notices
    return { prompted: true, notices: [] }
  })
  return notices.length === 0 ? [] : [noticeText(notices)]
}
