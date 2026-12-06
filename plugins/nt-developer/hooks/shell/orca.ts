import type { EngineInterface } from 'claude-code'
import { downProject, worktreeProject } from './compose'
import { git, realPath, run } from './process'

const ORCA_TIMEOUT_MS = 20_000

/** Orca が呼び出し元のワークスペースを引く環境変数を外す前置き。付けないと、会話から自分のワークスペースを消す呼び出しを Orca（v1.4.287 以降）が拒否する。 */
export const DETACH_CALLER = ['env', '-u', 'ORCA_TERMINAL_HANDLE', '-u', 'ORCA_PANE_KEY', '-u', 'ORCA_AGENT_SESSION_ID'] as const

/** orca を JSON で呼ぶ。orca は失敗しても終了コード0を返すことがあるので、`ok` で判定する。 */
export async function orcaJson($: EngineInterface, args: readonly string[], prefix: readonly string[] = [], timeoutMs = ORCA_TIMEOUT_MS): Promise<{ ok: boolean; result?: unknown }> {
  const r = await run($, [...prefix, 'orca', ...args, '--json'], { timeoutMs })
  try {
    const parsed = JSON.parse(r.stdout) as { ok?: boolean; result?: unknown }
    return { ok: parsed.ok === true, result: parsed.result }
  } catch {
    return { ok: false }
  }
}

/** 端末が繋がっているワークツリーの実体のパス。繋がっていれば別の会話が居る。 */
export async function liveWorktreePaths($: EngineInterface): Promise<Set<string>> {
  const { ok, result } = await orcaJson($, ['worktree', 'ps', '--limit', '200'])
  if (!ok) return new Set()
  const worktrees = (result as { worktrees?: { path: string; liveTerminalCount?: number; hasAttachedPty?: boolean }[] }).worktrees ?? []
  const live = worktrees.filter(w => (w.liveTerminalCount ?? 0) > 0 || w.hasAttachedPty === true)
  return new Set(await Promise.all(live.map(w => realPath($, w.path))))
}

/** orca agent launch・orca worktree create --agent の起動結果。 */
export type AgentLaunch = { outcome?: { handle?: string }; prompt?: { outcome?: string } }

/** Claude が起動し、指示文の受け取りの結果が返っていて、それが not-delivered でない。 */
export function agentLaunched(launch: unknown): launch is AgentLaunch & { outcome: { handle: string } } {
  const { outcome, prompt } = (launch ?? {}) as AgentLaunch
  return outcome?.handle !== undefined && prompt?.outcome !== undefined && prompt.outcome !== 'not-delivered'
}

export async function hasLocalChanges($: EngineInterface, path: string): Promise<boolean> {
  return (await git($, path, ['status', '--porcelain'])).stdout.trim() !== ''
}

/** origin にそのブランチがもう無いか。問い合わせに失敗したら false。 */
export async function isRemoteBranchGone($: EngineInterface, repo: string, branch: string): Promise<boolean> {
  const r = await run($, ['git', '-C', repo, 'ls-remote', '--heads', 'origin', `refs/heads/${branch}`], { timeoutMs: ORCA_TIMEOUT_MS })
  return r.ok && r.stdout.trim() === ''
}

/**
 * `orca worktree rm --run-hooks` で畳み、畳めたら compose のプロジェクトを down する。archive フックより先に down すると、archive の down -v が匿名ボリュームを辿れない。自分の会話のワークツリーも畳めるよう、呼び出し元の環境変数を外して呼ぶ。
 */
export async function orcaRemove($: EngineInterface, path: string, project: string, options: { force?: boolean; timeoutMs?: number } = {}): Promise<boolean> {
  const args = ['worktree', 'rm', '--worktree', `path:${path}`, ...(options.force ? ['--force'] : []), '--run-hooks']
  const removed = (await orcaJson($, args, DETACH_CALLER, options.timeoutMs)).ok
  if (removed) await downProject($, project)

  return removed
}

/** 自分の会話が居るワークツリーを切り離した処理で畳み、畳めたら compose を down する。rm は呼び出し元の端末ごと orca CLI を止めるので、待つと結果を受け取れない。 */
async function orcaRemoveDetached($: EngineInterface, path: string, project: string): Promise<boolean> {
  const remove = `${DETACH_CALLER.join(' ')} orca worktree rm --worktree "path:$WORKTREE" --run-hooks --json | grep -Eq "\\"ok\\": *true"`
  const down = project === '' ? '' : ' && docker compose -p "$PROJECT" down'

  return (await run($, ['sh', '-c', `nohup sh -c '${remove}${down}' >/dev/null 2>&1 &`], { env: { WORKTREE: path, PROJECT: project } })).ok
}

/**
 * ワークツリーを畳む。本体・未コミットの変更がある・端末が繋がっているものは畳まない。畳めたらそのワークツリーの compose を down する。own は自分の会話が居るワークツリーで、Orca の管理下なら切り離した処理で畳んですぐ返る。
 *
 * Orca の管理下なら `orca worktree rm --run-hooks` で畳み、失敗しても git worktree remove へ切り替えない（git だと Orca のカードが残り、`--run-hooks` が無いと archive フックが飛ぶ。CLI が落ちても Orca は削除を続けており、git が同じフォルダを消すと途中で止まる）。
 */
export async function removeWorktree($: EngineInterface, path: string, main: string, live?: Set<string>, own = false): Promise<boolean> {
  if (path === main || (await hasLocalChanges($, path))) return false
  if ((live ?? (await liveWorktreePaths($))).has(await realPath($, path))) return false

  const project = await worktreeProject($, path)
  if ((await orcaJson($, ['worktree', 'show', '--worktree', `path:${path}`])).ok) {
    return own ? orcaRemoveDetached($, path, project) : orcaRemove($, path, project)
  }

  const removed = (await git($, main, ['worktree', 'remove', path])).ok
  if (removed) await downProject($, project)

  return removed
}
