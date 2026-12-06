import type { PanelAnswer, PanelLimit, SessionFile, SessionView } from './protocol'

/** これより古い更新のセッションは、claude が止まったものとして扱う。 */
export const STALE_MS = 5 * 60_000

export type Workspace = { id: string; path: string; project?: string | null }

export type FocusedContext = { workspaceId?: string; terminals: { id: string; title?: string }[] }

export type Tone = 'success' | 'warning' | 'danger'

const WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土']

/** 読めた JSON のうち、セッションの中身の形をしたものだけを残す。 */
export function parseSessionFile(text: string): SessionFile | undefined {
  try {
    const value = JSON.parse(text) as Partial<SessionFile>
    if (typeof value.sessionId !== 'string' || typeof value.updatedAt !== 'number' || typeof value.startedAt !== 'number') return undefined
    if (typeof value.panel !== 'object' || value.panel === null || !Array.isArray(value.panel.links)) return undefined

    return value as SessionFile
  } catch {
    return undefined
  }
}

type AgentList = { result?: { agents?: { kind?: unknown; orcaSessionId?: unknown }[]; hostScope?: { omittedHostIds?: unknown } } }

/** 対象外のホストの ID の接頭辞。後ろは `agent list --environment` に渡す ID を URL エンコードしたもの。 */
const RUNTIME_HOST = 'runtime:'

/** `orca agent list --json` の出力から、一覧の対象外になったホストの `--environment` に渡す ID を取る。読めなければ空にする。 */
export function parseOmittedHosts(stdout: string): string[] {
  try {
    const omitted = (JSON.parse(stdout) as AgentList).result?.hostScope?.omittedHostIds
    if (!Array.isArray(omitted)) return []

    return omitted.filter((id): id is string => typeof id === 'string' && id.startsWith(RUNTIME_HOST)).map(id => decodeURIComponent(id.slice(RUNTIME_HOST.length)))
  } catch {
    return []
  }
}

/** `orca agent list --json` の出力から、開いている Chat の ID を取る。読めなければ空にする。 */
export function parseOpenChats(stdout: string): Set<string> {
  try {
    const agents = (JSON.parse(stdout) as AgentList).result?.agents ?? []

    return new Set(agents.filter(a => a.kind === 'chat' && typeof a.orcaSessionId === 'string').map(a => a.orcaSessionId as string))
  } catch {
    return new Set()
  }
}

const isInside = (path: string, dir: string) => path === dir || path.startsWith(dir.endsWith('/') ? dir : `${dir}/`)

/** cwd を含むワークスペースのうち、一番内側のもの。 */
function innermostWorkspace(cwd: string, workspaces: readonly Workspace[]): Workspace | undefined {
  return workspaces.filter(w => isInside(cwd, w.path)).sort((a, b) => b.path.length - a.path.length)[0]
}

/** セッションが属するワークスペースの ID。Orca が渡した ID がワークスペースの一覧にあればそれを、無ければ cwd を含む一番内側のワークスペースを使う。 */
function ownerOf(file: SessionFile, focusedId: string, workspaces: readonly Workspace[]): string | undefined {
  if (file.workspaceId && (file.workspaceId === focusedId || workspaces.some(w => w.id === file.workspaceId))) return file.workspaceId

  return innermostWorkspace(file.cwd, workspaces)?.id
}

/** `HH:MM` にする。 */
export function clockTime(ms: number): string {
  const date = new Date(ms)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

/** `11/07(土) 15:00` にする。 */
export function dateTime(ms: number): string {
  const date = new Date(ms)
  return `${date.getMonth() + 1}/${String(date.getDate()).padStart(2, '0')}(${WEEKDAYS[date.getDay()]}) ${clockTime(ms)}`
}

/** パスの最後の `/` より後ろ。 */
export const basename = (path: string) => path.slice(path.lastIndexOf('/') + 1)

/** カードの見出し。Orca のターミナル名、mod が書いた Chat のタブ名、「リポジトリ / ブランチ」の順に、取れたものを使う。 */
function titleOf(file: SessionFile, context: FocusedContext, workspace: Workspace | undefined): string {
  const terminal = context.terminals.find(t => t.id === file.terminalId)
  if (terminal?.title) return terminal.title
  if (file.title) return file.title

  const repo = workspace?.project || basename(file.cwd)
  return `${repo} / ${file.branch ?? '(ブランチ無し)'}`
}

type Shown = { file: SessionFile; stopped: boolean }

/** 動いているセッションと、Chat が開いたまま claude が終わったか更新が止まったセッション。同じ Chat の中身は更新が新しい1つに絞る。 */
function shownSessions(files: readonly SessionFile[], openChats: ReadonlySet<string>, nowMs: number): Shown[] {
  const shown = files
    .map(file => ({ file, stopped: file.endedAt !== undefined || nowMs - file.updatedAt > STALE_MS }))
    .filter(s => !s.stopped || (s.file.orcaSessionId !== undefined && openChats.has(s.file.orcaSessionId)))
  const newest = new Map<string, SessionFile>()
  for (const { file } of shown) {
    if (file.orcaSessionId === undefined) continue

    const current = newest.get(file.orcaSessionId)
    if (!current || current.updatedAt < file.updatedAt) newest.set(file.orcaSessionId, file)
  }

  return shown.filter(s => s.file.orcaSessionId === undefined || newest.get(s.file.orcaSessionId) === s.file)
}

type Candidate = { limit: PanelLimit; measuredAt: number; updatedAt: number }

/** a が b より新しい値か。利用枠を受け取った時刻が後のものを新しいとし、受け取った時刻の無いものは後回しにする。並べば後に更新したものを新しいとする。 */
function isNewer(a: Candidate, b: Candidate): boolean {
  if (a.measuredAt !== b.measuredAt) return a.measuredAt > b.measuredAt

  return a.updatedAt > b.updatedAt
}

/** 窓ごとに、利用枠を受け取った時刻が一番新しいセッションの値を選ぶ。 */
function newestLimit(files: readonly SessionFile[], pick: (file: SessionFile) => PanelLimit | undefined): PanelLimit | undefined {
  let best: Candidate | undefined
  for (const file of files) {
    const limit = pick(file)
    if (!limit) continue

    const candidate = { limit, measuredAt: file.limitsMeasuredAt ?? Number.NEGATIVE_INFINITY, updatedAt: file.updatedAt }
    if (!best || isNewer(candidate, best)) best = candidate
  }

  return best?.limit
}

/** フォーカス中のワークスペースのセッションを始めた順に並べ、利用枠は5時間・7日ごとに一番新しい値を使う。`openChats` は Orca で開いている Chat の ID。 */
export function buildAnswer(
  files: readonly SessionFile[],
  context: FocusedContext | null,
  workspaces: readonly Workspace[],
  openChats: ReadonlySet<string>,
  nowMs: number,
): PanelAnswer {
  const fresh = files.filter(f => nowMs - f.updatedAt <= STALE_MS)
  const fiveHour = newestLimit(fresh, f => f.panel.fiveHour)
  const sevenDay = newestLimit(fresh, f => f.panel.sevenDay)
  const limits = fiveHour || sevenDay ? { ...(fiveHour ? { fiveHour } : {}), ...(sevenDay ? { sevenDay } : {}) } : undefined
  const focusedId = context?.workspaceId
  const base = limits ? { limits } : {}
  if (!context || !focusedId) return { ...base, sessions: [] }

  const workspace = workspaces.find(w => w.id === focusedId)
  const sessions: SessionView[] = shownSessions(files, openChats, nowMs)
    .filter(s => ownerOf(s.file, focusedId, workspaces) === focusedId)
    .sort((a, b) => a.file.startedAt - b.file.startedAt || a.file.sessionId.localeCompare(b.file.sessionId))
    .map(({ file, stopped }) => ({ ...file, title: titleOf(file, context, workspace), ...(stopped ? { stopped } : {}) }))

  return { ...base, sessions }
}

/** 使用率の色。70% で黄、90% で赤。 */
export function usageTone(percent: number): Tone {
  if (Math.floor(percent) >= 90) return 'danger'
  if (Math.floor(percent) >= 70) return 'warning'

  return 'success'
}

/** 見込みの色。90% 以上で黄、100% 超で赤、それ未満は色を付けない。 */
export function projectedTone(percent: number): Tone | undefined {
  if (percent > 100) return 'danger'
  if (percent >= 90) return 'warning'

  return undefined
}

/** キャッシュのヒット率の色。低いほど赤に近づく。 */
export function hitTone(percent: number): Tone {
  if (Math.floor(percent) >= 80) return 'success'
  if (Math.floor(percent) >= 40) return 'warning'

  return 'danger'
}

/** 小数点以下を指定の桁で丸めた数を、末尾の0を付けずに文字にする。 */
export function roundTo(value: number, digits: number): string {
  const scale = 10 ** digits
  return String(Math.round(value * scale) / scale)
}

/** 3桁ごとにカンマを入れる。 */
export function groupDigits(value: number): string {
  return String(Math.trunc(value)).replace(/\B(?=(\d{3})+$)/g, ',')
}

/** コンテキストの上限を、1万で割り切れるときは `100万` の形にする。 */
export function windowLabel(size: number): string {
  return size % 10000 === 0 ? `${size / 10000}万` : String(size)
}

/** 残り時間を分単位で `1時間23分`・`2日22時間` の形にする。1日以上なら分を落とす。 */
export function remaining(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000))
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  if (days > 0) return `${days}日${hours}時間`
  if (hours > 0) return `${hours}時間${minutes % 60}分`

  return `${minutes}分`
}

/** パネルからブラウザで開ける URL か。 */
export function isWebUrl(target: string | undefined): target is string {
  return target !== undefined && /^https?:\/\//.test(target)
}
