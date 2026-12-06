import type { EngineInterface, Timer, TurnCompleteInput } from 'claude-code'
import { run } from '../shell/process'

const CLOSE_DELAY_MS = 30_000

let pending: Timer | undefined
let prompts = 0

/** 送られたプロンプトを数える。2回目からは人が話しているとみなす。 */
export function countPrompt(isMeta: boolean | undefined): void {
  if (!isMeta) prompts++
}

/** orca automations の共有の作業場所で、最初のプロンプトだけで動いたメインのターンが終わったら、次のターンが始まらない限り30秒後に自分の Orca タブを閉じる。 */
export async function closeAfterTurn($: EngineInterface, e: TurnCompleteInput): Promise<void> {
  if (e.agentId !== undefined || e.isAborted || prompts > 1) return
  const [home, handle, root] = await Promise.all([$.env.get('HOME'), $.env.get('ORCA_TERMINAL_HANDLE'), $.session.root()])
  if (!handle || root !== `${home}/.claude/state/nt-setup/automations`) return
  pending?.cancel()
  pending = $.clock.after(CLOSE_DELAY_MS, () => {
    pending = undefined
    void run($, ['orca', 'terminal', 'close', '--terminal', handle, '--tab', '--json'])
  })
}

/** 閉じる予約を取り消す。 */
export function keepOpen(agentId: string | undefined): void {
  if (agentId !== undefined) return
  pending?.cancel()
  pending = undefined
}
