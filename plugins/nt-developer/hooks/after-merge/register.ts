import type { EngineInterface, Register, ToolCallResult } from 'claude-code'
import { bashDenial } from '../guard-bash/register'
import { finishMerge, mergeCommand, prState, startAfterMerge } from '../pr-tools/merge'
import { atCommandHead, GIT_SUB, mergeCalls, type PrTarget, singleGhPrMerge, SP } from '../shell/command'
import { stripQuoted } from '../shell/strip'
import { prHeadIssue, pruneStaleBranches } from './cleanup'
import { reserveFold } from './judge'
import { denied } from '../otel/denials'
import { toast } from '../shell/chat-ui'

const WORKTREE_FOLD = 'mcp__nt-developer__worktree_fold'
const GIT_SYNC = atCommandHead(`${GIT_SUB}(fetch|pull)(${SP}|$)`)

type MergeTarget = PrTarget & { pr: number }
type OpenTarget = MergeTarget & { headIssue: number | undefined }

/** 結果に知らせを足し、画面にも出す。 */
function withNote($: EngineInterface, result: ToolCallResult, note: string | undefined): ToolCallResult {
  if (note === undefined || result.deny !== undefined) return result
  void toast($, note.split('\n')[0] ?? note)
  return { ...result, context: [...(result.context ?? []), note] }
}

/** マージになる呼び出しのうち、番号まで特定できた PR。 */
function mergeTargets(command: string, stripped: string): MergeTarget[] {
  return mergeCalls(command, stripped).flatMap(c => (c.kind === 'pr' && c.target.pr !== undefined ? [{ ...c.target, pr: c.target.pr }] : []))
}

/** マージする PR のうち、まだマージされていないと確かめられたものと、その head のブランチの Issue。問い合わせに失敗した PR は、前からマージ済みの PR の後始末を繰り返さないよう外す。 */
async function unmergedTargets($: EngineInterface, cwd: string, targets: readonly MergeTarget[]): Promise<OpenTarget[]> {
  const open: OpenTarget[] = []
  for (const t of targets) {
    const state = await prState($, cwd, t.pr, t.repo)
    if (state === undefined || state === 'MERGED') continue
    open.push({ ...t, headIssue: t.repo === undefined ? await prHeadIssue($, cwd, t.pr) : undefined })
  }
  return open
}

/** 流す前は未マージで、流した後にマージ済みになった PR の後始末を始め、知らせる文を返す。 */
async function followMerges($: EngineInterface, cwd: string, open: readonly OpenTarget[], stripped: string): Promise<string | undefined> {
  const deleteBranch = /(^|[ \t])(--delete-branch|-d)([ \t]|$)/m.test(stripped)
  const notes: string[] = []
  for (const t of open) if ((await prState($, cwd, t.pr, t.repo)) === 'MERGED') notes.push(await startAfterMerge($, cwd, t.pr, deleteBranch, t.headIssue))
  return notes.length === 0 ? undefined : notes.join('\n')
}

export async function startWorktreeFold($: EngineInterface): Promise<void> {
  await $.tool.register({
    name: WORKTREE_FOLD.split('__').at(-1) ?? WORKTREE_FOLD,
    description: '今のワークツリーを、このターンの終わりに畳む予約をする。本体・未コミットの変更があるときは予約せず理由を返す。自分のワークツリーは orca worktree rm で消さず、これを最後に呼べ。',
    inputSchema: { type: 'object', properties: {} },
  })
}

/** Bash の PR の作成・マージ・fetch に続く後始末をする。単独の gh pr merge はマージコミット方式（と merge.admin の --admin）に書き換えて後ろの hook へ回す。 */
export const register: Register = on => {
  on('tool.call', { tool: WORKTREE_FOLD }, async $ => ({ result: await reserveFold($, await $.session.cwd()) }))
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)
    const stripped = stripQuoted(e.command)
    const cwd = await $.session.cwd()

    const single = singleGhPrMerge(stripped)
    if (single !== undefined) {
      const command = await mergeCommand($, cwd, single.pr, single.deleteBranch)
      // 前にある Bash の検査は書き換える前のコマンドしか見ていない。
      const denial = command === e.command ? undefined : await bashDenial($, { command })
      if (denial !== undefined) return denied($, e, 'after-merge', denial)
      const headIssue = await prHeadIssue($, cwd, single.pr)
      const result = await next({ ...e, command })
      if (result.deny !== undefined || result.isError === true) return result
      return withNote($, result, await finishMerge($, cwd, single.pr, single.deleteBranch, undefined, headIssue))
    }
    const targets = mergeTargets(e.command, stripped)
    if (targets.length > 0) {
      // 他のコマンドと繋がったマージは、終了コード・出力では成否が分からないので、流す前後の PR の状態で決める。
      const open = await unmergedTargets($, cwd, targets)
      const result = await next(e)
      return result.deny === undefined ? withNote($, result, await followMerges($, cwd, open, stripped)) : result
    }

    const result = await next(e)
    if (result.deny !== undefined || result.isError === true) return result
    if (GIT_SYNC.test(stripped)) {
      $.clock.after(0, async () => {
        const pruned = await pruneStaleBranches($, cwd)
        if (pruned !== undefined) void toast($, pruned)
      })
    }
    return result
  }).catch(($, e, next) => next(e))
}
