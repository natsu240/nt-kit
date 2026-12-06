import type { EngineInterface } from 'claude-code'

export type RunResult = { ok: boolean; stdout: string; stderr: string; exitCode: number }

/** コマンドを実行する。起動できない・時間切れも失敗として返し、例外にしない。 */
export async function run($: EngineInterface, argv: readonly string[], timeoutMs = 120_000): Promise<RunResult> {
  try {
    const r = await $.process.run(argv, { timeoutMs })
    return { ok: r.exitCode === 0, stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode }
  } catch (error) {
    return { ok: false, stdout: '', stderr: String(error), exitCode: -1 }
  }
}
