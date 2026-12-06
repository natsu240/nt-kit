import type { EngineInterface, Register } from 'claude-code'
import { run } from '../shell/process'

const TOOL = 'mcp__nt-setup__issue_history'
const PER_KEYWORD = 5
const MAX_ISSUES = 10

type Config = { target?: { owner?: unknown; repo?: unknown } }
type Raw = { number: number; title: string; state: string; stateReason?: string; body?: string; comments?: { body?: string }[] }
export type Found = { number: number; title: string; state: string; stateReason: string; body: string; comments: string[] }

/**
 * plugin-release-watch の設定ファイルのパス。
 */
async function configPath($: EngineInterface): Promise<string> {
  return `${(await $.env.get('HOME')) ?? ''}/.claude/plugin-release-watch.json`
}

/**
 * 行頭の `<details>` の次の行が `<summary>詳細</summary>` の折りたたみだけを落とす。
 */
export function stripDetails(body: string): string {
  return body.replace(/^<details>\n<summary>詳細<\/summary>\n[\s\S]*?^<\/details>$/gm, '').replace(/\n{3,}/g, '\n\n').trim()
}

/**
 * gh issue view の出力を、折りたたみを落とした本文と空でないコメントの本文だけの形にする。
 */
export function toFound(r: Raw): Found {
  return {
    number: r.number,
    title: r.title,
    state: r.state,
    stateReason: r.stateReason ?? '',
    body: stripDetails(r.body ?? ''),
    comments: (r.comments ?? []).map(c => c.body ?? '').filter(c => c.trim() !== ''),
  }
}

/**
 * tool.call の入力から、空でない語だけを前後の空白を除いて取り出す。
 */
function parseKeywords(value: unknown): string[] {
  if (!Array.isArray(value)) return []

  return value.filter((k): k is string => typeof k === 'string').map(k => k.trim()).filter(k => k !== '')
}

/**
 * 監視の設定の起票先。読めなければ理由を文で返す。
 */
async function targetRepo($: EngineInterface): Promise<{ slug: string } | { error: string }> {
  const file = await configPath($)
  let config: Config
  try {
    config = JSON.parse(String(await $.fs.read(file))) as Config
  } catch (error) {
    return { error: `監視の設定 ${file} を読めなかった: ${String(error)}` }
  }

  const { owner, repo } = config.target ?? {}
  if (typeof owner !== 'string' || typeof repo !== 'string' || owner === '' || repo === '') return { error: `監視の設定 ${file} に target.owner・target.repo が揃っていない` }

  return { slug: `${owner}/${repo}` }
}

/**
 * 語ごとに起票先の全 Issue をタイトル・本文・コメントから探し、当たった番号を当たった順に MAX_ISSUES 件まで返す。
 */
async function searchNumbers($: EngineInterface, slug: string, keywords: string[]): Promise<number[] | { error: string }> {
  const numbers: number[] = []
  for (const keyword of keywords) {
    const r = await run($, ['gh', 'search', 'issues', '-R', slug, '--match', 'title,body,comments', '--limit', String(PER_KEYWORD), '--json', 'number', '--', keyword])
    if (!r.ok) return { error: `「${keyword}」で Issue を探せなかった: ${r.stderr.trim()}` }

    for (const { number } of JSON.parse(r.stdout) as { number: number }[]) {
      if (!numbers.includes(number)) numbers.push(number)
    }
  }

  return numbers.slice(0, MAX_ISSUES)
}

/**
 * 語で起票先の全 Issue を探し、当たった Issue を JSON で返す。失敗したら理由を文で返す。
 */
async function issueHistory($: EngineInterface, keywords: string[]): Promise<string> {
  if (keywords.length === 0) return 'keywords に探す語を1つ以上渡せ'

  const target = await targetRepo($)
  if ('error' in target) return target.error

  const numbers = await searchNumbers($, target.slug, keywords)
  if (!Array.isArray(numbers)) return numbers.error

  const found: Found[] = []
  for (const number of numbers) {
    const r = await run($, ['gh', 'issue', 'view', String(number), '-R', target.slug, '--json', 'number,title,state,stateReason,body,comments'])
    if (!r.ok) return `#${number} を読めなかった: ${r.stderr.trim()}`

    found.push(toFound(JSON.parse(r.stdout) as Raw))
  }

  return JSON.stringify(found, undefined, 2)
}

/**
 * 監視の設定ファイルがあるセッションだけで issue_history を登録する。
 */
export async function startIssueHistory($: EngineInterface): Promise<void> {
  if (!(await $.fs.exists(await configPath($)))) return

  await $.tool.register({
    name: 'issue_history',
    description: `plugin-release-watch の起票先の全 Issue（開閉・閉じ方を問わない）を、渡した語でタイトル・本文・コメントから探す。語ごとに${PER_KEYWORD}件、全部で${MAX_ISSUES}件まで、番号・タイトル・状態・閉じ方・本文・コメントの本文を JSON で返す。本文の「詳細」の折りたたみは落とす。取れなかったら理由を文で返す。`,
    inputSchema: {
      type: 'object',
      required: ['keywords'],
      properties: {
        keywords: { type: 'array', description: '探す語（機能名・仕組みの名前）。1語ずつ別々に探す', items: { type: 'string' } },
      },
    },
  })
}

export const register: Register = on => {
  on('tool.call', { tool: TOOL }, async ($, e) => ({ result: await issueHistory($, parseKeywords((e as unknown as { keywords?: unknown }).keywords)) }))
}
