import { type FSWatcher, watch } from 'node:fs'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { buildAnswer, type FocusedContext, parseOmittedHosts, parseOpenChats, parseSessionFile, type Workspace } from './band'
import type { PanelAnswer, SessionFile } from './protocol'
import { runTool } from './run'
import { trustWorkspaces } from './trust'
import { forgetWslHomes, runningWsl } from './wsl'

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

/** 別ホストのワークスペースにフォーカスしている間に、WSL のセッションを読み直す間隔。WSL のフォルダは監視せず、読み直して変わったときだけ送る。 */
const WSL_POLL_MS = 3_000

/** Orca の CLI。worker の PATH に無いときは Orca.app・Windows の Orca に同梱のものを使う。テストは `NT_STATUSLINE_ORCA` で差し替える。 */
function orcaBins(): string[] {
  const override = process.env.NT_STATUSLINE_ORCA
  if (override) return [override]

  const bins = ['orca', '/Applications/Orca.app/Contents/Resources/bin/orca']
  const localAppData = process.env.LOCALAPPDATA
  if (localAppData) bins.push(join(localAppData, 'Programs', 'orca', 'resources', 'bin', 'orca.exe'))

  return bins
}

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

  const list = await orca.host.call('workspace.list').then(
    r => r.workspaces,
    () => undefined,
  )
  if (list) workspaces = { list, at: Date.now() }

  return list ?? []
}

let chats: { ids: Set<string>; distros: string; at: number } | undefined

/** deactivate のたびに進める。止める前に走り出した取得の結果を、次に動かしたときのキャッシュに残さないため。 */
let generation = 0

/** CLI が対象外と返したホストのうち、動いている WSL のものを1つずつ指定して取り直した、開いている Chat の ID。止まっている distro と WSL 以外のホストには問い合わせない。 */
async function runningWslChats(bin: string, omittedHosts: readonly string[], distros: readonly string[]): Promise<string[]> {
  const running = new Set(distros.map(distro => `wsl:${distro}`))
  const hosts = omittedHosts.filter(host => running.has(host.toLowerCase()))
  const outputs = await Promise.all(hosts.map(host => runTool(bin, ['agent', 'list', '--json', '--environment', host])))

  return outputs.flatMap(stdout => (stdout ? [...parseOpenChats(stdout.toString('utf8'))] : []))
}

/** Orca で開いている Chat の ID。`distros` の WSL が CLI の対象外なら、その Chat も足す。取れなければ空にする。 */
async function listOpenChats(distros: readonly string[]): Promise<Set<string>> {
  const key = distros.join('\n')
  if (chats && chats.distros === key && Date.now() - chats.at < CHATS_TTL_MS) return chats.ids

  const started = generation
  for (const bin of orcaBins()) {
    const stdout = await runTool(bin, ['agent', 'list', '--json'])
    if (stdout === undefined) continue

    const text = stdout.toString('utf8')
    const wslChats = distros.length > 0 ? await runningWslChats(bin, parseOmittedHosts(text), distros) : []
    const ids = new Set([...parseOpenChats(text), ...wslChats])
    if (started === generation) chats = { ids, distros: key, at: Date.now() }

    return ids
  }

  return new Set()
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
  const [read, list] = await Promise.all([orca.host.call('workspace.readContext').catch(() => null), listWorkspaces(orca)])
  const context = focusedContext(read, list)
  const focusedId = context?.workspaceId
  focusedOnOtherHost = Boolean(focusedId) && !list.some(w => w.id === focusedId)
  const wsl = focusedOnOtherHost ? await runningWsl() : []
  const dirs = [localSessionDir(), ...wsl.map(w => statuslineDir(w.home))]
  const [files, openChats] = await Promise.all([Promise.all(dirs.map(readSessions)).then(found => found.flat()), listOpenChats(wsl.map(w => w.distro))])

  return buildAnswer(files, context, list, openChats, Date.now())
}

/** パネルへ答えを送る。`onlyChanged` なら前回と同じ中身は送らない。パネルは受け取ったときに残り時間を描き直すので、それ以外は毎回送る。 */
async function postAnswer(orca: OrcaWorkerApi, onlyChanged: boolean): Promise<void> {
  const next = await answer(orca)
  const text = JSON.stringify(next)
  if (onlyChanged && text === lastPosted) return

  lastPosted = text
  orca.panels.post('panel.changed', next)
}

function postLater(orca: OrcaWorkerApi, onlyChanged = false): void {
  void postAnswer(orca, onlyChanged).catch(error => orca.log(`パネルへ送れなかった: ${String(error)}`))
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
  orca.events.on('workspace.changed', async ({ context }) => {
    rememberContext(context)
    workspaces = undefined
    await Promise.all([trust(orca), postAnswer(orca, false)])
  })
  orca.events.on('workspace.created', () => {
    workspaces = undefined
    return trust(orca)
  })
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
  lastContext = undefined
  focusedOnOtherHost = false
  lastPosted = undefined
  forgetWslHomes()
  clearTimeout(pending)
  clearInterval(repick)
  clearInterval(wslPoll)
  watcher?.close()
  watcher = undefined
}
