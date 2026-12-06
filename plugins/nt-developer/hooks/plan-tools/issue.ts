import type { EngineInterface } from 'claude-code'
import { guardedGraphql } from '../shell/issue-status'
import { estimateLabels } from '../shell/labels'
import { gh, run } from '../shell/process'
import { worktreeRoot } from '../shell/repo'

const DECIDED_FIELDS = ['Priority', 'Effort', 'Start date', 'Target date'] as const

type FieldDef = { id: number; name: string; data_type: string; options?: { name: string }[] }

export type IssueSetupInput = { number: number; paths?: string[]; type?: string; fields?: Record<string, string>; relates_to?: number[] }

const RELATES_TO = 'mutation($issue: ID!, $related: ID!) { addRelatesTo(input: {issueId: $issue, relatedIssueId: $related}) { clientMutationId } }'

async function api($: EngineInterface, root: string, args: readonly string[], stdin?: string): Promise<{ ok: boolean; stdout: string }> {
  if (stdin === undefined) return gh($, root, ['api', ...args], 30_000)
  try {
    const r = await $.process.run(['gh', 'api', ...args, '--input', '-'], { cwd: root, stdin, timeoutMs: 30_000 })
    return { ok: r.exitCode === 0, stdout: r.stdout }
  } catch {
    return { ok: false, stdout: '' }
  }
}

/**
 * 一覧を返す API を呼び、失敗か配列以外なら undefined を返す。持ち主が個人アカウントだと /orgs/ 配下は 404 のエラー本文を stdout に出す。
 */
async function list<T>($: EngineInterface, root: string, args: readonly string[]): Promise<T[] | undefined> {
  const r = await api($, root, args)
  if (!r.ok) return undefined
  const parsed: unknown = JSON.parse(r.stdout || '[]')
  return Array.isArray(parsed) ? (parsed as T[]) : undefined
}

/**
 * Issue の空の assignee・label・Start date を埋め、type・fields・relates_to が渡されていれば設定し、まだ決まっていない Type とフィールドを返す。付いている値は変えない。
 */
/** gripe のワークツリーなら、Issue に gripe の label を付け、Orca のカードを Issue に揃える。 */
async function markGripe($: EngineInterface, root: string, n: string): Promise<string[]> {
  const worktree = (await worktreeRoot($, root)) ?? ''
  if (!(worktree.split('/').pop() ?? '').startsWith('gripe-')) return []
  const marked: string[] = []
  if ((await gh($, root, ['issue', 'edit', n, '--add-label', 'gripe'], 30_000)).ok) marked.push('label: gripe')
  const card = await run($, ['orca', 'worktree', 'set', '--worktree', `path:${worktree}`, '--issue', n, '--display-name', `issue-${n}`, '--json'], { timeoutMs: 20_000 })
  if (card.ok) marked.push(`Orca のカード: issue-${n}`)

  return marked
}

export async function setupIssue($: EngineInterface, root: string, input: IssueSetupInput): Promise<string> {
  const n = String(input.number)
  const repo = (await gh($, root, ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], 30_000)).stdout.trim()
  if (repo === '') return 'リポジトリを特定できなかった'
  const org = repo.split('/')[0] ?? ''
  const view = await gh($, root, ['issue', 'view', n, '--json', 'labels,assignees,issueType'], 30_000)
  if (!view.ok) return `Issue #${n} が見つからない`
  const current = JSON.parse(view.stdout) as { labels: unknown[]; assignees: unknown[]; issueType?: { name?: string } | null }
  const filled: string[] = []
  if (current.assignees.length === 0 && (await gh($, root, ['issue', 'edit', n, '--add-assignee', '@me'], 30_000)).ok) filled.push('assignee: @me')
  if (current.labels.length === 0 && (input.paths ?? []).length > 0) {
    for (const label of await estimateLabels($, root, input.paths ?? [])) {
      if ((await gh($, root, ['issue', 'edit', n, '--add-label', label], 30_000)).ok) filled.push(`label: ${label}`)
    }
  }
  const typeSet = input.type !== undefined && (await gh($, root, ['issue', 'edit', n, '--type', input.type], 30_000)).ok
  if (typeSet) filled.push(`Type: ${input.type}`)

  const defs = (await list<FieldDef>($, root, [`/orgs/${org}/issue-fields`])) ?? []
  const values = await list<{ issue_field_name: string }>($, root, [`repos/${repo}/issues/${n}/issue-field-values`])
  const setValues: { field_id: number; value: string }[] = []
  const today = new Date((await $.clock.now()) + 9 * 3600_000).toISOString().slice(0, 10)
  const unknown: string[] = []
  const wanted = { ...(values === undefined || values.some(v => v.issue_field_name === 'Start date') ? {} : { 'Start date': today }), ...(input.fields ?? {}) }
  for (const [name, value] of Object.entries(wanted)) {
    const def = defs.find(d => d.name === name)
    if (def === undefined) unknown.push(name)
    else setValues.push({ field_id: def.id, value })
  }
  if (setValues.length > 0 && (await api($, root, ['--method', 'POST', `/repos/${repo}/issues/${n}/issue-field-values`], JSON.stringify({ issue_field_values: setValues }))).ok) {
    filled.push(...Object.entries(wanted).filter(([name]) => !unknown.includes(name)).map(([name, value]) => `${name}: ${value}`))
  }

  filled.push(...(await addRelatesTo($, root, n, input.relates_to ?? [])))
  filled.push(...(await markGripe($, root, n)))

  const decided = new Set([...(values ?? []).map(v => v.issue_field_name), ...Object.keys(wanted)])
  const toDecide = defs.filter(d => (DECIDED_FIELDS as readonly string[]).includes(d.name) && !decided.has(d.name))
  const types = (await list<string>($, root, [`/orgs/${org}/issue-types`, '--jq', '[.[].name]'])) ?? []
  const type = typeSet ? input.type : current.issueType?.name
  return [
    `埋めた: ${filled.length > 0 ? filled.join('、') : 'なし'}`,
    ...(unknown.length > 0 && defs.length > 0 ? [`組織に無いフィールド: ${unknown.join('、')}`] : []),
    typeLine(type, types),
    fieldLine(defs, values === undefined, toDecide),
  ].join('\n')
}

/**
 * Issue と related の各 Issue に Relates to を張り、張れたものを返す。
 */
async function addRelatesTo($: EngineInterface, root: string, n: string, related: readonly number[]): Promise<string[]> {
  if (related.length === 0) return []
  const issueId = (await gh($, root, ['issue', 'view', n, '--json', 'id', '--jq', '.id'], 30_000)).stdout.trim()
  if (issueId === '') return []
  const added: string[] = []
  for (const other of related) {
    const relatedId = (await gh($, root, ['issue', 'view', String(other), '--json', 'id', '--jq', '.id'], 30_000)).stdout.trim()
    if (relatedId === '') continue
    const linked = await guardedGraphql($, root, RELATES_TO, { issue: issueId, related: relatedId })
    if (linked?.ok === true) added.push(`Relates to: #${other}`)
  }
  return added
}

function typeLine(type: string | undefined, types: string[]): string {
  if (type) return `Type: ${type}`
  if (types.length === 0) return 'Type: 設定できない（持ち主が組織でないか、組織に Issue Type が無い）'
  return `Type: 未設定（選択肢: ${types.join(' / ')}）。Bug は動くはずの機能が動かない、Feature は無かった機能を足す、Task はそれ以外。迷ったら Task`
}

const FIELD_RULES: Record<string, string> = {
  Priority: 'High は外部由来の期限か本番ユーザーに影響が出ている不具合、Medium は期限は無いが実施が決まった改善、Low はやるかを決める調査。Urgent は付けるな',
  Effort: 'High は複数のプラグイン・領域にまたがる（触るファイルか実装ステップが5つ以上）、Medium は2〜4、Low は1ファイル',
  'Target date': '推測するな。外部由来の期限があればその日、リポジトリが一気通貫の運用を明記していれば当日、どちらも無ければ空のまま。聞くな',
}

function fieldLine(defs: FieldDef[], valuesUnread: boolean, toDecide: FieldDef[]): string {
  if (defs.length === 0) return 'フィールド: 設定できない（持ち主が組織でないか、組織にフィールドが無い）'
  if (valuesUnread) return 'フィールド: Issue に付いている値を読めなかったので Start date を埋めていない。まだ決まっていないものは判断できない'
  if (toDecide.length === 0) return 'フィールドは全部決まっている'
  return [
    `まだ決まっていないフィールド: ${toDecide.map(d => `${d.name}${(d.options ?? []).length > 0 ? `（${(d.options ?? []).map(o => o.name).join(' / ')}）` : '（YYYY-MM-DD）'}`).join('、')}`,
    ...toDecide.filter(d => FIELD_RULES[d.name] !== undefined).map(d => `- ${d.name}: ${FIELD_RULES[d.name]}`),
  ].join('\n')
}
