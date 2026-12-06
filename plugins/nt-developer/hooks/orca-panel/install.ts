import type { EngineInterface } from 'claude-code'
import { toast } from '../shell/chat-ui'
import { run } from '../shell/process'

const ORCA_TIMEOUT_MS = 20_000

/** Orca に読み込ませる写しの置き場所。プラグインの更新でパスが変わらないよう、キャッシュの外に置く。 */
export function panelDir(home: string): string {
  return `${home}/.claude/nt-developer/orca/statusline-panel`
}

/** 写しを同梱の内容に合わせる。中身が同じなら書かないので、Orca は読み込み直さない。 */
async function syncCopy($: EngineInterface, source: string, dest: string): Promise<boolean> {
  await run($, ['mkdir', '-p', dest])
  return (await run($, ['rsync', '-a', '--checksum', '--delete', '--exclude', '.orca/', `${source}/`, `${dest}/`])).ok
}

/** 開発用フォルダとして読み込ませる。読み込み・承認済みなら何も変わらない。承認が要れば、承認するコマンドを案内する。 */
async function load($: EngineInterface, dest: string): Promise<void> {
  const r = await run($, ['orca', 'plugin', 'dev', 'load', dest, '--json'], { timeoutMs: ORCA_TIMEOUT_MS })
  if (r.exitCode !== 3) return
  const command = (JSON.parse(r.stdout || '{}') as { error?: { data?: { command?: string } } }).error?.data?.command
  if (command) await toast($, `nt-developer の帯を Orca の右サイドバーに出すには、内容を確かめて承認しろ: ${command}`)
}

/** 同梱の Orca プラグインを写し、Orca に読み込ませる。Orca が無ければ何もしない。 */
export async function installPanel($: EngineInterface): Promise<void> {
  if (!(await run($, ['sh', '-c', 'command -v orca'])).ok) return
  const home = await $.env.get('HOME')
  if (!home) return
  const dest = panelDir(home)
  if (!(await syncCopy($, `${$.plugin.root}/.orca-plugins/statusline-panel`, dest))) return
  await load($, dest).catch(() => undefined)
}
