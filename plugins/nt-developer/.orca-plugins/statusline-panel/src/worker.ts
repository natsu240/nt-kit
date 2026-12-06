import { execFile } from 'node:child_process'
import { type FSWatcher, watch } from 'node:fs'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { buildAnswer, innermostWorkspace, isListedPlan, parseOpenChats, parseSessionFile, type Workspace } from './band'
import type { PanelAnswer, SessionFile } from './protocol'
import { trustWorkspaces } from './trust'

/** nt-developer の mod がセッションごとの中身を書くフォルダ。テストは `NT_STATUSLINE_SESSION_DIR` で差し替える。 */
const sessionDir = () => process.env.NT_STATUSLINE_SESSION_DIR ?? join(homedir(), '.claude', 'nt-developer', 'statusline')

/** 1回の書き込みで監視が何度も鳴るので、まとめてから送る。 */
const DEBOUNCE_MS = 200

/** 書き込みが止まったセッション（落ちた・閉じた）を、出したままにしないよう選び直す間隔。 */
const REPICK_MS = 60_000

/** ワークスペースの一覧を取り直す間隔。mod の書き込みのたびに全ホストへ問い合わせないため。 */
const WORKSPACES_TTL_MS = 30_000

/** 開いている Chat の一覧を取り直す間隔。 */
const CHATS_TTL_MS = 30_000

/** Orca の CLI。worker の PATH に無いときは Orca.app に同梱のものを使う。テストは `NT_STATUSLINE_ORCA` で差し替える。 */
const orcaBins = () => (process.env.NT_STATUSLINE_ORCA ? [process.env.NT_STATUSLINE_ORCA] : ['orca', '/Applications/Orca.app/Contents/Resources/bin/orca'])

let watcher: FSWatcher | undefined
let pending: ReturnType<typeof setTimeout> | undefined
let repick: ReturnType<typeof setInterval> | undefined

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

let chats: { ids: Set<string>; at: number } | undefined

/** deactivate のたびに進める。止める前に走り出した取得の結果を、次に動かしたときのキャッシュに残さないため。 */
let generation = 0

function runOrca(bin: string): Promise<string | undefined> {
  return new Promise(resolve => execFile(bin, ['agent', 'list', '--json'], { timeout: 10_000 }, (error, stdout) => resolve(error ? undefined : stdout)))
}

/** Orca で開いている Chat の ID。取れなければ空にする。 */
async function listOpenChats(): Promise<Set<string>> {
  if (chats && Date.now() - chats.at < CHATS_TTL_MS) return chats.ids

  const started = generation
  for (const bin of orcaBins()) {
    const stdout = await runOrca(bin)
    if (stdout === undefined) continue

    const ids = parseOpenChats(stdout)
    if (started === generation) chats = { ids, at: Date.now() }

    return ids
  }

  return new Set()
}

async function answer(orca: OrcaWorkerApi): Promise<PanelAnswer> {
  const [context, list, files, openChats] = await Promise.all([
    orca.host.call('workspace.readContext').catch(() => null),
    listWorkspaces(orca),
    readSessions(sessionDir()),
    listOpenChats(),
  ])

  return buildAnswer(files, context, list, openChats, Date.now())
}

async function postAnswer(orca: OrcaWorkerApi): Promise<void> {
  orca.panels.post('panel.changed', await answer(orca))
}

function postLater(orca: OrcaWorkerApi): void {
  void postAnswer(orca).catch(error => orca.log(`パネルへ送れなかった: ${String(error)}`))
}

/** 計画書を、それを含むワークスペースの Orca のエディタで開き、開けなければ Mac の既定のアプリで開く。出しているリンクにあるパスだけを開く。 */
async function openPlan(orca: OrcaWorkerApi, path: string): Promise<{ opened: boolean }> {
  const current = await answer(orca)
  if (!isListedPlan(current, path)) return { opened: false }

  // editor.open はワークスペースからの相対パスしか受け付けない
  const workspace = innermostWorkspace(path, await listWorkspaces(orca))
  if (workspace) {
    const relative = path.slice(workspace.path.replace(/\/$/, '').length + 1)
    const opened = await orca.host.call('editor.open', { workspaceId: workspace.id, path: relative }).then(
      () => true,
      error => {
        orca.log(`計画書を Orca のエディタで開けなかった: ${String(error)}`)
        return false
      },
    )
    if (opened) return { opened: true }
  }

  return new Promise(resolve => execFile(process.platform === 'darwin' ? 'open' : 'xdg-open', [path], error => resolve({ opened: error === null })))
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
  orca.panels.handle('plan.open', input => openPlan(orca, input.path))
  orca.events.on('workspace.changed', async () => {
    workspaces = undefined
    await Promise.all([trust(orca), postAnswer(orca)])
  })
  orca.events.on('workspace.created', () => {
    workspaces = undefined
    return trust(orca)
  })
  void trust(orca)

  const dir = sessionDir()
  await mkdir(dir, { recursive: true }).catch(() => undefined)
  watcher = watch(dir, () => {
    clearTimeout(pending)
    pending = setTimeout(() => postLater(orca), DEBOUNCE_MS)
  })
  repick = setInterval(() => postLater(orca), REPICK_MS)
}

export function deactivate(): void {
  generation += 1
  workspaces = undefined
  chats = undefined
  clearTimeout(pending)
  clearInterval(repick)
  watcher?.close()
  watcher = undefined
}
