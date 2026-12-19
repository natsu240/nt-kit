import type { EngineInterface } from 'claude-code'
import { isNestedClaude, toast } from '../shell/chat-ui'
import { type RunResult, run } from '../shell/process'

const ORCA_TIMEOUT_MS = 20_000

/** WSL から Windows の Orca の CLI を探す。Windows の `%LOCALAPPDATA%` を WSL のパスにして、同梱の orca.exe があればそのパスを出す。 */
const FIND_WINDOWS_ORCA = `dir=$(cmd.exe /d /c 'echo %LOCALAPPDATA%' 2>/dev/null | tr -d '\\r') && exe="$(wslpath -u "$dir")/Programs/orca/resources/bin/orca.exe" && [ -x "$exe" ] && printf '%s' "$exe"`

type LoadError = { code?: string; data?: { command?: string; approvalFingerprint?: string } }

/** Orca に読み込ませる写しの置き場所。プラグインの更新でパスが変わらないよう、キャッシュの外に置く。 */
export function panelDir(home: string): string {
  return `${home}/.claude/nt-developer/orca/sessions-panel`
}

/** 改名する前の写しの置き場所。Orca に id `nt-statusline` で読み込まれている。 */
const oldPanelDir = (home: string) => `${home}/.claude/nt-developer/orca/statusline-panel`

/** 改名する前のパネルを unload で Orca から外し、写しを消す。写しが無ければ何もしない。 */
async function removeOld($: EngineInterface, home: string, unload: (old: string) => Promise<void>): Promise<void> {
  const old = oldPanelDir(home)
  if (!(await run($, ['test', '-d', old])).ok) return

  await unload(old)
  await run($, ['rm', '-rf', old])
}

/** 写しを同梱の内容に合わせ、中身が変わったかを返す。失敗したら undefined。中身が同じなら書かない。 */
async function syncCopy($: EngineInterface, source: string, dest: string): Promise<boolean | undefined> {
  await run($, ['mkdir', '-p', dest])
  const r = await run($, ['rsync', '-a', '--checksum', '--delete', '--itemize-changes', '--exclude', '.orca/', `${source}/`, `${dest}/`])
  if (!r.ok) return undefined
  // 先頭が `.` の行は時刻などの属性だけが変わったもの。
  return r.stdout.split('\n').some(line => line !== '' && !line.startsWith('.'))
}

function parsed<T>(stdout: string): T | undefined {
  try {
    return JSON.parse(stdout || '{}') as T
  } catch {
    return undefined
  }
}

const loadError = (r: RunResult): LoadError => parsed<{ error?: LoadError }>(r.stdout)?.error ?? {}

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

/** 承認が要るときは、`approval` が返すコマンドを案内する。 */
async function guideApproval($: EngineInterface, r: RunResult, approval: (error: LoadError) => string | undefined): Promise<void> {
  const command = approval(loadError(r))
  if (command) await toast($, `Claude のセッションのパネルを Orca の右サイドバーに出すには、内容を確かめて承認しろ: ${command}`)
}

/**
 * 開発用フォルダとして読み込ませる。承認が要れば、`approval` が返すコマンドを案内する。
 *
 * 読み込み済みのフォルダには dev load が何もしないので、中身が変わったときは dev reload で読み込み直させる。
 */
async function load($: EngineInterface, bin: string, dir: string, changed: boolean, approval: (error: LoadError) => string | undefined): Promise<RunResult> {
  const r = await run($, [bin, 'plugin', 'dev', 'load', dir, '--json'], { timeoutMs: ORCA_TIMEOUT_MS })
  if (r.exitCode === 3) {
    await guideApproval($, r, approval)
    return r
  }

  const added = parsed<{ result?: { added?: boolean } }>(r.stdout)?.result?.added
  if (!r.ok || !changed || added !== false) return r
  const reload = await run($, [bin, 'plugin', 'dev', 'reload', dir, '--json'], { timeoutMs: ORCA_TIMEOUT_MS })
  if (reload.exitCode === 3) await guideApproval($, reload, approval)

  return r
}

/** WSL から見た Windows の Orca の CLI のパスと、WSL のパスを Windows から読めるパス（UNC）にする関数。Orca が無ければ undefined。 */
async function windowsOrca($: EngineInterface): Promise<{ exe: string; unc: (path: string) => Promise<string> } | undefined> {
  const exe = (await run($, ['sh', '-c', FIND_WINDOWS_ORCA])).stdout
  if (!exe) return undefined

  return { exe, unc: async path => (await run($, ['wslpath', '-w', path])).stdout.trim() }
}

/**
 * 同梱の Orca プラグインを写し、Orca に読み込ませる。
 *
 * Orca が無いとき・`--plugin-dir` などで Claude Code の設定フォルダの plugins の外から読んだ版のとき・中で起動した claude では何もしない。Orca はパネルを id で1つだけ読むので、試験の写しが読み込むと本物のパネルが外れる。
 * WSL の orca はプラグインを扱えない（`runtime_error`）ので、WSL では Windows の Orca に、写しを UNC のパスで読み込ませる。承認の案内は WSL の端末で打てる形に組み直す。
 */
export async function installPanel($: EngineInterface): Promise<void> {
  const home = await $.env.get('HOME')
  if (!home) return
  const configDir = (await $.env.get('CLAUDE_CONFIG_DIR')) || `${home}/.claude`
  if (!$.plugin.root.startsWith(`${configDir}/plugins/`) || (await isNestedClaude($))) return
  const hasOrca = (await run($, ['sh', '-c', 'command -v orca'])).ok
  const windows = (await $.env.get('WSL_DISTRO_NAME')) ? await windowsOrca($) : undefined
  if (!hasOrca && windows === undefined) return

  await removeOld($, home, async old => {
    if (hasOrca) await run($, ['orca', 'plugin', 'dev', 'unload', old, '--json'], { timeoutMs: ORCA_TIMEOUT_MS })
    const unc = windows === undefined ? '' : await windows.unc(old)
    if (windows !== undefined && unc) await run($, [windows.exe, 'plugin', 'dev', 'unload', unc, '--json'], { timeoutMs: ORCA_TIMEOUT_MS })
  })
  const dest = panelDir(home)
  const changed = await syncCopy($, `${$.plugin.root}/.orca-plugins/sessions-panel`, dest)
  if (changed === undefined) return

  if (hasOrca) {
    const r = await load($, 'orca', dest, changed, error => error.data?.command).catch(() => undefined)
    if (windows === undefined || (r !== undefined && loadError(r).code !== 'runtime_error')) return
  }
  if (windows === undefined) return

  const unc = await windows.unc(dest)
  if (!unc) return
  await load($, windows.exe, unc, changed, error => error.data?.approvalFingerprint && `${quote(windows.exe)} plugin dev load ${quote(unc)} --approve ${error.data.approvalFingerprint}`).catch(() => undefined)
}
