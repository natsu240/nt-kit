import type { EngineInterface } from 'claude-code'
import { downProject, worktreeProject } from './compose'
import { detach, git, realPath, run } from './process'
import { forgetParent } from './worktree-parent'
import { type StoppedProcess, stopWorktreeProcesses } from './worktree-processes'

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

/** path のワークツリーに、自分（Orca の会話 own）以外の動いている会話・端末があるか。Orca に問い合わせられなければ true。 */
export async function hasOtherAgents($: EngineInterface, path: string, own: string | undefined): Promise<boolean> {
  const { ok, result } = await orcaJson($, ['worktree', 'ps', '--limit', '200'])
  if (!ok) return true
  type Entry = { path: string; liveTerminalCount?: number; agents?: { orcaSessionId?: string; state?: string }[] }
  const target = await realPath($, path)
  for (const w of (result as { worktrees?: Entry[] }).worktrees ?? []) {
    if ((await realPath($, w.path)) !== target) continue
    if ((w.liveTerminalCount ?? 0) > 0) return true
    return (w.agents ?? []).some(a => a.orcaSessionId !== own && a.state !== 'done')
  }
  return true
}

/** 未コミットの変更・未追跡のファイルのパス。未追跡のフォルダは中のファイルまで並べる。 */
export async function localChanges($: EngineInterface, path: string): Promise<string[]> {
  const out = (await git($, path, ['status', '--porcelain', '--untracked-files=all'])).stdout
  return out.split('\n').filter(l => l.trim() !== '').map(l => l.slice(3))
}

/** 知らせる文に載せるファイルの一覧。多ければ先頭の20件と残りの件数にする。 */
export function fileList(files: readonly string[]): string {
  const limit = 20
  const rest = files.length > limit ? ` ほか ${files.length - limit} 件` : ''
  return `${files.slice(0, limit).join(', ')}${rest}`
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

/** Orca が automation の回を終えたと記録した状態。これ以外の状態の回は、Orca がまだエージェントの完了を見届けている。 */
const FINAL_RUN_STATUSES = ['completed', 'dispatch_failed', 'skipped_precheck', 'skipped_missed', 'skipped_unavailable', 'skipped_needs_interactive_auth']

/** 終わりを待つ回の数え直しの間隔と、待つ上限（Orca が見届けを諦める 6 時間）。 */
const RUN_POLL_SECONDS = 15
const RUN_WAIT_SECONDS = 6 * 60 * 60

type AutomationRun = { id: string; automationId: string }

/**
 * path のワークツリーで動いていて、Orca がまだ終わりを記録していない automation の回。無ければ undefined。
 *
 * 回の workspaceId は `<repoId>::<ワークツリーのパス>` の形。Orca が終わりを見届ける前にワークツリーを畳むと、その回は dispatch_failed になる。
 */
export async function activeAutomationRun($: EngineInterface, path: string): Promise<AutomationRun | undefined> {
  const { ok, result } = await orcaJson($, ['automations', 'runs'])
  if (!ok) return undefined
  type Run = AutomationRun & { status?: string; workspaceId?: string | null }
  const active = ((result as { runs?: Run[] }).runs ?? []).filter(r => r.status !== undefined && !FINAL_RUN_STATUSES.includes(r.status) && (r.workspaceId ?? '').includes('::'))
  if (active.length === 0) return undefined
  const target = await realPath($, path)
  for (const r of active) {
    const runPath = (r.workspaceId ?? '').slice((r.workspaceId ?? '').indexOf('::') + 2)
    if (runPath === path || (await realPath($, runPath)) === target) return { id: r.id, automationId: r.automationId }
  }
  return undefined
}

/** Orca が run の終わりを記録するまで待つシェル。待つ上限を過ぎたら失敗で抜ける。 */
function waitRunScript(): string {
  const final = FINAL_RUN_STATUSES.join('|')
  const status = `${DETACH_CALLER.join(' ')} orca automations runs --id "$AUTOMATION" --json | jq -r --arg id "$RUN" '.result.runs[]? | select(.id == $id) | .status'`
  return `end=$(( $(date +%s) + ${RUN_WAIT_SECONDS} )); until case "$(${status})" in ${final}) true;; *) false;; esac; do [ "$(date +%s)" -lt "$end" ] || exit 1; sleep ${RUN_POLL_SECONDS}; done`
}

/**
 * 自分の会話が居るワークツリーを切り離した処理で畳み、畳めたら compose を down する。rm は呼び出し元の端末ごと orca CLI を止めるので、待つと結果を受け取れない。
 * run を渡したら、Orca がその automation の回の終わりを記録するまで待ってから畳む。
 */
async function orcaRemoveDetached($: EngineInterface, path: string, project: string, force: boolean, run?: AutomationRun): Promise<boolean> {
  const wait = run === undefined ? '' : `${waitRunScript()}; `
  const remove = `${DETACH_CALLER.join(' ')} orca worktree rm --worktree "path:$WORKTREE"${force ? ' --force' : ''} --run-hooks --json | grep -Eq "\\"ok\\": *true"`
  const down = project === '' ? '' : ' && docker compose -p "$PROJECT" down'

  return (await detach($, `${wait}${remove}${down}`, [], { WORKTREE: path, PROJECT: project, ...(run === undefined ? {} : { RUN: run.id, AUTOMATION: run.automationId }) })).ok
}

/**
 * ワークツリーを畳む。本体・未コミットの変更がある・端末が繋がっているもの・Orca がまだ終わりを記録していない automation の回のものは畳まない。ただし own の automation の回は、Orca が終わりを記録してから畳む処理を切り離して始め、畳めたとして返す。畳む前に、中で取り残されたプロセスを止める。畳めたらそのワークツリーの compose を down する。own は自分の会話が居るワークツリーで、Orca の管理下なら切り離した処理で畳んですぐ返る。force は PR をマージした後の経路だけで渡し、未コミットの変更・未追跡のファイルごと消す。
 *
 * Orca の管理下なら `orca worktree rm --run-hooks` で畳み、失敗しても git worktree remove へ切り替えない（git だと Orca のカードが残り、`--run-hooks` が無いと archive フックが飛ぶ。CLI が落ちても Orca は削除を続けており、git が同じフォルダを消すと途中で止まる）。
 */
export async function removeWorktree($: EngineInterface, path: string, main: string, live?: Set<string>, own = false, force = false): Promise<Removal> {
  if (path === main || (!force && (await hasLocalChanges($, path)))) return { removed: false, stopped: [] }
  if ((live ?? (await liveWorktreePaths($))).has(await realPath($, path))) return { removed: false, stopped: [] }

  const result = await removeChecked($, path, main, own, force)
  if (result.removed) await forgetParent($, path).catch(() => undefined)

  return result
}

/** 畳めたかと、畳む前に止めたワークツリーの中のプロセス。 */
export type Removal = { removed: boolean; stopped: StoppedProcess[] }

/** 畳んでよいと確かめたワークツリーを、中で取り残されたプロセスを止めてから、Orca の管理下なら Orca で、そうでなければ git で畳む。 */
async function removeChecked($: EngineInterface, path: string, main: string, own: boolean, force: boolean): Promise<Removal> {
  const project = await worktreeProject($, path)
  if ((await orcaJson($, ['worktree', 'show', '--worktree', `path:${path}`])).ok) {
    const run = await activeAutomationRun($, path)
    if (!own && run !== undefined) return { removed: false, stopped: [] }
    const stopped = await stopWorktreeProcesses($, path)
    if (own) return { removed: await orcaRemoveDetached($, path, project, force, run), stopped }

    return { removed: await orcaRemove($, path, project, { force }), stopped }
  }

  const stopped = await stopWorktreeProcesses($, path)
  const removed = (await git($, main, ['worktree', 'remove', ...(force ? ['--force'] : []), path])).ok
  if (removed) await downProject($, project)

  return { removed, stopped }
}
