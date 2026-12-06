import type { EngineInterface } from 'claude-code'
import { run } from '../shell/process'
import { toast } from '../shell/chat-ui'
import { sessionDir } from '../statusline/export'

const lines = (text: string) => text.split('\n').filter(l => l !== '')

/** 失敗したら標準エラーの最後の行で例外にする。 */
async function mustRun($: EngineInterface, argv: readonly string[]): Promise<string> {
  const r = await run($, argv)
  if (!r.ok) throw new Error((r.stderr || r.stdout).trim().split('\n').pop() ?? `${argv[0]} が失敗した`)
  return r.stdout
}

async function log($: EngineInterface, home: string, name: string, message: string): Promise<void> {
  const path = `${home}/.claude/state/housekeeping/${name}.log`
  const now = new Date((await $.clock.now()) + 9 * 3600_000).toISOString().replace('T', ' ').slice(0, 19)
  const before = await $.fs.read(path).catch(() => '')
  await $.fs.write(path, `${before}[${now}] ${message}\n`)
}

/** 目印のファイル名（`<pid>` か `<pid>.tmp.<hex>`）の pid が、動いている claude のものか。 */
export function isLiveMark(name: string, live: ReadonlySet<string>): boolean {
  const pid = /^([0-9]+)(\.tmp\.[0-9a-f]+)?$/.exec(name)?.[1]
  return pid !== undefined && live.has(pid)
}

/**
 * プラグインのキャッシュの .in_use に溜まる、終了したプロセスの目印を消す（Claude Code はセッション開始時に目印を置くが、終了しても消さない）。
 *
 * 目印の中身の procStart を判定に使うな。中身が空のファイルが一定数あり、ファイル名の pid だけで判定する必要がある。
 */
async function cleanPluginCache($: EngineInterface, home: string): Promise<void> {
  const cache = `${home}/.claude/plugins/cache`
  if (!(await $.fs.exists(cache))) return
  const live = new Set(
    lines((await run($, ['ps', '-eo', 'pid,command'])).stdout)
      .filter(l => /claude/.test(l))
      .map(l => l.trim().split(/\s+/)[0] ?? ''),
  )
  let total = 0
  for (const dir of lines(await mustRun($, ['find', cache, '-type', 'd', '-name', '.in_use']))) {
    const stale = (await $.fs.list(dir).catch(() => [])).filter(e => e.kind === 'file' && !isLiveMark(e.name, live)).map(e => `${dir}/${e.name}`)
    if (stale.length === 0) continue
    await mustRun($, ['rm', '-f', ...stale])
    total += stale.length
    await log($, home, 'plugin-cache-cleanup', `  ${stale.length} 件削除: ${dir.slice(cache.length + 1)}`)
  }
  if (total > 0) await log($, home, 'plugin-cache-cleanup', `合計 ${total} 件削除（残した pid: ${[...live].join('|') || 'なし'}）`)
}

/** Claude Code が dir 直下に残し続ける一時ファイルを、書き込み中のものを避けて作成から10分を過ぎたものだけ消す。 */
async function cleanStaleTmp($: EngineInterface, home: string, dir: string, pattern: string, logName: string): Promise<void> {
  const out = await mustRun($, ['find', dir, '-maxdepth', '1', '-type', 'f', '-name', pattern, '-mmin', '+10', '-print', '-delete'])
  const count = lines(out).length
  if (count > 0) await log($, home, logName, `${count} 件削除`)
}

/** 7日以上触られていないセッションの副産物（file-history・scratchpad）を消す。今のセッションのものは残す。 */
async function cleanStaleSessions($: EngineInterface, home: string, sessionId: string): Promise<void> {
  const uid = (await run($, ['id', '-u'])).stdout.trim()
  const targets: [string, string][] = [
    [`${home}/.claude/file-history`, '1'],
    [`/private/tmp/claude-${uid}`, '2'],
  ]
  for (const [dir, depth] of targets) {
    if (!(await $.fs.exists(dir))) continue
    await mustRun($, ['find', dir, '-mindepth', depth, '-maxdepth', depth, '-type', 'd', '-mtime', '+7', '!', '-name', sessionId, '-exec', 'rm', '-rf', '{}', '+'])
  }
}

/** Orca のパネル向けの中身のうち、7日以上更新されていないものを消す。 */
async function cleanStaleSessionFiles($: EngineInterface, home: string): Promise<void> {
  const dir = sessionDir(home)
  if (!(await $.fs.exists(dir))) return
  await mustRun($, ['find', dir, '-maxdepth', '1', '-type', 'f', '-name', '*.json', '-mtime', '+6', '-delete'])
}

/** deep-review が画面確認で残した画像・動画のフォルダのうち、7日以上触られていないものを消す。 */
async function cleanStaleReviewMedia($: EngineInterface, home: string): Promise<void> {
  const dir = `${home}/.claude/state/deep-review`
  if (!(await $.fs.exists(dir))) return
  await mustRun($, ['find', dir, '-mindepth', '3', '-maxdepth', '3', '-type', 'd', '-path', '*/media/*', '-mtime', '+7', '-exec', 'rm', '-rf', '{}', '+'])
}

/** Claude Code が残すファイルの掃除を順に動かし、失敗したものだけ画面に出す。 */
export async function cleanUp($: EngineInterface): Promise<void> {
  const home = (await $.env.get('HOME')) ?? ''
  if (home === '') return
  const sessionId = await $.session.id()
  await cleanPluginCache($, home).catch((error: unknown) => void toast($, `プラグインのキャッシュの掃除が失敗した: ${String(error)}`))
  await cleanStaleTmp($, home, `${home}/.claude`, 'policy-limits.json.stamp.json.tmp.*', 'policy-limits-tmp-cleanup').catch((error: unknown) => void toast($, `policy-limits の一時ファイルの掃除が失敗した: ${String(error)}`))
  await cleanStaleTmp($, home, home, '.claude.json.tmp.*', 'claude-json-tmp-cleanup').catch((error: unknown) => void toast($, `.claude.json の一時ファイルの掃除が失敗した: ${String(error)}`))
  await cleanStaleSessions($, home, sessionId).catch((error: unknown) => void toast($, `古いセッションの掃除が失敗した: ${String(error)}`))
  await cleanStaleSessionFiles($, home).catch((error: unknown) => void toast($, `Orca のパネル向けの古いファイルの掃除が失敗した: ${String(error)}`))
  await cleanStaleReviewMedia($, home).catch((error: unknown) => void toast($, `deep-review の古い画像・動画の掃除が失敗した: ${String(error)}`))
}
