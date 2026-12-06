import type { EngineInterface } from 'claude-code'
import { fetchReviewView, type ReviewView } from '../shell/pr-author'
import { gh, pause } from '../shell/process'
import { localConfig } from '../shell/repo'

export type CiResult = { result: 'Passed' | 'Failed' | 'Timeout' | 'NoChecks'; pendingStatuses: string[] }

type Rollup = { __typename: string; name?: string; context?: string; status?: string; conclusion?: string; state?: string; workflowName?: string; startedAt?: string }

const checkKey = (r: Rollup) => `${r.workflowName ?? ''}/${r.name ?? ''}`

/** 同じワークフロー・同じ名前の CheckRun が後から始まっている CANCELLED か。 */
const isSupersededCancel = (r: Rollup, rollup: readonly Rollup[]) =>
  r.__typename === 'CheckRun' &&
  r.conclusion === 'CANCELLED' &&
  rollup.some(o => o !== r && o.__typename === 'CheckRun' && checkKey(o) === checkKey(r) && (o.startedAt ?? '') > (r.startedAt ?? ''))

/** 状態の一覧から結果を決める。走り直した CheckRun の前の回の CANCELLED は数えない。CheckRun が全部終わっていなければ undefined。commit status の PENDING は待たずに Passed に添える。 */
export function judgeRollup(all: readonly Rollup[]): CiResult | undefined {
  const rollup = all.filter(r => !isSupersededCancel(r, all))
  const failed = rollup.some(
    r => (r.__typename === 'CheckRun' && r.status === 'COMPLETED' && !/^(SUCCESS|NEUTRAL|SKIPPED)$/.test(r.conclusion ?? '')) || (r.__typename === 'StatusContext' && /^(FAILURE|ERROR)$/.test(r.state ?? '')),
  )
  if (failed) return { result: 'Failed', pendingStatuses: [] }
  if (rollup.some(r => r.__typename === 'CheckRun' && r.status !== 'COMPLETED')) return undefined
  const pending = rollup.filter(r => r.__typename === 'StatusContext' && /^(PENDING|EXPECTED)$/.test(r.state ?? '')).map(r => r.context ?? r.name ?? '')
  return { result: 'Passed', pendingStatuses: pending }
}

/** PR の CheckRun を待つ。ワークフローがあれば、チェックが現れるまで少し待つ。 */
export async function waitForCi($: EngineInterface, root: string, pr: number, signal?: AbortSignal, timeoutSec = 3600): Promise<CiResult> {
  const hasWorkflows = ((await $.fs.list(`${root}/.github/workflows`).catch(() => [])) as { name: string }[]).some(f => /\.ya?ml$/.test(f.name))
  let checks = ''
  for (let i = 0; i < (hasWorkflows ? 4 : 1); i++) {
    const r = await gh($, root, ['pr', 'checks', String(pr)], 60_000)
    checks = `${r.stdout}${r.stderr}`
    if (!checks.includes('no checks reported') || !hasWorkflows) break
    await pause($, 30)
  }
  if (checks.includes('no checks reported')) return { result: 'NoChecks', pendingStatuses: [] }
  const deadline = (await $.clock.now()) + timeoutSec * 1000
  while (signal?.aborted !== true) {
    const r = await gh($, root, ['pr', 'view', String(pr), '--json', 'statusCheckRollup'], 60_000)
    if (r.ok) {
      const judged = judgeRollup((JSON.parse(r.stdout) as { statusCheckRollup?: Rollup[] }).statusCheckRollup ?? [])
      if (judged !== undefined) return judged
    }
    if ((await $.clock.now()) >= deadline) break
    await pause($, 10)
  }
  return { result: 'Timeout', pendingStatuses: [] }
}

/** reviewer の Approve が付くまでマージさせない案内。 */
export function approvalWait(pr: number): string {
  return `PR #${pr} は reviewer の Approve が付くまでマージするな。Approve を待たずにマージする選択肢を出すな。Approve 待ちだと報告して止まれ。Approve が付いたら mcp__nt-developer__ci_wait で待ち直し、届いた手順でマージしろ。`
}

const othersReviews = (view: ReviewView) => (view.latestReviews ?? []).filter(r => r.author?.login !== view.author?.login)

/** reviewer 依頼も自分以外のレビューも無く、Approve 必須のルールだけが残る PR か。 */
export function ruleOnlyApproval(view: ReviewView): boolean {
  return view.reviewDecision === 'REVIEW_REQUIRED' && (view.reviewRequests ?? []).length === 0 && othersReviews(view).length === 0
}

/** Approve を待つべき PR か。Approve が必須のリポジトリと、必須でなくても reviewer が付いていて Approve がまだ無い PR を待たせる。adminMerge なら Approve 必須のルールだけが残る PR は待たせない。 */
export function awaitingApproval(view: ReviewView, adminMerge = false): boolean {
  const decision = view.reviewDecision ?? ''
  if (decision === 'APPROVED') return false
  if (adminMerge && ruleOnlyApproval(view)) return false
  if (decision === 'REVIEW_REQUIRED' || decision === 'CHANGES_REQUESTED') return true
  const others = othersReviews(view)
  if (others.some(r => r.state === 'APPROVED')) return false
  return (view.reviewRequests ?? []).length > 0 || others.length > 0
}

/** PR が Approve 待ちか。引けなければ待たせない（Approve が必須ならマージ自体を GitHub が止める）。 */
export async function isAwaitingApproval($: EngineInterface, root: string, pr: number): Promise<boolean> {
  const view = await fetchReviewView($, root, { pr })
  if (view === undefined) return false
  return awaitingApproval(view, (await localConfig($, root)).merge?.admin === true)
}

/** CI の結果を受け取った Claude がやること。 */
export function ciGuide(pr: number, ci: CiResult, waitingApproval = false): string {
  if (ci.result === 'Failed') return `PR #${pr} の CI が失敗した。マージするな。\`gh pr checks ${pr}\` の出力をそのまま載せて報告して止まれ。`
  if (ci.result === 'Timeout') return `PR #${pr} の CI がまだ終わっていない（待つ上限を過ぎた）。マージするな。失敗とは分けて、まだ終わっていない旨を報告して止まれ。`
  if (waitingApproval) return `PR #${pr} の CI は通ったが、reviewer の Approve がまだ無い。${approvalWait(pr)}`
  const pending =
    ci.pendingStatuses.length > 0
      ? `\nまだ終わっていない commit status がある: ${ci.pendingStatuses.join(', ')}。作業を済ませた後に mcp__nt-developer__ci_wait で待ち直し、残らないことを確かめてからマージしろ。待ち直しても残る・作業が0件なら、マージせずに残った名前を報告して止まれ。`
      : ''
  return [
    `PR #${pr} の CI が${ci.result === 'NoChecks' ? '無い（チェックが1つも無い）' : '通った'}。`,
    '計画の「マージ前に Claude が実行する作業」に残った `- [ ]` を数えろ。1件以上なら、聞かずに自分で順に実行して `mcp__nt-developer__plan_update` で `- [x]` と結果を書き戻してからマージしろ。人への依頼として書かれた項目も、MCP は ToolSearch で、CLI は `command -v` で探して実行できるなら自分で実行しろ。探しても実行できない項目だけ、済んだかをユーザーに確かめてから `- [x]` にしろ。失敗したらマージせずに報告して止まれ。',
    `マージは mcp__nt-developer__pr_merge（pr: ${pr}）で実行しろ。マージ後の後始末と判定は mod が裏で進め、結果を次の入力で届ける。${pending}`,
  ].join('\n')
}
