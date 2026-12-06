import type { EngineInterface } from 'claude-code'
import type { PanelData } from './panel-data'
import { run } from './repo'

/** Orca のパネルが読む、セッションごとの中身。時刻は epoch ミリ秒。`workspaceId`・`terminalId` は Orca のワークスペースとターミナルの ID、`orcaSessionId` は Orca の Chat の ID、`title` は Chat のタブ名、`endedAt` は claude が終わった時刻、`limitsMeasuredAt` は `panel` の利用枠を Claude Code が受け取った時刻。 */
export type SessionFile = {
  sessionId: string
  cwd: string
  branch?: string
  workspaceId?: string
  terminalId?: string
  orcaSessionId?: string
  title?: string
  startedAt: number
  updatedAt: number
  endedAt?: number
  cacheExpiresAt?: number
  limitsMeasuredAt?: number
  panel: PanelData
}

/** プロンプトキャッシュが切れるまでの時間。Orca の既定（5分）ではなく、1時間キャッシュに合わせた設定値（`promptCacheTtlMs: 3600000`）と同じにする。 */
export const CACHE_TTL_MS = 3_600_000

const REWRITE_MS = 60_000

let written = ''
let writtenAt = Number.NEGATIVE_INFINITY
let last: SessionFile | undefined
const closed = new Set<string>()

/** セッションごとの中身を書き出すフォルダ。 */
export function sessionDir(home: string): string {
  return `${home}/.claude/nt-developer/statusline`
}

const pathOf = (home: string, sessionId: string) => `${sessionDir(home)}/${sessionId}.json`

/** 中身が変わったか、前に書いてから1分経ったときだけ書く。パネルは更新が古いセッションを停止中として出すため。 */
export async function writeSessionFile($: EngineInterface, home: string, file: SessionFile): Promise<void> {
  if (closed.has(file.sessionId)) return
  last = file
  const { updatedAt, ...content } = file
  const text = JSON.stringify(content)
  if (text === written && updatedAt - writtenAt < REWRITE_MS) return

  const dir = sessionDir(home)
  if (!(await $.fs.exists(dir))) await run($, ['mkdir', '-p', dir], home)
  if (closed.has(file.sessionId)) return

  await $.fs.write(pathOf(home, file.sessionId), JSON.stringify(file) + '\n')
  written = text
  writtenAt = updatedAt
}

/** 閉じる前に始まった集め直しが書き戻さないようにする。 */
function close(sessionId: string): void {
  closed.add(sessionId)
  written = ''
  writtenAt = Number.NEGATIVE_INFINITY
}

/** /clear したら、そのセッションの中身を消す。 */
export async function removeSessionFile($: EngineInterface, home: string, sessionId: string): Promise<void> {
  close(sessionId)
  await run($, ['rm', '-f', pathOf(home, sessionId)], home)
}

/** claude が終わったら、最後の中身に終わった時刻を付けて書き直す。パネルが再開前の Chat を停止中として出すため。 */
export async function markSessionEnded($: EngineInterface, home: string, sessionId: string, nowMs: number): Promise<void> {
  close(sessionId)
  if (last?.sessionId !== sessionId) return

  await $.fs.write(pathOf(home, sessionId), JSON.stringify({ ...last, updatedAt: nowMs, endedAt: nowMs }) + '\n')
}
