import type { AgyLimit, ChildState, ChildView, PanelAnswer, PanelLimit, PanelLink, SessionFile, SessionView } from './protocol'

/** これより古い更新のセッションは、claude が止まったものとして扱う。 */
export const STALE_MS = 5 * 60_000

export type Workspace = { id: string; path: string; name?: string; project?: string | null; status?: { state: string } }

/** `orca worktree list --json` の1行のうち、親子関係・名前・ブランチ・紐づく PR。`id`・`parentId` は `<repoId>::<path>` の形で、プラグイン API のワークスペースの ID（`identity:<identity.key>`）とは違う。`workspaceId` は後者の形に直したもの。 */
export type Worktree = { id: string; workspaceId?: string; path?: string; parentId?: string; displayName?: string; branch?: string; githubRepo?: string; pr?: PanelLink }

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

type WorktreeLinkedItem = { type?: unknown; number?: unknown; url?: unknown; title?: unknown }

type WorktreeRow = {
  id?: unknown
  identity?: { key?: unknown } | null
  path?: unknown
  parentWorktreeId?: unknown
  displayName?: unknown
  branch?: unknown
  projectId?: unknown
  linkedPR?: unknown
  linkedItems?: WorktreeLinkedItem[]
}

type WorktreeList = {
  result?: { worktrees?: WorktreeRow[] }
}

const isPrNumber = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value > 0

function githubRepoOf(projectId: unknown): string | undefined {
  if (typeof projectId !== 'string' || !projectId.startsWith('github:')) return undefined
  const repo = projectId.slice('github:'.length)

  return repo || undefined
}

function githubPrUrl(projectId: unknown, number: number): string | undefined {
  const repo = githubRepoOf(projectId)

  return repo ? `https://github.com/${repo}/pull/${number}` : undefined
}

/** `orca worktree list --json` の1行から、ワークツリーに紐づく PR のリンクを取る。`linkedItems` の `type: 'pr'` を優先し、URL が無ければ GitHub の `projectId` と番号から組み立てる。 */
function worktreePr(row: WorktreeRow): PanelLink | undefined {
  const linkedPr = isPrNumber(row.linkedPR) ? row.linkedPR : undefined
  const items = Array.isArray(row.linkedItems) ? row.linkedItems.filter(i => i?.type === 'pr') : []
  const item = (linkedPr !== undefined ? items.find(i => i.number === linkedPr) : undefined) ?? items[0]
  if (item) {
    const number = isPrNumber(item.number) ? item.number : linkedPr
    const url = typeof item.url === 'string' && isWebUrl(item.url) ? item.url : number !== undefined ? githubPrUrl(row.projectId, number) : undefined
    if (url) {
      return {
        kind: 'pr',
        ...(number !== undefined ? { label: `#${number}` } : {}),
        ...(typeof item.title === 'string' && item.title ? { title: item.title } : {}),
        target: url,
      }
    }
  }
  if (linkedPr === undefined) return undefined

  const url = githubPrUrl(row.projectId, linkedPr)
  return url ? { kind: 'pr', label: `#${linkedPr}`, target: url } : undefined
}

/** `orca worktree list --json` の出力から、ワークツリーの ID・親の ID・表示名・紐づく PR を取る。読めなければ空にする。 */
export function parseWorktrees(stdout: string): Worktree[] {
  try {
    const rows = (JSON.parse(stdout) as WorktreeList).result?.worktrees ?? []

    return rows
      .filter(r => typeof r.id === 'string')
      .map(r => {
        const pr = worktreePr(r)
        const branch = typeof r.branch === 'string' && r.branch ? r.branch.replace(/^refs\/heads\//, '') : undefined
        const githubRepo = githubRepoOf(r.projectId)

        return {
          id: r.id as string,
          ...(typeof r.identity?.key === 'string' ? { workspaceId: `identity:${r.identity.key}` } : {}),
          ...(typeof r.path === 'string' ? { path: r.path } : {}),
          ...(typeof r.parentWorktreeId === 'string' ? { parentId: r.parentWorktreeId } : {}),
          ...(typeof r.displayName === 'string' && r.displayName ? { displayName: r.displayName } : {}),
          ...(branch ? { branch } : {}),
          ...(githubRepo ? { githubRepo } : {}),
          ...(pr ? { pr } : {}),
        }
      })
  } catch {
    return []
  }
}

type GhPr = { number?: unknown; headRefName?: unknown; url?: unknown; title?: unknown }

/** `gh pr list --json number,headRefName,url,title` の出力から、ブランチ名と PR リンクの対応を取る。読めなければ undefined。 */
export function parseOpenPrs(stdout: string): Map<string, PanelLink> | undefined {
  let list: unknown
  try {
    list = JSON.parse(stdout)
  } catch {
    return undefined
  }
  if (!Array.isArray(list)) return undefined

  const result = new Map<string, PanelLink>()
  for (const item of list as GhPr[]) {
    const branch = typeof item?.headRefName === 'string' ? item.headRefName : undefined
    const number = isPrNumber(item?.number) ? item.number : undefined
    const url = typeof item?.url === 'string' && isWebUrl(item.url) ? item.url : undefined
    if (!branch || !url || result.has(branch)) continue

    result.set(branch, {
      kind: 'pr',
      ...(number !== undefined ? { label: `#${number}` } : {}),
      ...(typeof item.title === 'string' && item.title ? { title: item.title } : {}),
      target: url,
    })
  }

  return result
}

/** フォーカス中のワークスペースの子ワークツリーが属する GitHub リポジトリ一覧（重複なし）。 */
export function childGithubRepos(context: FocusedContext | null, worktrees: readonly Worktree[], workspaces: readonly Workspace[]): string[] {
  const focusedId = context?.workspaceId
  if (!focusedId) return []
  const focused = focusedWorktree(focusedId, worktrees, workspaces)
  if (!focused) return []

  return [...new Set(worktrees.filter(w => w.parentId === focused.id && w.branch && w.githubRepo).map(w => w.githubRepo as string))]
}

/** セッションが属するワークスペースの ID。Orca が渡した ID がワークスペースの一覧にあればそれを使う。CLI の `<repoId>::<path>` の形なら、そのパスのワークスペースを、無ければその ID のまま使う。cwd はセッションが cd するたびに変わるので使わない。 */
function ownerOf(file: SessionFile, focusedId: string, workspaces: readonly Workspace[]): string | undefined {
  const id = file.workspaceId
  if (!id) return undefined
  if (id === focusedId || workspaces.some(w => w.id === id)) return id

  const separator = id.indexOf('::')
  const path = separator === -1 ? undefined : id.slice(separator + 2)
  return workspaces.find(w => path !== undefined && w.path === path)?.id ?? id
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

/** 動いているセッションと、Chat が開いたまま claude が終わったか更新が止まったセッション。同じ Chat の中身は、動いているものを優先して更新が新しい1つに絞る。 */
function shownSessions(files: readonly SessionFile[], openChats: ReadonlySet<string>, nowMs: number): Shown[] {
  const shown = files
    .map(file => ({ file, stopped: file.endedAt !== undefined || nowMs - file.updatedAt > STALE_MS }))
    .filter(s => !s.stopped || (s.file.orcaSessionId !== undefined && openChats.has(s.file.orcaSessionId)))
  const best = new Map<string, Shown>()
  for (const s of shown) {
    const chat = s.file.orcaSessionId
    if (chat === undefined) continue

    const current = best.get(chat)
    if (!current || (current.stopped && !s.stopped) || (current.stopped === s.stopped && current.file.updatedAt < s.file.updatedAt)) best.set(chat, s)
  }

  return shown.filter(s => s.file.orcaSessionId === undefined || best.get(s.file.orcaSessionId) === s)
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

/** ワークスペースのセッションを始めた順に並べ、見出しを付ける。`ids` はそのワークスペースを指す ID で、Orca の CLI とプラグイン API で違っても拾えるよう両方を渡す。 */
function sessionsOf(
  shown: readonly Shown[],
  ids: readonly string[],
  context: FocusedContext,
  workspaces: readonly Workspace[],
): SessionView[] {
  const workspace = workspaces.find(w => ids.includes(w.id))

  return shown
    .filter(s => ids.some(id => ownerOf(s.file, id, workspaces) === id))
    .sort((a, b) => a.file.startedAt - b.file.startedAt || a.file.sessionId.localeCompare(b.file.sessionId))
    .map(({ file, stopped }) => ({ ...file, title: titleOf(file, context, workspace), ...(stopped ? { stopped } : {}) }))
}

/** ワークツリーを指す ID。CLI の ID とプラグイン API の ID の両方を、重ねずに並べる。 */
const idsOf = (worktree: Worktree, workspaceId: string | undefined) => [...new Set([worktree.id, worktree.workspaceId, workspaceId].filter(id => id !== undefined))]

/** フォーカス中のワークスペースに当たる CLI のワークツリーの行。ID が一致するものを、無ければパスが一致するものを使う。 */
function focusedWorktree(focusedId: string, worktrees: readonly Worktree[], workspaces: readonly Workspace[]): Worktree | undefined {
  const path = workspaces.find(w => w.id === focusedId)?.path

  return worktrees.find(w => w.workspaceId === focusedId || w.id === focusedId) ?? worktrees.find(w => path !== undefined && w.path === path)
}

const CHILD_STATES: readonly string[] = ['working', 'permission', 'done'] satisfies ChildState[]

/** 子ワークツリーの進捗。ワークスペースは ID かパスで突き合わせる。PR とコンテキストは、動いているセッション、Claude Code のセッションの順に優先して更新が一番新しいものから取る。セッションに PR が無ければ `gh pr list` の結果、さらに無ければ `orca worktree list` の紐づけ PR を使う。 */
function childOf(worktree: Worktree, shown: readonly Shown[], workspaces: readonly Workspace[], openPrs?: ReadonlyMap<string, PanelLink>): ChildView {
  const workspace =
    workspaces.find(w => w.id === worktree.workspaceId || w.id === worktree.id) ?? workspaces.find(w => worktree.path !== undefined && w.path === worktree.path)
  const ids = idsOf(worktree, workspace?.id)
  const sessions = sessionsOf(shown, ids, { terminals: [] }, workspaces)
  const newest = [...sessions].sort(
    (a, b) => Number(a.stopped ?? false) - Number(b.stopped ?? false) || Number(a.agent !== undefined) - Number(b.agent !== undefined) || b.updatedAt - a.updatedAt,
  )
  const sessionPr = newest.map(s => s.panel.links.find(l => l.kind === 'pr')).find(l => l !== undefined)
  const ghPr = worktree.githubRepo && worktree.branch ? openPrs?.get(`${worktree.githubRepo}\n${worktree.branch}`) : undefined
  const pr = sessionPr ?? ghPr ?? worktree.pr
  const state = workspace?.status?.state
  const name = worktree.displayName ?? workspace?.name ?? basename(workspace?.path ?? worktree.id)

  return {
    workspaceId: workspace?.id ?? worktree.id,
    name,
    ...(state && CHILD_STATES.includes(state) ? { state: state as ChildState } : {}),
    ...(pr ? { pr } : {}),
    ...(newest[0] ? { contextPercent: newest[0].panel.context.percent } : {}),
    sessions,
  }
}

/** フォーカス中のワークスペースのセッションを始めた順に並べ、利用枠は5時間・7日ごとに一番新しい値を使う。`openChats` は Orca で開いている Chat の ID、`worktrees` は親子関係の分かるワークツリーの一覧、`agy` は Antigravity CLI の利用枠、`openPrs` は `gh pr list` で取った `<repo>\n<branch>` ごとの PR リンク。 */
export function buildAnswer(
  files: readonly SessionFile[],
  context: FocusedContext | null,
  workspaces: readonly Workspace[],
  openChats: ReadonlySet<string>,
  nowMs: number,
  worktrees: readonly Worktree[] = [],
  agy?: readonly AgyLimit[],
  openPrs?: ReadonlyMap<string, PanelLink>,
): PanelAnswer {
  const fresh = files.filter(f => nowMs - f.updatedAt <= STALE_MS)
  const fiveHour = newestLimit(fresh, f => f.panel.fiveHour)
  const sevenDay = newestLimit(fresh, f => f.panel.sevenDay)
  const limits = fiveHour || sevenDay ? { ...(fiveHour ? { fiveHour } : {}), ...(sevenDay ? { sevenDay } : {}) } : undefined
  const focusedId = context?.workspaceId
  const base = { ...(limits ? { limits } : {}), ...(agy && agy.length > 0 ? { agy: [...agy] } : {}) }
  if (!context || !focusedId) return { ...base, sessions: [] }

  const shown = shownSessions(files, openChats, nowMs)
  const focused = focusedWorktree(focusedId, worktrees, workspaces)
  const sessions = sessionsOf(shown, focused ? idsOf(focused, focusedId) : [focusedId], context, workspaces)
  const children = focused ? worktrees.filter(w => w.parentId === focused.id).map(w => childOf(w, shown, workspaces, openPrs)) : []

  return { ...base, sessions, ...(children.length > 0 ? { children } : {}) }
}

type AgyBucket = { id?: unknown; name?: unknown; window?: unknown; remaining_fraction?: unknown; reset_time?: unknown }
type AgyGroup = { name?: unknown; buckets?: AgyBucket[] }
type AgyUsage = { command?: { data?: { groups?: AgyGroup[] } } }

/** 窓のラベル。上の Claude Code の利用枠（5時間・7日）と書き方を揃える。 */
const AGY_WINDOWS: Record<string, string> = { '5h': '5時間', weekly: '7日', daily: '1日' }

/** 窓を並べる順。上の Claude Code の利用枠と同じく短い窓から出す。知らない窓は後ろに回す。 */
const AGY_WINDOW_ORDER = ['5h', 'daily', 'weekly']
const windowRank = (bucket: AgyBucket) => {
  const rank = AGY_WINDOW_ORDER.indexOf(String(bucket.window))
  return rank === -1 ? AGY_WINDOW_ORDER.length : rank
}

/** Gemini のグループか。agy は Gemini のほかに Claude・GPT のグループも返すが、Antigravity では Gemini しか使わない。 */
const isGeminiGroup = (group: AgyGroup) =>
  (typeof group.name === 'string' && group.name.startsWith('Gemini')) ||
  (group.buckets ?? []).some(b => typeof b.id === 'string' && b.id.startsWith('gemini-'))

/** `agy usage --json` の出力から、Gemini のグループの窓ごとの使用率とリセット時刻を取る。窓は短い順に並べ、分からなければ agy の付けた名前で後ろに出す。読めなければ undefined。 */
export function parseAgyUsage(stdout: string): AgyLimit[] | undefined {
  let groups
  try {
    groups = (JSON.parse(stdout) as AgyUsage).command?.data?.groups
  } catch {
    return undefined
  }
  if (!Array.isArray(groups)) return undefined

  return groups.filter(isGeminiGroup).flatMap(group =>
    (group.buckets ?? [])
      .filter(b => typeof b.remaining_fraction === 'number')
      .sort((a, b) => windowRank(a) - windowRank(b))
      .map(b => {
        const window = typeof b.window === 'string' ? AGY_WINDOWS[b.window] : undefined
        const label = window ?? (typeof b.name === 'string' && b.name ? b.name : String(b.window ?? ''))
        const resetsAt = typeof b.reset_time === 'string' ? Date.parse(b.reset_time) : Number.NaN
        const percent = Math.min(100, Math.max(0, (1 - (b.remaining_fraction as number)) * 100))

        return { label, limit: { percent, ...(Number.isFinite(resetsAt) ? { resetsAt } : {}) } }
      }),
  )
}

/** 切り替えてよいワークスペースか。今出している子ワークツリーだけを開く。 */
export function isListedChild(answer: PanelAnswer, workspaceId: string): boolean {
  return (answer.children ?? []).some(c => c.workspaceId === workspaceId)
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
