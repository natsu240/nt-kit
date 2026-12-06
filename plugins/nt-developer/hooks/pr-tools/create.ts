import type { EngineInterface } from 'claude-code'
import { bashDenial } from '../guard-bash/register'
import { unreferencedAttachments, unreferencedMessage } from '../shell/attach'
import { shellQuote } from '../shell/command'
import { announceFixes } from '../shell/fixes'
import { advanceIssueStatus } from '../shell/issue-status'
import { addPeriods } from '../shell/period'
import { gh, git, pause } from '../shell/process'
import { planSectionText } from '../shell/plan-section'
import { issueOf, readPlan, worktreeRoot } from '../shell/repo'

export type CreateInput = {
  title?: string
  body?: string
  base?: string
  head?: string
  draft?: boolean
  labels?: string[]
  /** '<パス>#<説明>'。本文の ![説明](<パス>) と同じパスにする。 */
  attach?: string[]
  /** PR の Development 欄へ紐付ける Issue の番号。 */
  issues?: number[]
  /** タイトルに無ければ先頭に `[<ID>] ` を付ける。 */
  linear_id?: string
}

/** linear_id がタイトルに無ければ、先頭に `[<ID>] ` を付ける。 */
export function titleWithLinearId(title: string, linearId: string | undefined): string {
  return !linearId || title.toUpperCase().includes(linearId.toUpperCase()) ? title : `[${linearId}] ${title}`
}

const LINK_ATTEMPTS = 3
const LINK_RETRY_SECONDS = 3

/** PR・Issue の node ID と、取れなかったときの理由。 */
async function nodeId($: EngineInterface, root: string, kind: 'pr' | 'issue', n: number): Promise<{ id: string; reason: string }> {
  const r = await gh($, root, [kind, 'view', String(n), '--json', 'id', '-q', '.id'], 30_000)
  return { id: r.stdout.trim(), reason: `${kind === 'pr' ? 'PR' : 'Issue'} の ID を取れなかった: ${r.stderr.trim() || `終了コード ${r.exitCode}`}` }
}

/** Issue を PR の Development 欄へ1件紐付ける。失敗したら間を空けてやり直し、最後まで失敗したら理由を返す。 */
async function linkIssue($: EngineInterface, root: string, pr: number, n: number): Promise<string | undefined> {
  const mutation = 'mutation($issue: ID!, $pr: ID!) { addCloseIssueReferences(input: {issueId: $issue, pullRequestIds: [$pr]}) { clientMutationId } }'
  let reason = ''
  for (let attempt = 1; attempt <= LINK_ATTEMPTS; attempt++) {
    if (attempt > 1) await pause($, LINK_RETRY_SECONDS)
    const prId = await nodeId($, root, 'pr', pr)
    const issueId = await nodeId($, root, 'issue', n)
    if (prId.id === '' || issueId.id === '') {
      reason = prId.id === '' ? prId.reason : issueId.reason
      continue
    }
    const r = await gh($, root, ['api', 'graphql', '-f', `query=${mutation}`, '-f', `issue=${issueId.id}`, '-f', `pr=${prId.id}`], 30_000)
    if (r.ok) return undefined
    reason = r.stderr.trim() || `終了コード ${r.exitCode}`
  }
  return reason
}

/** 紐付けられなかった Issue の知らせ。ブランチの Issue（own）はマージ後の後始末が閉じるので、Claude を止めない。 */
function linkFailureNote(failed: readonly { n: number; reason: string }[], own: number | undefined): string {
  const others = failed.filter(f => f.n !== own).map(f => `#${f.n}`)
  const lines = [`Issue を PR に紐付けられなかった（${failed.map(f => `#${f.n}: ${f.reason}`).join('、')}）。`]
  if (others.length < failed.length) lines.push(`#${own} はマージ後の後始末がブランチから引いて閉じる。`)
  if (others.length > 0) lines.push(`${others.join(' ')} はブランチから引けないので、マージ後に gh issue close で閉じろ。`)
  return lines.join('')
}

/** 本文の「対象チケット」節に、まだ載っていない Issue の行を入れる。節が `なし…` の1行だけなら置き換え、節が無ければ本文の末尾に足す。 */
export function withTickets(body: string, tickets: readonly { n?: number; url?: string; line: string }[]): string {
  const lines = body.split('\n')
  const start = lines.findIndex(l => /^##[ \t]+対象チケット[ \t]*$/.test(l))
  if (start === -1) {
    if (tickets.length === 0) return body
    return `${body.trimEnd()}\n\n## 対象チケット\n\n${tickets.map(t => t.line).join('\n')}\n`
  }

  const nextHeading = lines.findIndex((l, i) => i > start && /^##[ \t]/.test(l))
  const end = nextHeading === -1 ? lines.length : nextHeading
  const section = lines.slice(start + 1, end)
  const listed = section.join('\n')
  const missing = tickets.filter(t => (t.n === undefined ? !listed.includes(t.url ?? t.line) : !new RegExp(`(?:#|/issues/)${t.n}(?![0-9])`).test(listed)))
  if (missing.length === 0) return body

  const content = section.filter(l => l.trim() !== '')
  const kept = content.length === 1 && /^\s*(?:-\s*)?なし/.test(content[0] ?? '') ? [] : content
  const trailing = end < lines.length ? [''] : []
  return [...lines.slice(0, start + 1), '', ...kept, ...missing.map(t => t.line), ...trailing, ...lines.slice(end)].join('\n')
}

/** 計画の参照節で、太字ラベルに「チケット」を含む行の http(s) のリンク。 */
export function planTickets(plan: string): { url: string; line: string }[] {
  const refs = planSectionText(plan, name => name === '参照') ?? ''
  return refs
    .split('\n')
    .filter(l => /^[ \t]*- \*\*[^*]*チケット[^*]*\*\*/.test(l))
    .flatMap(l => [...l.matchAll(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g)].map(m => ({ url: m[2] ?? '', line: `- [${m[1]}](${m[2]})` })))
}

/** 計画の画面テスト結果の表から、PR の画面のキャプチャ節を作る。行が無ければ undefined。 */
export function captureSection(plan: string): string | undefined {
  const rows: string[][] = []
  let header: string[] | undefined
  for (const line of (planSectionText(plan, name => name === '画面テスト結果') ?? '').split('\n')) {
    if (!/^\|.*\|[ \t]*$/.test(line)) {
      header = undefined
      continue
    }

    const cells = line.replace(/^\|/, '').replace(/\|[ \t]*$/, '').split('|').map(c => c.trim())
    if (header === undefined) header = cells
    else if (!/^[-: |]+$/.test(line)) {
      const at = (name: string) => cells[header?.indexOf(name) ?? -1] ?? ''
      rows.push([at('場所と操作'), at('変更前'), at('変更後')])
    }
  }
  if (rows.length === 0) return undefined

  return [
    '## 画面のキャプチャ',
    '',
    `<details><summary>実装前後のキャプチャ（${rows.length} 件）</summary>`,
    '',
    '| 番号 | 何を確認したか | 実装前 | 実装後 |',
    '|---|---|---|---|',
    ...rows.map((r, i) => `| ${i + 1} | ${r.join(' | ')} |`),
    '',
    '</details>',
  ].join('\n')
}

const MD_GROUPS = { always: '毎回読む md', other: 'plugins 配下の残りの md' } as const

type MdGroup = keyof typeof MD_GROUPS

/** 毎回読む md（CLAUDE.md・.claude/rules・output style）は always、plugins 配下の残りの md は other。数えない md は undefined。 */
export function mdGroup(path: string): MdGroup | undefined {
  if (/(?:^|\/)CLAUDE\.md$/.test(path) || /^\.claude\/rules\/[^/]+\.md$/.test(path) || /^plugins\/[^/]+\/output-styles\/[^/]+\.md$/.test(path)) return 'always'
  if (/^plugins\/.+\.md$/.test(path)) return 'other'

  return undefined
}

/** `git ls-tree -r -l` の出力から、区分ごとの md の合計バイト数。 */
export function mdTotals(lsTree: string): Record<MdGroup, number> {
  const totals: Record<MdGroup, number> = { always: 0, other: 0 }
  for (const line of lsTree.split('\n')) {
    const m = /^\S+ blob \S+\s+(\d+)\t(.+)$/.exec(line)
    const group = m ? mdGroup(m[2] ?? '') : undefined
    if (group !== undefined) totals[group] += Number(m?.[1])
  }

  return totals
}

/** md の合計が増えた区分の知らせ。増えた区分が無ければ undefined。 */
export function mdGrowthNote(before: Record<MdGroup, number>, after: Record<MdGroup, number>): string | undefined {
  const grown = (Object.keys(MD_GROUPS) as MdGroup[])
    .filter(g => after[g] > before[g])
    .map(g => `${MD_GROUPS[g]}は ${before[g]} → ${after[g]} バイト（+${after[g] - before[g]}）`)
  if (grown.length === 0) return undefined

  return `この PR で md が増えた: ${grown.join('、')}。最後の報告でユーザーに伝えろ。`
}

/** 分岐した時点からブランチまでで md が増えた知らせ。比べられないか増えていなければ undefined。 */
async function mdGrowth($: EngineInterface, root: string, base: string, branch: string): Promise<string | undefined> {
  const forked = await git($, root, ['merge-base', `origin/${base}`, branch])
  if (!forked.ok) return undefined

  const before = await git($, root, ['ls-tree', '-r', '-l', forked.stdout.trim()])
  const after = await git($, root, ['ls-tree', '-r', '-l', branch])
  if (!before.ok || !after.ok) return undefined

  return mdGrowthNote(mdTotals(before.stdout), mdTotals(after.stdout))
}

/** 対象チケット節に載せる Issue の行。タイトルか URL を引けなければ undefined。 */
async function ticketLine($: EngineInterface, root: string, n: number): Promise<string | undefined> {
  const r = await gh($, root, ['issue', 'view', String(n), '--json', 'title,url'], 30_000)
  if (!r.ok) return undefined

  try {
    const issue = JSON.parse(r.stdout) as { title?: unknown; url?: unknown }
    if (typeof issue.title !== 'string' || typeof issue.url !== 'string') return undefined
    return `- [#${n} ${issue.title}](${issue.url})`
  } catch {
    return undefined
  }
}

/** ブランチの Issue と issues の Issue を、本文の「対象チケット」節に入れる。 */
async function addTickets($: EngineInterface, root: string, body: string, numbers: readonly number[]): Promise<string> {
  const tickets: { n: number; line: string }[] = []
  for (const n of new Set(numbers)) {
    const line = await ticketLine($, root, n)
    if (line !== undefined) tickets.push({ n, line })
  }
  return withTickets(body, tickets)
}

/** gh pr create に渡す引数。 */
function createArgs(input: CreateInput, bodyFile: string): string[] {
  return [
    'pr',
    'create',
    '--base',
    input.base ?? '',
    '--title',
    titleWithLinearId(input.title ?? '', input.linear_id),
    '--body-file',
    bodyFile,
    '--assignee',
    '@me',
    ...(input.head ? ['--head', input.head] : []),
    ...(input.draft ? ['--draft'] : []),
    ...(input.labels ?? []).flatMap(l => ['--label', l]),
    ...(input.attach ?? []).flatMap(a => ['--attach', a]),
  ]
}

/**
 * push して PR を作り、Issue を紐付けてレビュー中の状態へ進め、計画をレビュー中へ移す。PR の番号と知らせる文を返す。
 *
 * mod から呼ぶ gh には Bash の検査が効かないので、作る前に同じ意味のコマンドで検査を当てる（本文の禁止表現・他リポジトリの参照・reviewer の下書きの承認 等）。
 */
export async function createPr($: EngineInterface, root: string, input: CreateInput, agentId: string | undefined): Promise<{ pr?: number; message: string }> {
  if (!input.title || !input.body || !input.base) return { message: 'title・body・base を渡せ' }
  const home = (await $.env.get('HOME')) ?? ''
  const bodyFile = `${home}/.claude/state/pr-create/${await $.clock.now()}.md`
  const branch = input.head ?? (await git($, root, ['symbolic-ref', '--short', 'HEAD'])).stdout.trim()
  const own = await issueOf($, root, { branch })
  const plan = own === undefined ? '' : ((await readPlan($, { kind: 'issue', number: own, root })) ?? '')
  const ticketed = withTickets(await addTickets($, root, input.body, [...(own === undefined ? [] : [own]), ...(input.issues ?? [])]), planTickets(plan))
  const capture = /^##[ \t]+画面のキャプチャ/m.test(ticketed) ? undefined : captureSection(plan)
  const body = capture === undefined ? ticketed : `${ticketed.trimEnd()}\n\n${capture}\n`
  const periods = addPeriods('body', body)
  const unreferenced = unreferencedAttachments(periods.text, input.attach ?? [])
  if (unreferenced.length > 0) return { message: unreferencedMessage('PR', unreferenced) }
  await $.fs.write(bodyFile, periods.text)
  const gripe = ((await worktreeRoot($, root)) ?? '').split('/').pop()?.startsWith('gripe-') === true
  const args = createArgs(gripe ? { ...input, labels: [...new Set([...(input.labels ?? []), 'gripe'])] } : input, bodyFile)
  const command = `gh ${args.map(a => (/^[A-Za-z0-9@:/._=-]+$/.test(a) ? a : shellQuote(a))).join(' ')}`
  const denied = await bashDenial($, { command, ...(agentId === undefined ? {} : { agentId }) })
  if (denied !== undefined) return { message: denied }

  if (!input.head) {
    const pushed = await git($, root, ['push', '-u', 'origin', branch])
    if (!pushed.ok) return { message: `push できなかった:\n${pushed.stderr}` }
  }
  const created = await gh($, root, args, 120_000)
  const url = /https?:\/\/\S+\/pull\/([0-9]+)/.exec(`${created.stdout}\n${created.stderr}`)
  if (!created.ok && url === null) return { message: `PR を作れなかった:\n${created.stderr || created.stdout}` }
  const notes = [url ? `PR を作った: ${url[0]}` : 'PR を作った']
  const fixed = announceFixes($, 'PR', periods.fixes)
  if (fixed !== undefined) notes.push(fixed)
  if (!created.ok) notes.push(`添付の一部が失敗した（PR は作られた）。失敗した分だけ gh pr edit で --attach を付け直せ:\n${created.stderr}`)
  const grown = await mdGrowth($, root, input.base, branch)
  if (grown !== undefined) notes.push(grown)
  const pr = url ? Number(url[1]) : undefined
  if (pr === undefined) return { message: [...notes, 'PR の番号を特定できず、Issue の紐付けと状態の更新をしていない。'].join('\n') }
  const failed: { n: number; reason: string }[] = []
  for (const n of input.issues ?? []) {
    const reason = await linkIssue($, root, pr, n)
    if (reason !== undefined) failed.push({ n, reason })
  }
  if (failed.length > 0) notes.push(linkFailureNote(failed, own))
  for (const n of new Set([...(input.issues ?? []), ...(own === undefined ? [] : [own])])) {
    const advanced = await advanceIssueStatus($, root, n, 'review')
    if (advanced !== undefined) notes.push(`Issue #${n} の状態を ${advanced} にした`)
  }
  return { pr, message: notes.join('\n') }
}
