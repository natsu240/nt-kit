import type { EngineInterface } from 'claude-code'
import { pause, realPath, run } from './process'

export type StoppedProcess = { pid: number; command: string }

type Proc = { pid: number; ppid: number; pgid: number; uid: number; command: string }

/** このスクリプトの PID・自分の uid・全プロセス・自分のプロセスの作業フォルダを `---` の行で区切って出す。 */
export const SNAPSHOT_SCRIPT = 'echo "$$"; id -u; echo ---; ps -axww -o pid=,ppid=,pgid=,uid=,command=; echo ---; lsof -a -u "$(id -u)" -d cwd -Fpn 2>/dev/null; true'

/** Orca の本体・端末・エージェントの会話のプロセス。この下のプロセスは Orca が端末・会話と一緒に始末する。 */
const ORCA_PROCESS = /\/Orca\.app\/|\/orca\/daemon-host\//

/** TERM の後に止まるのを待つ回数と間隔（秒）。 */
const TERM_POLLS = 6
const TERM_POLL_SECONDS = 0.5

/**
 * ワークツリー（targets はその表記と実体のパス）の中で取り残されたプロセスの PID。snapshot は SNAPSHOT_SCRIPT の出力。
 *
 * 対象は、自分のプロセスのうち引数にワークツリーのパスを含むもの・作業フォルダがワークツリーの中にあるもの。呼び出し元の祖先とその子孫（呼び出し元の会話・このスクリプト）、Orca の下のプロセスは外す。
 * 祖先に引き取られた親の抜けたプロセス（Linux の subreaper の下で、プロセスグループの長が自分の祖先に居ないもの）とその子孫は外さない。
 */
export function strayPids(snapshot: string, targets: readonly string[]): number[] {
  const [head = '', table = '', cwdList = ''] = snapshot.split(/^---$/m)
  const [self = NaN, uid = NaN] = head.trim().split('\n').map(Number)
  const procs = new Map<number, Proc>()
  for (const line of table.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s(.*)$/.exec(line)
    if (m) procs.set(Number(m[1]), { pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), uid: Number(m[4]), command: m[5] ?? '' })
  }

  const cwds = new Map<number, string>()
  let pid = NaN
  for (const line of cwdList.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1))
    else if (line.startsWith('n')) cwds.set(pid, line.slice(1))
  }

  const chain = (start: number): Proc[] => {
    const out: Proc[] = []
    for (let p = procs.get(start); p !== undefined && p.pid > 1 && out.length < procs.size; p = procs.get(p.ppid)) out.push(p)

    return out
  }
  const protectedPids = new Set(chain(self).map(p => p.pid))
  const adopted = (p: Proc) => !protectedPids.has(p.pid) && protectedPids.has(p.ppid) && !chain(p.pid).some(a => a.pid === p.pgid)
  const isProtected = (p: Proc) => {
    for (const a of chain(p.pid)) {
      if (protectedPids.has(a.pid) || ORCA_PROCESS.test(a.command)) return true
      if (adopted(a)) return false
    }

    return false
  }

  const inside = (path: string) => targets.some(t => path === t || path.startsWith(`${t}/`))
  const mentions = (command: string) => targets.some(t => new RegExp(`${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=$|[/\\s'"])`).test(command))

  return [...procs.values()]
    .filter(p => p.uid === uid && p.pid > 1)
    .filter(p => inside(cwds.get(p.pid) ?? '') || mentions(p.command))
    .filter(p => !isProtected(p))
    .map(p => p.pid)
}

/** pids のうち動いているプロセスの PID とコマンド。 */
async function alive($: EngineInterface, pids: readonly number[]): Promise<StoppedProcess[]> {
  if (pids.length === 0) return []
  const out = (await run($, ['ps', '-ww', '-o', 'pid=,command=', '-p', pids.join(',')])).stdout

  return out.split('\n').flatMap(line => {
    const m = /^\s*(\d+)\s(.*)$/.exec(line)

    return m ? [{ pid: Number(m[1]), command: (m[2] ?? '').trim() }] : []
  })
}

/**
 * path のワークツリーの中で取り残されたプロセスに TERM を送り、待っても残れば KILL を送る。止めたプロセスを返す。
 *
 * 止めずに畳むと、開発サーバー等が消したフォルダの中身を作り直し、削除が失敗する。
 */
export async function stopWorktreeProcesses($: EngineInterface, path: string): Promise<StoppedProcess[]> {
  const targets = [...new Set([path, await realPath($, path)])].map(t => t.replace(/\/+$/, ''))
  const snapshot = (await run($, ['sh', '-c', SNAPSHOT_SCRIPT])).stdout
  const targeted = await alive($, strayPids(snapshot, targets))
  if (targeted.length === 0) return []

  await run($, ['kill', '-TERM', ...targeted.map(p => String(p.pid))])
  let left = await alive($, targeted.map(p => p.pid))
  for (let i = 0; i < TERM_POLLS && left.length > 0; i++) {
    await pause($, TERM_POLL_SECONDS)
    left = await alive($, left.map(p => p.pid))
  }

  if (left.length > 0) {
    await run($, ['kill', '-KILL', ...left.map(p => String(p.pid))])
    await pause($, TERM_POLL_SECONDS)
  }

  return targeted
}

/** 知らせる文に載せる、止めたプロセスの一覧。止めていなければ空。 */
export function stoppedNote(stopped: readonly StoppedProcess[]): string {
  if (stopped.length === 0) return ''
  const shorten = (c: string) => (c.length > 120 ? `${c.slice(0, 120)}…` : c)

  return `畳む前に、中で動いていたプロセス ${stopped.length} 件を止めた: ${stopped.map(p => `PID ${p.pid}（${shorten(p.command)}）`).join(', ')}`
}
