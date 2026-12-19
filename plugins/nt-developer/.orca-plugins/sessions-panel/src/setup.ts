/** Orca のセットアップ（orca.yaml の scripts.setup）の端末が、終わったときに出す行。打ち込んだコマンドの `...:%s` の行に当てないよう、行全体で見る。 */
const COMPLETE = /^__ORCA_SETUP_COMPLETE__:[0-9a-f-]+:(\d+)$/

/** Orca がセットアップを待つ上限（7200 秒）。過ぎても完了の行が出なければ見張りをやめる。 */
const SETUP_TIMEOUT_MS = 7_200_000

/** 端末を読み直す間隔。テストは `NT_SESSIONS_SETUP_POLL_MS` で差し替える。 */
const pollMs = () => Number(process.env.NT_SESSIONS_SETUP_POLL_MS ?? 3_000)

/** 端末の出力の行から、セットアップの終了コードを返す。完了の行が無ければ undefined。 */
export function setupExitCode(lines: readonly string[]): number | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = COMPLETE.exec(lines[i]?.trim() ?? '')
    if (m) return Number(m[1])
  }

  return undefined
}

/** `orca terminal list --json` の端末の handle。 */
export function parseTerminalHandles(stdout: string): string[] {
  try {
    const terminals = (JSON.parse(stdout) as { result?: { terminals?: { handle?: unknown }[] } }).result?.terminals ?? []

    return terminals.map(t => t.handle).filter((h): h is string => typeof h === 'string')
  } catch {
    return []
  }
}

/** `orca terminal read --json` の出力の行。 */
export function parseTail(stdout: string): string[] {
  try {
    const tail = (JSON.parse(stdout) as { result?: { terminal?: { tail?: unknown } } }).result?.terminal?.tail

    return Array.isArray(tail) ? tail.filter((l): l is string => typeof l === 'string') : []
  } catch {
    return []
  }
}

type RunOrca = (args: readonly string[]) => Promise<string | undefined>

/** 見張っているワークツリーのパスと、次の読み直しのタイマー。 */
const watches = new Map<string, ReturnType<typeof setTimeout> | undefined>()

/** そのワークツリーの端末のうち、完了の行を出したものの handle と終了コード。 */
async function findCompleted(run: RunOrca, path: string): Promise<{ handle: string; code: number } | undefined> {
  const list = await run(['terminal', 'list', '--worktree', `path:${path}`, '--json'])
  for (const handle of list === undefined ? [] : parseTerminalHandles(list)) {
    const read = await run(['terminal', 'read', '--terminal', handle, '--limit', '200', '--json'])
    const code = read === undefined ? undefined : setupExitCode(parseTail(read))
    if (code !== undefined) return { handle, code }
  }

  return undefined
}

/**
 * ワークツリーのセットアップの端末を見張り、終了コード 0 で終わったらそのタブを閉じる。0 以外ならタブを残して見張りをやめる。
 *
 * Orca はセットアップの完了を通知しないので、端末の出力に出る完了の行を読む。
 */
export function watchSetup(path: string, run: RunOrca, log: (message: string) => void): void {
  if (watches.has(path)) return
  watches.set(path, undefined)
  const deadline = Date.now() + SETUP_TIMEOUT_MS

  const tick = async () => {
    const done = await findCompleted(run, path)
    if (!watches.has(path)) return

    if (done) {
      watches.delete(path)
      if (done.code !== 0) return

      const closed = await run(['terminal', 'close', '--terminal', done.handle, '--tab', '--json'])
      log(closed === undefined ? `セットアップのタブを閉じられなかった: ${path}` : `セットアップが成功したのでタブを閉じた: ${path}`)

      return
    }

    if (Date.now() >= deadline) {
      watches.delete(path)

      return
    }

    watches.set(path, setTimeout(() => void tick(), pollMs()))
  }

  void tick()
}

/** ワークツリーの見張りをやめる。パスを渡さなければ全部やめる。 */
export function stopSetupWatch(path?: string): void {
  for (const [p, timer] of watches) {
    if (path !== undefined && p !== path) continue
    clearTimeout(timer)
    watches.delete(p)
  }
}
