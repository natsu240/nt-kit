import type { EngineInterface } from 'claude-code'
import { bashDenial } from '../guard-bash/register'
import { shellQuote } from './command'
import { gh, type RunResult } from './process'
import { originOwnerRepo } from './repo'

/**
 * GraphQL の mutation を、実行する argv から組んだコマンドで Bash と同じ検査に当ててから実行する。止められたら undefined を返す。
 *
 * mod の gh には Bash の検査が効かないので、検査する文字列と実行する argv を同じ値から作る。
 */
export async function guardedGraphql($: EngineInterface, root: string, query: string, vars: Record<string, string>): Promise<RunResult | undefined> {
  const args = ['api', 'graphql', '-f', `query=${query}`, ...Object.entries(vars).flatMap(([k, v]) => ['-f', `${k}=${v}`])]
  if ((await bashDenial($, { command: `gh ${args.map(a => (/^[A-Za-z0-9@:/._=-]+$/.test(a) ? a : shellQuote(a))).join(' ')}` })) !== undefined) return undefined
  return gh($, root, args, 30_000)
}

/** 計画を書いた・実装を始めた・PR を作った、の段階。 */
export type IssueStage = 'planned' | 'started' | 'review'

export type IssueStatus = { id: string; name: string; category: { key: string } }

/** 開いている状態の category の並び。状態の名前はリポジトリごとに変えられるので、category と並びで選ぶ。 */
const OPEN_CATEGORIES = ['backlog', 'planned', 'started'] as const

const QUERY =
  'query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { planningStatuses(first: 50) { nodes { id name category { key } } } issue(number: $number) { id status { id } } } }'
const MUTATION = 'mutation($issue: ID!, $status: ID!) { setIssueStatus(input: {issueId: $issue, statusId: $status}) { clientMutationId } }'

type StatusQuery = { data?: { repository?: { planningStatuses?: { nodes?: IssueStatus[] }; issue?: { id: string; status: { id: string } | null } | null } } }

function parseQuery(stdout: string): StatusQuery | undefined {
  try {
    return JSON.parse(stdout) as StatusQuery
  } catch {
    return undefined
  }
}

/** 段階に当たる状態。review は started の2つ目で、started が1つしか無ければ無い。 */
function stageStatus(statuses: readonly IssueStatus[], stage: IssueStage): IssueStatus | undefined {
  if (stage === 'planned') return statuses.find(s => s.category.key === 'planned')
  const started = statuses.filter(s => s.category.key === 'started')
  return stage === 'started' ? started[0] : started[1]
}

/** 今の状態より先なら、進める先の状態を返す。閉じた状態からは進めない。 */
export function nextStatus(statuses: readonly IssueStatus[], currentId: string | undefined, stage: IssueStage): IssueStatus | undefined {
  const order = OPEN_CATEGORIES.flatMap(key => statuses.filter(s => s.category.key === key))
  const target = stageStatus(statuses, stage)
  if (target === undefined) return undefined
  const current = currentId === undefined ? -1 : order.findIndex(s => s.id === currentId)
  if (currentId !== undefined && current === -1) return undefined
  return order.indexOf(target) > current ? target : undefined
}

/**
 * Issue の状態を、今より先なら段階の状態へ進め、進めた状態の名前を返す。状態を使っていないリポジトリと失敗は何もしない。
 */
export async function advanceIssueStatus($: EngineInterface, root: string, issue: number, stage: IssueStage): Promise<string | undefined> {
  const [owner, name] = ((await originOwnerRepo($, root)) ?? '').split('/')
  if (!owner || !name) return undefined
  const read = await gh($, root, ['api', 'graphql', '-f', `query=${QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${issue}`], 30_000)
  if (!read.ok) return undefined
  const repository = parseQuery(read.stdout)?.data?.repository
  const statuses = repository?.planningStatuses?.nodes ?? []
  const target = repository?.issue
  if (statuses.length === 0 || target == null) return undefined
  const next = nextStatus(statuses, target.status?.id, stage)
  if (next === undefined) return undefined
  const set = await guardedGraphql($, root, MUTATION, { issue: target.id, status: next.id })
  return set?.ok === true ? next.name : undefined
}
