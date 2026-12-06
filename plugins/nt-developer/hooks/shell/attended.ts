import { update } from 'claude-code'
import type { EngineInterface } from 'claude-code'

const ATTENDED = { plugin: 'nt-developer', key: 'attended' } as const

/** session.start で、人が見ている起動かを残す。 */
export async function rememberAttended($: EngineInterface, attended: boolean): Promise<void> {
  await update($, ATTENDED, () => attended)
}

/** session.start で残した、人が見ている起動か。 */
export async function isAttendedSession($: EngineInterface): Promise<boolean> {
  return (await $.state.get(ATTENDED)).value === true
}
