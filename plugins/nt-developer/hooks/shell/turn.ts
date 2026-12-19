import { update } from 'claude-code'
import type { EngineInterface, PromptOrigin } from 'claude-code'
import type { TurnRecord } from '../../types'

const TURN = { plugin: 'nt-developer', key: 'turn' } as const
const TURN_COUNT = { plugin: 'nt-developer', key: 'turnCount' } as const
const FRESH: TurnRecord = { index: 0, prompt: '', byPerson: false }
/** 人が打った入力として扱う送り元。通知・予定・プラグイン・他のセッションからの入力は含めない。 */
const PERSON_ORIGINS: ReadonlySet<PromptOrigin['kind']> = new Set(['composer', 'bridge', 'sdk', 'unclassified'])

/**
 * メインのループで人が打った入力から数え直し、ターンの番号を1つ進める。origin が無ければ人の入力とみなさない。
 * 番号は会話と一緒に残し、`turnCount` が無いか `turn` の番号より小さいときは `turn` の番号から続ける。
 */
export async function startTurn($: EngineInterface, prompt: string, origin?: PromptOrigin): Promise<void> {
  const byPerson = origin !== undefined && PERSON_ORIGINS.has(origin.kind)
  const { index } = await currentTurn($)
  const next = await update($, TURN_COUNT, (count = 0) => Math.max(count, index) + 1, { lasts: 'transcript' })
  await update($, TURN, () => ({ ...FRESH, index: next, prompt, byPerson }))
}

/** 人が打ったスラッシュコマンドを今のターンに足す。スラッシュコマンドはターンを進めないので、次に人が入力するまで残る。 */
export async function noteCommand($: EngineInterface, text: string, origin?: PromptOrigin): Promise<void> {
  if (origin === undefined || !PERSON_ORIGINS.has(origin.kind)) return
  await update($, TURN, (turn = FRESH) => ({ ...turn, commands: [...(turn.commands ?? []), text] }))
}

export async function currentTurn($: EngineInterface): Promise<TurnRecord> {
  return (await $.state.get(TURN)).value ?? FRESH
}
