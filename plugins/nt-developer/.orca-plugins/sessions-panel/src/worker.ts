import { type FSWatcher, watch } from 'node:fs'
import { mkdir, readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { OrcaWorkerApi } from 'orca/worker'
import { antigravityNativeIds, antigravitySessions, parseTranscriptCacheHit, type RecordRow, type UsageRow } from './antigravity'
import { buildAnswer, childGithubRepos, isListedChild, parseAgyUsage, parseOmittedHosts, parseOpenChats, parseOpenPrs, parseSessionFile, parseWorktrees, type FocusedContext, type Workspace, type Worktree } from './band'
import type { AgyLimit, PanelAnswer, PanelLink, SessionFile } from './protocol'
import { runTool } from './run'
import { stopSetupWatch, watchSetup } from './setup'
import { trustWorkspaces } from './trust'
import { forgetWslHomes, runInRunningWsl, runningWsl } from './wsl'

/** nt-developer の mod がセッションごとの中身を書く、ホームの下のフォルダ。 */
const statuslineDir = (home: string) => join(home, '.claude', 'nt-developer', 'statusline')

/** Orca と同じマシンのセッションのフォルダ。テストは `NT_STATUSLINE_SESSION_DIR` で差し替える。 */
const localSessionDir = () => process.env.NT_STATUSLINE_SESSION_DIR ?? statuslineDir(homedir())

/** 1回の書き込みで監視が何度も鳴るので、まとめてから送る。 */
const DEBOUNCE_MS = 200

/** 書き込みが止まったセッション（落ちた・閉じた）を、出したままにしないよう選び直す間隔。 */
const REPICK_MS = 60_000

/** ワークスペースの一覧を取り直す間隔。mod の書き込みのたびに全ホストへ問い合わせないため。 */
const WORKSPACES_TTL_MS = 30_000

/** 開いている Chat の一覧を取り直す間隔。 */
const CHATS_TTL_MS = 30_000

/** ワークツリーの親子関係を取り直す間隔。 */
const WORKTREES_TTL_MS = 30_000

/** 別ホストのワークスペースにフォーカスしている間に、WSL のセッションを読み直す間隔。WSL のフォルダは監視せず、読み直して変わったときだけ送る。 */
const WSL_POLL_MS = 3_000

/** Orca の CLI。worker の PATH に無いときは Orca.app・Windows の Orca に同梱のものを使う。テストは `NT_SESSIONS_ORCA` で差し替える。 */
function orcaBins(): string[] {
  const override = process.env.NT_SESSIONS_ORCA
  if (override) return [override]

  const bins = ['orca', '/Applications/Orca.app/Contents/Resources/bin/orca']
  const localAppData = process.env.LOCALAPPDATA
  if (localAppData) bins.push(join(localAppData, 'Programs', 'orca', 'resources', 'bin', 'orca.exe'))

  return bins
}

/** Antigravity CLI（agy）の利用枠を取り直す間隔。1回に数秒かかるので、パネルの答えを待たせず裏で取る。 */
const AGY_TTL_MS = 5 * 60_000

/** 子ワークツリーの開いている PR を `gh pr list` で取り直す間隔。パネルの答えを待たせず裏で取る。 */
const OPEN_PRS_TTL_MS = 60_000

/** GitHub CLI（gh）の実行ファイル。worker の PATH に Homebrew が無いときは絶対パスを使う。テストは `NT_SESSIONS_GH` で差し替える。 */
const ghBins = () => (process.env.NT_SESSIONS_GH ? [process.env.NT_SESSIONS_GH] : ['gh', '/opt/homebrew/bin/gh', '/usr/local/bin/gh'])

/** agy の実行ファイル。nt-setup の起動スクリプトは起動のたびに agy update を走らせるので、本物を先に試す。worker の PATH に ~/.local/bin が無いときは絶対パスを使う。テストは `NT_SESSIONS_AGY` で差し替える。 */
const agyBins = () =>
  process.env.NT_SESSIONS_AGY
    ? [process.env.NT_SESSIONS_AGY]
    : [join(homedir(), '.local', 'share', 'agy', 'agy'), 'agy', join(homedir(), '.local', 'bin', 'agy')]

/** Windows の Orca から、WSL に入れた agy の利用枠を取る sh。Windows には agy が無く、worker は WSL の実行ファイルを直に起動できない。起動スクリプトより本物を先に試す。 */
const WSL_AGY_USAGE = 'for b in "$HOME/.local/share/agy/agy" "$HOME/.local/bin/agy"; do [ -x "$b" ] && exec "$b" usage --json; done; exit 1'

/** Orca がエージェントのセッションを記録している DB。Orca の内部の形式なので、読めなければ Antigravity チャットのカードを出さないだけにする。テストは `NT_SESSIONS_ORCA_DB` で差し替える。 */
const orcaDb = () => process.env.NT_SESSIONS_ORCA_DB ?? join(homedir(), 'Library', 'Application Support', 'orca', 'agent-session-domain.db')

/** Orca の Antigravity チャットが `transcript.jsonl` を置くフォルダ。キャッシュヒット率の補完に使う。テストは `NT_SESSIONS_AGY_SESSIONS_DIR` で差し替える。 */
const agySessionsDir = () => process.env.NT_SESSIONS_AGY_SESSIONS_DIR ?? join(homedir(), 'Library', 'Application Support', 'orca', 'agy-sessions')

/** Orca の DB が書き込み中のとき待つ時間。worker を止めて待つので短くする。 */
const ORCA_DB_BUSY_MS = 200

let watcher: FSWatcher | undefined
let pending: ReturnType<typeof setTimeout> | undefined
let repick: ReturnType<typeof setInterval> | undefined
let wslPoll: ReturnType<typeof setInterval> | undefined

/** フォーカス中のワークスペースが、Orca の手元のワークスペースの一覧に無い（WSL などの別ホストにある）か。 */
let focusedOnOtherHost = false

/** 最後にパネルへ送った答え。WSL の読み直しでは、同じ中身を送り直さない。 */
let lastPosted: string | undefined

async function readSessions(dir: string): Promise<SessionFile[]> {
  const names = await readdir(dir).catch(() => [])
  const texts = await Promise.all(names.filter(n => n.endsWith('.json')).map(n => readFile(join(dir, n), 'utf8').catch(() => '')))

  return texts.map(parseSessionFile).filter((f): f is SessionFile => f !== undefined)
}

let workspaces: { list: Workspace[]; at: number } | undefined

async function listWorkspaces(orca: OrcaWorkerApi): Promise<Workspace[]> {
  if (workspaces && Date.now() - workspaces.at < WORKSPACES_TTL_MS) return workspaces.list

  const list = await orca.host.call('workspace.list', { includeStatus: true }).then(
    r => r.workspaces,
    () => undefined,
  )
  if (list) workspaces = { list, at: Date.now() }

  return list ?? workspaces?.list ?? []
}

let chats: { ids: Set<string>; distros: string; at: number } | undefined

/** deactivate のたびに進める。止める前に走り出した取得の結果を、次に動かしたときのキャッシュに残さないため。 */
let generation = 0

async function runBin(bin: string, args: readonly string[], timeout: number): Promise<string | undefined> {
  return (await runTool(bin, args, timeout))?.toString('utf8')
}

/** 実行ファイルの候補を順に試し、動いた最初の出力を返す。どれも失敗すれば undefined。 */
async function runFirst(bins: readonly string[], args: readonly string[], timeout: number): Promise<string | undefined> {
  for (const bin of bins) {
    const stdout = await runBin(bin, args, timeout)
    if (stdout !== undefined) return stdout
  }

  return undefined
}

/** Orca の CLI を叩く。 */
const runOrca = (args: readonly string[]) => runFirst(orcaBins(), args, 10_000)

/** CLI が対象外と返したホストのうち、動いている WSL のものを1つずつ指定して取り直した、開いている Chat の ID。止まっている distro と WSL 以外のホストには問い合わせない。 */
async function runningWslChats(omittedHosts: readonly string[], distros: readonly string[]): Promise<string[]> {
  const running = new Set(distros.map(distro => `wsl:${distro}`))
  const hosts = omittedHosts.filter(host => running.has(host.toLowerCase()))
  const outputs = await Promise.all(hosts.map(host => runOrca(['agent', 'list', '--json', '--environment', host])))

  return outputs.flatMap(stdout => (stdout ? [...parseOpenChats(stdout)] : []))
}

/** Orca で開いている Chat の ID。`distros` の WSL が CLI の対象外なら、その Chat も足す。取れなければ前に取れた一覧を使う。パネルに出すセッションを入れ替えないため。 */
async function listOpenChats(distros: readonly string[]): Promise<Set<string>> {
  const key = distros.join('\n')
  if (chats && chats.distros === key && Date.now() - chats.at < CHATS_TTL_MS) return chats.ids

  const started = generation
  const stdout = await runOrca(['agent', 'list', '--json'])
  if (stdout === undefined) return chats?.ids ?? new Set()

  const wslChats = distros.length > 0 ? await runningWslChats(parseOmittedHosts(stdout), distros) : []
  const ids = new Set([...parseOpenChats(stdout), ...wslChats])
  if (started === generation) chats = { ids, distros: key, at: Date.now() }

  return ids
}

let worktrees: { list: Worktree[]; at: number } | undefined

/** ワークツリーの親子関係。プラグイン API の `workspace.list` には親が無いので、CLI から取る。取れなければ前に取れた一覧を使う。パネルに出すセッションを入れ替えないため。 */
async function listWorktrees(): Promise<Worktree[]> {
  if (worktrees && Date.now() - worktrees.at < WORKTREES_TTL_MS) return worktrees.list

  const started = generation
  const stdout = await runOrca(['worktree', 'list', '--json'])
  if (stdout === undefined) return worktrees?.list ?? []

  const list = parseWorktrees(stdout)
  if (started === generation) worktrees = { list, at: Date.now() }

  return list
}

let agy: AgyLimit[] | undefined
/** agy の利用枠を最後に取りに行った時刻。 */
let agyAt = Number.NEGATIVE_INFINITY

/** agy の利用枠を取り直し、変わっていればパネルへ送る。手元に agy が無ければ、動いている WSL の agy に聞く。取れなければ前に取れた値を残す。 */
async function refreshAgy(orca: OrcaWorkerApi): Promise<void> {
  const started = generation
  const local = await runFirst(agyBins(), ['usage', '--json'], 30_000)
  const stdout = local ?? (started === generation ? await runInRunningWsl(WSL_AGY_USAGE, 30_000) : undefined)
  const list = stdout === undefined ? undefined : parseAgyUsage(stdout)
  if (!list || started !== generation) return

  const changed = JSON.stringify(list) !== JSON.stringify(agy)
  agy = list
  if (changed) postLater(orca)
}

/** 前に取れた agy の利用枠。古ければ裏で取り直す。 */
function agyLimits(orca: OrcaWorkerApi): AgyLimit[] | undefined {
  if (Date.now() - agyAt >= AGY_TTL_MS) {
    agyAt = Date.now()
    void refreshAgy(orca)
  }

  return agy
}

/** GitHub リポジトリごとの開いている PR（ブランチ名 → PR リンク）と最後に取得を始めた時刻。 */
const repoPrs = new Map<string, { at: number; map: Map<string, PanelLink> }>()
const repoPrsLoading = new Set<string>()

/** リポジトリの開いている PR を裏で取り直し、変わっていればパネルへ送る。失敗したら前に取れた値を残す。 */
async function refreshRepoPrs(orca: OrcaWorkerApi, repo: string): Promise<void> {
  if (repoPrsLoading.has(repo)) return
  repoPrsLoading.add(repo)
  const started = generation
  try {
    const stdout = await runFirst(ghBins(), ['pr', 'list', '--repo', repo, '--state', 'open', '--limit', '100', '--json', 'number,headRefName,url,title'], 15_000)
    const parsed = stdout === undefined ? undefined : parseOpenPrs(stdout)
    if (!parsed || started !== generation) return

    const prev = repoPrs.get(repo)?.map
    const changed = JSON.stringify([...parsed.entries()]) !== JSON.stringify([...(prev?.entries() ?? [])])
    repoPrs.set(repo, { at: Date.now(), map: parsed })
    if (changed) postLater(orca)
  } finally {
    repoPrsLoading.delete(repo)
  }
}

/** フォーカス中のワークスペースの子ワークツリーが属するリポジトリの開いている PR。古ければ裏で取り直す。 */
function openPrsFor(orca: OrcaWorkerApi, context: FocusedContext | null, list: readonly Workspace[], tree: readonly Worktree[]): Map<string, PanelLink> {
  const result = new Map<string, PanelLink>()
  const now = Date.now()
  for (const repo of childGithubRepos(context, tree, list)) {
    const entry = repoPrs.get(repo)
    if (!entry || now - entry.at >= OPEN_PRS_TTL_MS) {
      repoPrs.set(repo, { at: now, map: entry?.map ?? new Map() })
      void refreshRepoPrs(orca, repo)
    }
    for (const [branch, link] of entry?.map ?? []) result.set(`${repo}\n${branch}`, link)
  }

  return result
}

/** 前に出した Orca の DB の読み取りの失敗。同じ失敗を答えのたびにログへ出さないため。 */
let dbError: string | undefined

/** Antigravity の会話 ID から `transcript.jsonl` のパスを引くキャッシュ。 */
const transcriptPaths = new Map<string, string>()

/** `transcript.jsonl` ごとのキャッシュヒット率。mtime とサイズが変わらなければ読み直さない。 */
const transcriptCache = new Map<string, { mtimeMs: number; size: number; hitRatio: number | undefined }>()

/** Antigravity の会話 ID に当たる `transcript.jsonl` とその stat を探す。 */
async function locateTranscript(root: string, nativeId: string): Promise<{ path: string; mtimeMs: number; size: number } | undefined> {
  if (!nativeId || nativeId.includes('/') || nativeId.includes('\\') || nativeId === '.' || nativeId === '..') return undefined

  const cached = transcriptPaths.get(nativeId)
  if (cached) {
    const info = await stat(cached).catch(() => undefined)
    if (info?.isFile()) return { path: cached, mtimeMs: info.mtimeMs, size: info.size }
    transcriptPaths.delete(nativeId)
  }

  const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
  const candidates = entries.filter(e => e.isDirectory()).map(e => join(root, e.name, 'brain', nativeId, '.system_generated', 'logs', 'transcript.jsonl'))
  const checked = await Promise.all(candidates.map(async path => ({ path, info: await stat(path).catch(() => undefined) })))
  const found = checked.find(c => c.info?.isFile())
  if (!found?.info) return undefined

  transcriptPaths.set(nativeId, found.path)
  return { path: found.path, mtimeMs: found.info.mtimeMs, size: found.info.size }
}

/** Antigravity の `transcript.jsonl` からキャッシュヒット率を読む。ファイルが無ければ undefined。 */
async function readTranscriptHit(root: string, nativeId: string): Promise<number | undefined> {
  const located = await locateTranscript(root, nativeId)
  if (!located) return undefined

  const cached = transcriptCache.get(located.path)
  if (cached && cached.mtimeMs === located.mtimeMs && cached.size === located.size) return cached.hitRatio

  const text = await readFile(located.path, 'utf8').catch(() => undefined)
  if (text === undefined) return undefined

  const hitRatio = parseTranscriptCacheHit(text)
  transcriptCache.set(located.path, { mtimeMs: located.mtimeMs, size: located.size, hitRatio })

  return hitRatio
}

/** 開いている Chat のうち、Orca の Antigravity チャットのセッション。Orca の DB は読み取り専用で開き、書き込まない。キャッシュヒット率は `transcript.jsonl` から補完する。 */
async function readAntigravity(orca: OrcaWorkerApi, openChats: ReadonlySet<string>): Promise<SessionFile[]> {
  const ids = [...openChats]
  if (ids.length === 0) return []

  const marks = ids.map(() => '?').join(', ')
  let db: DatabaseSync | undefined
  let records: RecordRow[]
  let usages: UsageRow[]
  try {
    db = new DatabaseSync(orcaDb(), { readOnly: true, timeout: ORCA_DB_BUSY_MS })
    records = db.prepare(`SELECT session_id, record_json FROM agent_session_records WHERE session_id IN (${marks})`).all(...ids) as RecordRow[]
    usages = db
      .prepare(
        `SELECT j.session_id, j.payload_json FROM journal_items j
         JOIN journal_chat_state c ON c.session_id = j.session_id AND c.epoch = j.epoch
         WHERE j.session_id IN (${marks}) AND j.hidden = 0 AND j.context_window = 1
         ORDER BY j.sequence, j.sequence_index, j.ordinal`,
      )
      .all(...ids) as UsageRow[]
    dbError = undefined
  } catch (error) {
    if (String(error) !== dbError) orca.log(`Orca の DB から Antigravity チャットを読めなかった: ${String(error)}`)
    dbError = String(error)

    return []
  } finally {
    db?.close()
  }

  const root = agySessionsDir()
  const nativeIds = antigravityNativeIds(records)
  const hits = new Map<string, number>()
  await Promise.all(
    [...nativeIds.entries()].map(async ([sessionId, nativeId]) => {
      const hitRatio = await readTranscriptHit(root, nativeId)
      if (hitRatio !== undefined) hits.set(sessionId, hitRatio)
    }),
  )

  return antigravitySessions(records, usages, hits)
}

/** 最後に Orca が値付きで返した、見ているワークスペース。 */
let lastContext: FocusedContext | undefined

/** 値付きの答えなら覚える。 */
function rememberContext(context: FocusedContext | null): void {
  if (context?.workspaceId) lastContext = context
}

/** 見ているワークスペースを返さない答えなら、最後に値付きで返ったのが別ホストのワークスペースのときに限り、それに置き換える。手元のワークスペースでは null を「何も見ていない」として受け入れる。 */
function focusedContext(context: FocusedContext | null, list: readonly Workspace[]): FocusedContext | null {
  rememberContext(context)
  if (context?.workspaceId) return context

  const last = lastContext
  if (last && !list.some(w => w.id === last.workspaceId)) return last

  return context
}

async function answer(orca: OrcaWorkerApi): Promise<PanelAnswer> {
  const [read, list, tree] = await Promise.all([orca.host.call('workspace.readContext').catch(() => null), listWorkspaces(orca), listWorktrees()])
  const context = focusedContext(read, list)
  const focusedId = context?.workspaceId
  focusedOnOtherHost = Boolean(focusedId) && !list.some(w => w.id === focusedId)
  const wsl = focusedOnOtherHost ? await runningWsl() : []
  const dirs = [localSessionDir(), ...wsl.map(w => statuslineDir(w.home))]
  const [files, openChats] = await Promise.all([Promise.all(dirs.map(readSessions)).then(found => found.flat()), listOpenChats(wsl.map(w => w.distro))])
  const agySessions = await readAntigravity(orca, openChats)

  return buildAnswer([...files, ...agySessions], context, list, openChats, Date.now(), tree, agyLimits(orca), openPrsFor(orca, context, list, tree))
}

/** パネルへ答えを送る。`onlyChanged` なら前回と同じ中身は送らない。パネルは受け取ったときに残り時間を描き直すので、それ以外は毎回送る。 */
async function postAnswer(orca: OrcaWorkerApi, onlyChanged = false): Promise<void> {
  const next = await answer(orca)
  const text = JSON.stringify(next)
  if (onlyChanged && text === lastPosted) return

  lastPosted = text
  orca.panels.post('panel.changed', next)
}

function postLater(orca: OrcaWorkerApi, onlyChanged = false): void {
  void postAnswer(orca, onlyChanged).catch(error => orca.log(`パネルへ送れなかった: ${String(error)}`))
}

/** 子ワークツリーのワークスペースへ切り替える。今出している子だけを開く。 */
async function openChild(orca: OrcaWorkerApi, workspaceId: string): Promise<{ opened: boolean }> {
  if (!isListedChild(await answer(orca), workspaceId)) return { opened: false }

  return orca.host.call('workspace.open', { workspaceId }).then(
    () => ({ opened: true }),
    error => {
      orca.log(`子ワークツリーへ切り替えられなかった: ${String(error)}`)
      return { opened: false }
    },
  )
}

let trusting: Promise<void> | undefined
let trustAgain = false

/** 信頼の書き込みを1本ずつ動かす。動いている間に呼ばれたら、終わってからもう1回だけ動かす。 */
function trust(orca: OrcaWorkerApi): Promise<void> {
  if (trusting) {
    trustAgain = true
    return trusting
  }
  trusting = (async () => {
    do {
      trustAgain = false
      await trustWorkspaces(orca).catch(error => orca.log(`Claude Code の信頼済みにできなかった: ${String(error)}`))
    } while (trustAgain)
  })().finally(() => {
    trusting = undefined
  })

  return trusting
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  orca.panels.handle('panel.get', () => answer(orca))
  orca.panels.handle('workspace.open', input => openChild(orca, input.workspaceId))
  orca.events.on('workspace.changed', async ({ context }) => {
    rememberContext(context)
    if (workspaces) workspaces.at = 0
    await Promise.all([trust(orca), postAnswer(orca)])
  })
  orca.events.on('workspace.created', created => {
    // 取り直しに失敗しても前の一覧で出せるよう、消さずに古い扱いにする。
    if (workspaces) workspaces.at = 0
    if (worktrees) worktrees.at = 0
    if (created.kind === 'worktree') watchSetup(created.path, runOrca, message => orca.log(message))

    return trust(orca)
  })
  orca.events.on('workspace.removed', removed => stopSetupWatch(removed.path))
  void trust(orca)

  const dir = localSessionDir()
  await mkdir(dir, { recursive: true }).catch(() => undefined)
  watcher = watch(dir, () => {
    clearTimeout(pending)
    pending = setTimeout(() => postLater(orca), DEBOUNCE_MS)
  })
  repick = setInterval(() => postLater(orca), REPICK_MS)
  wslPoll = setInterval(() => {
    if (focusedOnOtherHost) postLater(orca, true)
  }, WSL_POLL_MS)
}

export function deactivate(): void {
  generation += 1
  workspaces = undefined
  chats = undefined
  worktrees = undefined
  agy = undefined
  agyAt = Number.NEGATIVE_INFINITY
  dbError = undefined
  transcriptPaths.clear()
  transcriptCache.clear()
  repoPrs.clear()
  repoPrsLoading.clear()
  lastContext = undefined
  focusedOnOtherHost = false
  lastPosted = undefined
  forgetWslHomes()
  clearTimeout(pending)
  clearInterval(repick)
  clearInterval(wslPoll)
  stopSetupWatch()
  watcher?.close()
  watcher = undefined
}
