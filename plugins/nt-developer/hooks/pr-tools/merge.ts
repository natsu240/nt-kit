import type { EngineInterface } from 'claude-code'
import { closeLinkedIssues } from '../after-merge/cleanup'
import { judgeAfterMerge, NOTICE_HEAD } from '../after-merge/judge'
import { syncAfterMerge } from '../after-merge/sync'
import { bashDenial } from '../guard-bash/register'
import { isRemoteBranchGone } from '../shell/orca'
import { fetchReviewView } from '../shell/pr-author'
import { gh } from '../shell/process'
import { localConfig, matchesDeletePatterns } from '../shell/repo'
import { ruleOnlyApproval } from './ci'

export type MergeInput = { pr?: number; delete_branch?: boolean }

/** PR の state（`MERGED`・`OPEN` 等）。問い合わせに失敗したら undefined。 */
export async function prState($: EngineInterface, cwd: string, pr: number, repo?: string): Promise<string | undefined> {
  const view = await gh($, cwd, ['pr', 'view', String(pr), ...(repo === undefined ? [] : ['-R', repo]), '--json', 'state', '-q', '.state'], 30_000)
  return view.ok ? view.stdout.trim() || undefined : undefined
}

/** マージの後の、時間のかかる後始末と判定。 */
async function cleanUpAfterMerge($: EngineInterface, cwd: string, pr: number, deleteBranch: boolean, viaPrompt: boolean, headIssue: number | undefined): Promise<string> {
  const notes = [...(await syncAfterMerge($, cwd, pr, deleteBranch)), await closeLinkedIssues($, cwd, pr, undefined, headIssue)]
  const judged = await judgeAfterMerge($, cwd, pr, viaPrompt)
  return [...notes.filter((n): n is string => n !== undefined), judged].join('\n')
}

/** マージした PR の後始末を裏で進めて次の入力で届ける（無人実行は届け先が無いので待ってから返す）。headIssue はマージ前に引いた head のブランチの Issue。Claude に届ける文を返す。 */
export async function startAfterMerge($: EngineInterface, cwd: string, pr: number, deleteBranch: boolean, headIssue: number | undefined): Promise<string> {
  if (await $.env.get('NT_UNATTENDED')) return cleanUpAfterMerge($, cwd, pr, deleteBranch, false, headIssue)
  $.clock.after(0, async () => {
    const text = await cleanUpAfterMerge($, cwd, pr, deleteBranch, true, headIssue)
    await $.prompt.submit({ text: `${NOTICE_HEAD}\n${text}` })
  })
  return `PR #${pr} をマージした。後始末と、deploy-watch を起動するか畳むかの判定を裏で始めた。結果は次の入力で届くので、待て。`
}

/** マージコミット方式でマージする `gh pr merge`。merge.admin の条件を満たせば `--admin` を付ける。 */
export async function mergeCommand($: EngineInterface, root: string, pr: number, deleteBranch: boolean): Promise<string> {
  const admin = await adminMergeable($, root, pr)
  return ['gh', 'pr', 'merge', String(pr), '--merge', ...(deleteBranch ? ['--delete-branch'] : []), ...(admin ? ['--admin'] : [])].join(' ')
}

/** gh pr merge を流した後、マージ済みならリモートブランチの掃除と後始末を始め、知らせる文を返す。マージキューを使う base では gh が成功しても PR はまだマージされていないので、state を確かめる。 */
export async function finishMerge($: EngineInterface, root: string, pr: number, deleteBranch: boolean, agentId: string | undefined, headIssue: number | undefined): Promise<string> {
  if ((await prState($, root, pr)) !== 'MERGED') {
    return `PR #${pr} はまだマージされていない（マージキューに積まれたか、自動マージが予約された）。後始末はしていない。マージされたことを確かめてから、報告して止まれ。`
  }
  const deleted = await deleteMergedHead($, root, pr, agentId)
  const message = await startAfterMerge($, root, pr, deleteBranch, headIssue)
  return [deleted, message].filter(Boolean).join('\n')
}

/**
 * 作業中のリポジトリの PR を、Bash の `gh pr merge` として流してマージする。止められた・マージできなかったなら ok を false にする。
 *
 * 他のプラグインの Bash の hook も当たるよう `$.tool.call` で流す。書き換えと後始末は after-merge の Bash の hook がやる。
 */
export async function mergePr($: EngineInterface, input: MergeInput): Promise<{ ok: boolean; message: string }> {
  const pr = Number(input.pr)
  if (!Number.isInteger(pr) || pr <= 0) return { ok: false, message: 'pr に PR 番号を渡せ' }
  const command = `gh pr merge ${pr} --merge${input.delete_branch ? ' --delete-branch' : ''}`
  const r = await $.tool.call({ tool: 'Bash', command, description: `PR #${pr} をマージする` } as never)
  if (r.deny !== undefined) return { ok: false, message: r.deny }
  const output = r.text ?? (r.result as { stdout?: string } | undefined)?.stdout ?? ''
  const message = [output, ...(r.context ?? [])].filter(t => t !== '').join('\n')
  if (r.isError === true) return { ok: false, message: `PR #${pr} をマージできなかった:\n${message}` }
  return { ok: true, message }
}

/** 本体の `claude.local.json` の `merge.admin` が true で、Approve 必須のルールだけが残る PR か。 */
async function adminMergeable($: EngineInterface, root: string, pr: number): Promise<boolean> {
  if ((await localConfig($, root)).merge?.admin !== true) return false
  const view = await fetchReviewView($, root, { pr })
  return view !== undefined && ruleOnlyApproval(view)
}

type HeadView = { headRefName?: string; headRepository?: { name?: string }; headRepositoryOwner?: { login?: string }; isCrossRepository?: boolean }

/** マージした PR の head が本体の `claude.local.json` の `branchCleanup.deletePatterns` に当たり、origin に残っていればリモートだけ消す。fork から出した PR は消さない。知らせる文を返す。 */
async function deleteMergedHead($: EngineInterface, root: string, pr: number, agentId: string | undefined): Promise<string | undefined> {
  const patterns = (await localConfig($, root)).branchCleanup?.deletePatterns ?? []
  if (patterns.length === 0) return undefined
  const unknown = `⚠️ PR #${pr} の head ブランチを確かめられず、リモートブランチを消していません。手動で確認してください。`
  const view = await gh($, root, ['pr', 'view', String(pr), '--json', 'headRefName,headRepository,headRepositoryOwner,isCrossRepository'], 30_000)
  if (!view.ok) return unknown
  let head: HeadView
  try {
    head = JSON.parse(view.stdout) as HeadView
  } catch {
    return unknown
  }
  const branch = head.headRefName ?? ''
  const repo = head.headRepositoryOwner?.login && head.headRepository?.name ? `${head.headRepositoryOwner.login}/${head.headRepository.name}` : undefined
  if (branch === '' || repo === undefined) return unknown
  if (head.isCrossRepository === true || !matchesDeletePatterns(patterns, branch)) return undefined
  if (await isRemoteBranchGone($, root, branch)) return undefined
  const args = ['api', '-X', 'DELETE', `repos/${repo}/git/refs/heads/${branch}`]
  const denied = await bashDenial($, { command: `gh ${args.join(' ')}`, ...(agentId === undefined ? {} : { agentId }) })
  if (denied !== undefined) return `⚠️ リモートブランチ ${branch} の削除を止めた:\n${denied}`
  if ((await gh($, root, args, 30_000)).ok) return `🧹 マージ済みのリモートブランチ ${branch} を消しました`
  return `⚠️ リモートブランチ ${branch} を消せませんでした。手動で確認してください。`
}
