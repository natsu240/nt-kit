import { update } from 'claude-code'
import type { EngineInterface } from 'claude-code'
import type { BrowserRecording, RecordedStep, RecordingState } from '../../types'

const RECORDINGS = { plugin: 'nt-developer', key: 'browserRecordings' } as const

/**
 * タブか Chrome（owner は page かフォルダ）の記録を始める。
 */
export async function startRecording($: EngineInterface, agentId: string | undefined, owner: string, start: BrowserRecording['start']): Promise<void> {
  const state: RecordingState = { ...(agentId === undefined ? {} : { agentId }), owner, recording: { start, steps: [] } }
  await update($, RECORDINGS, (recordings = []) => [...recordings.filter(r => r.owner !== owner), state])
}

async function change($: EngineInterface, owner: string, apply: (r: RecordingState) => RecordingState): Promise<void> {
  await update($, RECORDINGS, (recordings = []) => recordings.map(r => (r.owner === owner ? apply(r) : r)))
}

export async function addStep($: EngineInterface, owner: string, step: RecordedStep): Promise<void> {
  await change($, owner, r => ({ ...r, recording: { ...r.recording, steps: [...r.recording.steps, step] } }))
}

/**
 * 直前の snapshot の要素を覚える。次に要素を指す操作を記録するときに role と name へ置き換える。
 */
export async function rememberRefs($: EngineInterface, owner: string, refs: Record<string, { role: string; name: string }>): Promise<void> {
  await change($, owner, r => ({ ...r, refs }))
}

/**
 * 再生できない記録にする。最初の理由だけを残す。
 */
export async function markBroken($: EngineInterface, owner: string, reason: string): Promise<void> {
  await change($, owner, r => ({ ...r, broken: r.broken ?? reason }))
}

export async function recordingOf($: EngineInterface, owner: string): Promise<RecordingState | undefined> {
  return ((await $.state.get(RECORDINGS)).value ?? []).find(r => r.owner === owner)
}

export async function dropRecording($: EngineInterface, owner: string): Promise<void> {
  await update($, RECORDINGS, (recordings = []) => recordings.filter(r => r.owner !== owner))
}

/**
 * そのループ（メインは undefined）の記録を全部捨てる。
 */
export async function dropRecordingsOf($: EngineInterface, agentId: string | undefined): Promise<void> {
  await update($, RECORDINGS, (recordings = []) => recordings.filter(r => r.agentId !== agentId))
}

/**
 * 記録を JSON で書き出す。記録できなかった操作があれば書かずに理由を返す。
 */
export async function writeRecording($: EngineInterface, owner: string, path: string): Promise<string> {
  const state = await recordingOf($, owner)
  if (state === undefined) return `記録が無い: ${owner}`
  if (state.broken !== undefined) return `記録できなかった操作があるので書き出さなかった: ${state.broken}`
  await $.fs.write(path, `${JSON.stringify(state.recording, undefined, 2)}\n`)
  return `記録を書き出した: ${path}（${state.recording.steps.length} 操作）`
}
