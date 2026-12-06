import { update } from 'claude-code'
import type { EngineInterface } from 'claude-code'
import type { TurnRecord } from '../../types'

const TURN = { plugin: 'nt-developer', key: 'turn' } as const
const FRESH: TurnRecord = { index: 0, prompt: '', webCalls: 0, researched: false, agentCalls: 0 }

/** メインのループで人が打った入力から数え直し、ターンの番号を1つ進める。 */
export async function startTurn($: EngineInterface, prompt: string): Promise<void> {
  await update($, TURN, (turn = FRESH) => ({ ...FRESH, index: turn.index + 1, prompt }))
}

export async function currentTurn($: EngineInterface): Promise<TurnRecord> {
  return (await $.state.get(TURN)).value ?? FRESH
}

export async function updateTurn($: EngineInterface, change: (turn: TurnRecord) => TurnRecord): Promise<void> {
  await update($, TURN, (turn = FRESH) => change(turn))
}
