import type { EngineInterface } from 'claude-code'
import { toast } from '../shell/chat-ui'
import { type RunResult, run } from '../shell/process'

const ORCA_TIMEOUT_MS = 20_000

/** WSL から Windows の Orca の CLI を探す。Windows の `%LOCALAPPDATA%` を WSL のパスにして、同梱の orca.exe があればそのパスを出す。 */
const FIND_WINDOWS_ORCA = `dir=$(cmd.exe /d /c 'echo %LOCALAPPDATA%' 2>/dev/null | tr -d '\\r') && exe="$(wslpath -u "$dir")/Programs/orca/resources/bin/orca.exe" && [ -x "$exe" ] && printf '%s' "$exe"`

type LoadError = { code?: string; data?: { command?: string; approvalFingerprint?: string } }

/** Orca に読み込ませる写しの置き場所。プラグインの更新でパスが変わらないよう、キャッシュの外に置く。 */
export function panelDir(home: string): string {
  return `${home}/.claude/nt-developer/orca/statusline-panel`
}

/** 写しを同梱の内容に合わせる。中身が同じなら書かないので、Orca は読み込み直さない。 */
async function syncCopy($: EngineInterface, source: string, dest: string): Promise<boolean> {
  await run($, ['mkdir', '-p', dest])

  return (await run($, ['rsync', '-a', '--checksum', '--delete', '--exclude', '.orca/', `${source}/`, `${dest}/`])).ok
}

function loadError(r: RunResult): LoadError {
  try {
    return (JSON.parse(r.stdout) as { error?: LoadError }).error ?? {}
  } catch {
    return {}
  }
}

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

/** 開発用フォルダとして読み込ませる。承認が要れば、`approval` が返すコマンドを案内する。読み込み・承認済みなら何も変わらない。 */
async function load($: EngineInterface, bin: string, dir: string, approval: (error: LoadError) => string | undefined): Promise<RunResult> {
  const r = await run($, [bin, 'plugin', 'dev', 'load', dir, '--json'], { timeoutMs: ORCA_TIMEOUT_MS })
  if (r.exitCode !== 3) return r

  const command = approval(loadError(r))
  if (command) await toast($, `nt-developer の帯を Orca の右サイドバーに出すには、内容を確かめて承認しろ: ${command}`)

  return r
}

/** WSL から Windows の Orca に、写しを Windows から読めるパス（UNC）で読み込ませる。承認の案内は WSL の端末で打てる形に組み直す。 */
async function loadIntoWindows($: EngineInterface, dest: string): Promise<void> {
  const exe = (await run($, ['sh', '-c', FIND_WINDOWS_ORCA])).stdout
  const unc = (await run($, ['wslpath', '-w', dest])).stdout.trim()
  if (!exe || !unc) return

  await load($, exe, unc, error => error.data?.approvalFingerprint && `${quote(exe)} plugin dev load ${quote(unc)} --approve ${error.data.approvalFingerprint}`)
}

/**
 * 同梱の Orca プラグインを写し、Orca に読み込ませる。Orca が無ければ何もしない。
 *
 * WSL の orca はプラグインを扱えない（`runtime_error`）ので、WSL では Windows の Orca に読み込ませる。
 */
export async function installPanel($: EngineInterface): Promise<void> {
  const hasOrca = (await run($, ['sh', '-c', 'command -v orca'])).ok
  const onWsl = Boolean(await $.env.get('WSL_DISTRO_NAME'))
  const home = await $.env.get('HOME')
  if (!home || !(hasOrca || onWsl)) return

  const dest = panelDir(home)
  if (!(await syncCopy($, `${$.plugin.root}/.orca-plugins/statusline-panel`, dest))) return

  if (hasOrca) {
    const r = await load($, 'orca', dest, error => error.data?.command)
    if (!onWsl || loadError(r).code !== 'runtime_error') return
  }

  await loadIntoWindows($, dest)
}
