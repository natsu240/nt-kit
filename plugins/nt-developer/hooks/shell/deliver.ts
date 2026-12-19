import type { EngineInterface, PromptOrigin } from 'claude-code'
import { toast } from './chat-ui'

/** 人が打った入力として扱う送り元。通知・予定・プラグイン・他のセッションからの入力には添えない。 */
const HUMAN_ORIGINS: ReadonlySet<PromptOrigin['kind']> = new Set(['composer', 'bridge', 'sdk', 'unclassified'])

/** 入力に入れられなかった知らせ。人の次の入力に添える。 */
let held: string[] = []

/**
 * 知らせを次の入力として送る。入ったかを返す。
 * 人が中断した後は、人が入力するまでプラグインの入力をホストが捨てるので、人の次の入力に添えるよう貯めて画面に出す。
 */
export async function submitOrHold($: EngineInterface, notice: string): Promise<boolean> {
  const { drop } = await $.prompt.submit({ text: notice })
  if (drop === undefined) return true

  held = [...held, notice]
  void toast($, `中断の後なので、次の入力に添える: ${notice.split('\n')[0] ?? notice}`)

  return false
}

/** 人が打った入力なら、貯めた知らせを取り出して消す。 */
export function takeHeld(origin: PromptOrigin | undefined): string[] {
  if (origin !== undefined && !HUMAN_ORIGINS.has(origin.kind)) return []
  const notices = held
  held = []

  return notices
}
