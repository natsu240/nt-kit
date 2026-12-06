import type { EngineInterface } from 'claude-code'
import { orcaBrowserDenial } from '../guard-bash/browser-rules'
import { shellQuote } from '../shell/command'
import { run } from '../shell/process'

/**
 * orca を Bash と同じ判定に通してから実行し、失敗したら理由を、成功したら出力を返す。
 */
export async function runOrca($: EngineInterface, agentId: string | undefined, page: string, args: readonly string[]): Promise<{ failure: string } | { stdout: string }> {
  const argv = ['orca', ...args, '--page', page, '--json']
  const denial = await orcaBrowserDenial($, agentId, argv.map(shellQuote).join(' '))
  if (denial !== undefined) return { failure: denial }
  const r = await run($, argv, { timeoutMs: 60_000 })
  if (r.ok && !/"ok"\s*:\s*false/.test(r.stdout)) return { stdout: r.stdout }
  return { failure: (r.stderr || r.stdout).trim().split('\n').pop() ?? '失敗した' }
}
