import type { EngineInterface } from 'claude-code'
import { toast } from '../shell/chat-ui'
import { submitOrHold } from '../shell/deliver'
import { FOLLOW_UP, NOTICE_HEAD } from './judge'

/** 判定の入力を待っている間、メインのツールの呼び出しを止める理由。 */
export const WAITING_REASON = 'マージ後の判定を待っている。次の入力を待て'

/** まだ届いていない判定の入力の数。 */
let waiting = 0
let turnRunning = false
/** メインのターンが終わるのを待っている、判定の入力の送り出し。 */
let queued: (() => Promise<void>)[] = []

/** 判定の入力が届くまで、メインのツールの呼び出しを止めるか。 */
export function waitingForNotice(): boolean {
  return waiting > 0
}

/** マージ後の判定の入力を、メインのターンが終わってから送る。judge は送る直前に呼ぶ。入力のターンが始まるか、入らなかったら止めるのを解く。 */
export function sendNoticeWhenIdle($: EngineInterface, prepare: () => Promise<readonly (string | undefined)[]>, judge: () => Promise<string>): void {
  waiting++
  $.clock.after(0, async () => {
    const notes = await prepare().catch(() => [])
    queued.push(() => submitNotice($, notes, judge))
    if (!turnRunning) await flush()
  })
}

/** 判定の入力を送る。入らなかったら止めるのを解く。 */
async function submitNotice($: EngineInterface, notes: readonly (string | undefined)[], judge: () => Promise<string>): Promise<void> {
  try {
    const judged = await judge().catch(() => `マージ後の判定に失敗した。${FOLLOW_UP}`)
    const text = [...notes.filter((n): n is string => n !== undefined), judged].join('\n')
    if (!(await submitOrHold($, `${NOTICE_HEAD}\n${text}`))) waiting = Math.max(0, waiting - 1)
  } catch {
    waiting = Math.max(0, waiting - 1)
    void toast($, 'マージ後の判定の結果を送れなかった')
  }
}

async function flush(): Promise<void> {
  const jobs = queued
  queued = []
  for (const job of jobs) await job()
}

/** メインのターンの始まり。判定の入力のターンなら、止めるのを1件解く。 */
export function noticeTurnStarted(text: string): void {
  turnRunning = true
  if (waiting > 0 && text.includes(NOTICE_HEAD)) waiting--
}

/** メインのターンの終わり。待たせていた判定を裏で送る。 */
export function noticeTurnEnded($: EngineInterface): void {
  turnRunning = false
  if (queued.length > 0) $.clock.after(0, () => (turnRunning ? undefined : flush()))
}
