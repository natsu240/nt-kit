import type { EngineInterface } from 'claude-code'

export type RunResult = { ok: boolean; stdout: string; stderr: string; exitCode: number }

/** コマンドを実行する。起動できない・時間切れも失敗として返し、例外にしない。 */
export async function run(
  $: EngineInterface,
  argv: readonly string[],
  init: { cwd?: string; stdin?: string; timeoutMs?: number; env?: Record<string, string> } = {},
): Promise<RunResult> {
  try {
    const r = await $.process.run(argv, { timeoutMs: 120_000, ...init })
    return { ok: r.exitCode === 0, stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode }
  } catch (error) {
    return { ok: false, stdout: '', stderr: String(error), exitCode: -1 }
  }
}

/**
 * シェルのスクリプトを、Claude Code のプロセスグループから外した新しいセッションで裏に走らせ、すぐ返る。会話の終了時にグループごと送られる SIGTERM は nohup では防げない。macOS には setsid コマンドが無いので perl の POSIX::setsid を使う。
 */
export async function detach($: EngineInterface, script: string, args: readonly string[] = [], env?: Record<string, string>): Promise<RunResult> {
  const launch = 's=$1; shift; perl -e \'use POSIX; setsid; exec @ARGV\' sh -c "$s" sh "$@" </dev/null >/dev/null 2>&1 &'
  return run($, ['sh', '-c', launch, 'sh', script, ...args], env ? { env } : {})
}

/** シンボリックリンクを解いた実体のパス。orca と git は別表記の同じ場所を返すことがあるので、実体で突き合わせる。解けなければそのまま返す。 */
export async function realPath($: EngineInterface, path: string): Promise<string> {
  const r = await run($, ['pwd', '-P'], { cwd: path })
  return r.ok ? r.stdout.trim() : path
}

export async function git($: EngineInterface, root: string, args: readonly string[]): Promise<RunResult> {
  return run($, ['git', '-C', root, ...args])
}

/** gh を対象リポジトリの origin に向けて実行する。 */
export async function gh($: EngineInterface, root: string, args: readonly string[], timeoutMs = 120_000): Promise<RunResult> {
  const origin = (await git($, root, ['remote', 'get-url', 'origin'])).stdout.trim()
  return run($, ['gh', ...args], { cwd: root, timeoutMs, env: origin ? { GH_REPO: origin } : {} })
}

/**
 * 指定の時間だけ待つ。自前の Promise で待つと hook の持ち時間（自分のコードの実行時間）に数えられて打ち切られるので、外部の sleep を待つ。
 */
export async function pause($: EngineInterface, seconds: number): Promise<void> {
  await run($, ['sleep', String(seconds)], { timeoutMs: (seconds + 30) * 1000 })
}
