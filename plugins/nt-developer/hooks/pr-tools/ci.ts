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

const PR_EVENT = /^["']?pull_request(_target)?["']?$/
const ON_KEY = /^["']?on["']?\s*:\s*/

/** workflow の `on` に pull_request / pull_request_target があるか。`on` の文字列・配列・マップの3形を読む。 */
export function triggersOnPullRequest(yaml: string): boolean {
  const lines = yaml.split('\n').map(l => l.replace(/(^|\s)#.*$/, ''))
  const at = lines.findIndex(l => ON_KEY.test(l))
  if (at < 0) return false
  const inline = (lines[at] ?? '').replace(ON_KEY, '').trim()
  if (inline !== '') return inline.replace(/[[\]{}]/g, '').split(',').some(t => PR_EVENT.test((t.split(':')[0] ?? '').trim()))
  let indent: number | undefined
  for (const line of lines.slice(at + 1)) {
    if (line.trim() === '') continue
    const depth = line.length - line.trimStart().length
    if (depth === 0) break
    indent ??= depth
    if (depth === indent && PR_EVENT.test((line.trim().replace(/^-\s*/, '').split(':')[0] ?? '').trim())) return true
  }
  return false
}

/** リポジトリに PR で動く workflow があるか。 */
async function hasPrWorkflows($: EngineInterface, root: string): Promise<boolean> {
  const dir = `${root}/.github/workflows`
  const files = ((await $.fs.list(dir).catch(() => [])) as { name: string }[]).filter(f => /\.ya?ml$/.test(f.name))
  for (const f of files) if (triggersOnPullRequest(await $.fs.read(`${dir}/${f.name}`).catch(() => ''))) return true
  return false
}

type BranchRule = { type?: string }
type BranchProtection = { protection?: { required_status_checks?: { contexts?: string[]; checks?: unknown[] } } }

/** base ブランチに必須のチェック（ruleset・旧来のブランチ保護）があるか。引けなければ undefined。 */
async function requiresChecks($: EngineInterface, root: string, base: string): Promise<boolean | undefined> {
  const rules = await gh($, root, ['api', `repos/{owner}/{repo}/rules/branches/${base}`], 60_000)
  const branch = await gh($, root, ['api', `repos/{owner}/{repo}/branches/${base}`], 60_000)
  if (!rules.ok || !branch.ok) return undefined

  try {
    if ((JSON.parse(rules.stdout) as BranchRule[]).some(r => r.type === 'required_status_checks')) return true
    const required = (JSON.parse(branch.stdout) as BranchProtection).protection?.required_status_checks

    return (required?.contexts ?? []).length > 0 || (required?.checks ?? []).length > 0
  } catch {
    return undefined
  }
}

/** PR に CI が無いと言い切れるか。PR で動く workflow・base の必須チェック・今付いているチェックのどれも無いときだけ true にし、どれかを引けなければ false にする。 */
export async function hasNoCi($: EngineInterface, root: string, pr: number): Promise<boolean> {
  if (await hasPrWorkflows($, root)) return false
  const base = await gh($, root, ['pr', 'view', String(pr), '--json', 'baseRefName', '-q', '.baseRefName'], 60_000)
  if (!base.ok || base.stdout.trim() === '') return false
  if ((await requiresChecks($, root, base.stdout.trim())) !== false) return false
  const checks = await gh($, root, ['pr', 'checks', String(pr)], 60_000)

  return `${checks.stdout}${checks.stderr}`.includes('no checks reported')
}

/** PR の CheckRun を待つ。PR で動く workflow があれば、チェックが現れるまで少し待つ。 */
export async function waitForCi($: EngineInterface, root: string, pr: number, signal?: AbortSignal, timeoutSec = 3600): Promise<CiResult> {
  const hasWorkflows = await hasPrWorkflows($, root)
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

/** Approve を待つべき PR か。GitHub が Approve を必須とする PR と、作成者以外の人の最新のレビューが変更を求めている PR を待たせる。レビュー依頼が付いているだけでは待たせない（CODEOWNERS が自動で付けるため）。adminMerge なら Approve 必須のルールだけが残る PR は待たせない。 */
export function awaitingApproval(view: ReviewView, adminMerge = false): boolean {
  const decision = view.reviewDecision ?? ''
  if (decision === 'APPROVED') return false
  if (adminMerge && ruleOnlyApproval(view)) return false
  if (decision === 'REVIEW_REQUIRED' || decision === 'CHANGES_REQUESTED') return true
  return othersReviews(view).some(r => r.state === 'CHANGES_REQUESTED')
}

/** PR が Approve 待ちか。引けなければ待たせない（Approve が必須ならマージ自体を GitHub が止める）。 */
export async function isAwaitingApproval($: EngineInterface, root: string, pr: number): Promise<boolean> {
  const view = await fetchReviewView($, root, { pr })
  if (view === undefined) return false
  return awaitingApproval(view, (await localConfig($, root)).merge?.admin === true)
}

/** CI の結果を受け取った Claude がやること。 */
export function ciGuide(pr: number, ci: CiResult, waitingApproval = false): string {
  if (ci.result === 'Failed') return `PR #${pr} の CI が失敗した。マージするな。失敗したジョブのログを \`gh run view <run id> --log-failed\` で読み、この PR の変更が原因なら直して push し、mcp__nt-developer__ci_wait で待ち直せ。原因がこの PR の外（CI の基盤の障害・base 側の変更）なら、\`gh pr checks ${pr}\` の出力をそのまま載せて報告して止まれ。`
  if (ci.result === 'Timeout') return `PR #${pr} の CI がまだ終わっていない（待つ上限を過ぎた）。マージするな。mcp__nt-developer__ci_wait で待ち直せ。待ち直しても終わらなければ、失敗とは分けて、まだ終わっていない旨を報告して止まれ。`
  if (waitingApproval) return `PR #${pr} の CI は通ったが、reviewer の Approve がまだ無い。${approvalWait(pr)}`
  const pending =
    ci.pendingStatuses.length > 0
      ? `\nまだ終わっていない commit status がある: ${ci.pendingStatuses.join(', ')}。作業を済ませた後に mcp__nt-developer__ci_wait で待ち直し、残らないことを確かめてからマージしろ。待ち直しても残る・作業が0件なら、マージせずに残った名前を報告して止まれ。`
      : ''
  return [
    ci.result === 'NoChecks'
      ? `PR #${pr} には GitHub 上のチェックが1つも無い。手元の git hook（pre-commit・pre-push など）か、リポジトリの決まりにある検査が通っていれば、それをこの PR の検査結果として扱え。`
      : `PR #${pr} の CI が通った。`,
    'PR の本文の「動作確認内容」に書いた確認が済んでいなければ、聞かずに自分で実行して結果を本文に書いてからマージしろ。失敗したらマージせずに直して push し、mcp__nt-developer__ci_wait で待ち直せ。Draft なら gh pr ready で Ready にしてからマージしろ。',
    `マージは Bash の \`gh pr merge ${pr} --merge\` で実行しろ。マージ後の後始末と判定は mod が裏で進め、結果を次の入力で届ける。${pending}`,
  ].join('\n')
}
