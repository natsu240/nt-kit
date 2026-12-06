import type { EngineInterface } from 'claude-code'
import { run } from '../shell/process'

export type SearchInput = { keywords?: string[]; repos?: string[]; owners?: string[] }

const OUTPUT_LIMIT = 60_000

type IssueHit = { number: number; title: string; state: string; url: string; repository?: { nameWithOwner?: string } }

async function keywordSearch($: EngineInterface, keyword: string, repos: readonly string[], owners: readonly string[]): Promise<IssueHit[]> {
  const hits: IssueHit[] = []
  for (const repo of repos) {
    const r = await run($, ['gh', 'issue', 'list', '--repo', repo, '--search', keyword, '--state', 'all', '--limit', '20', '--json', 'number,title,state,url'], { timeoutMs: 30_000 })
    if (r.ok) hits.push(...(JSON.parse(r.stdout) as IssueHit[]).map(h => ({ ...h, repository: { nameWithOwner: repo } })))
  }
  for (const owner of owners) {
    const r = await run($, ['gh', 'search', 'issues', keyword, '--owner', owner, '--limit', '20', '--json', 'number,title,state,url,repository'], { timeoutMs: 30_000 })
    if (r.ok) hits.push(...(JSON.parse(r.stdout) as IssueHit[]))
  }
  return hits
}

type HybridItem = { number: number; title: string; state: string; html_url: string; repository_url: string }

function parseItems(stdout: string): HybridItem[] | undefined {
  try {
    return (JSON.parse(stdout) as { items?: HybridItem[] }).items
  } catch {
    return undefined
  }
}

/** キーワードと意味の近さを合わせた検索。上限（毎分10回）に当たるなど1つでも失敗したら undefined を返す。 */
async function hybridSearch($: EngineInterface, keyword: string, repos: readonly string[], owners: readonly string[]): Promise<IssueHit[] | undefined> {
  const hits: IssueHit[] = []
  for (const scope of [...repos.map(r => `repo:${r}`), ...owners.map(o => `user:${o}`)]) {
    const r = await run($, ['gh', 'api', '-X', 'GET', 'search/issues', '-f', `q=${keyword} ${scope} is:issue`, '-f', 'search_type=hybrid', '-f', 'per_page=20'], { timeoutMs: 30_000 })
    const items = r.ok ? parseItems(r.stdout) : undefined
    if (items === undefined) return undefined
    hits.push(...items.map(i => ({ number: i.number, title: i.title, state: i.state, url: i.html_url, repository: { nameWithOwner: i.repository_url.replace(/^.*\/repos\//, '') } })))
  }
  return hits
}

async function searchIssues($: EngineInterface, keyword: string, repos: readonly string[], owners: readonly string[]): Promise<IssueHit[]> {
  return (await hybridSearch($, keyword, repos, owners)) ?? keywordSearch($, keyword, repos, owners)
}

/**
 * 過去の計画を GitHub Issue から探す。閉じたものも含め、言葉が違っても意味の近いものを拾う。
 *
 * repos も owners も無ければカレントのリポジトリを見る。本文はここでは返さないので、当たったものを全文読め。
 */
export async function searchPastPlans($: EngineInterface, input: SearchInput): Promise<string> {
  const keywords = (input.keywords ?? []).filter(k => k.trim() !== '')
  if (keywords.length === 0) return 'keywords を1つ以上渡せ。0件だったら類義語・関連する業務用語で呼び直せ'
  let repos = input.repos ?? []
  const owners = input.owners ?? []
  const notes: string[] = []
  if (repos.length === 0 && owners.length === 0) {
    const current = await run($, ['gh', 'repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], { cwd: await $.session.cwd(), timeoutMs: 30_000 })
    if (current.ok) repos = [current.stdout.trim()]
    else notes.push('カレントのリポジトリを gh で引けなかったので、Issue は見ていない')
  }
  const lines: string[] = []
  for (const keyword of keywords) {
    const issues = await searchIssues($, keyword, repos, owners)
    lines.push(`## 「${keyword}」`, '', `Issue: ${issues.length} 件`)
    lines.push(...issues.map(h => `- (issue) ${h.repository?.nameWithOwner ?? ''}#${h.number} ${h.title}（${h.state.toLowerCase()}） ${h.url}`), '')
  }
  const text = [...notes, ...lines, '当たったものは全文読め。open の Issue は、まだ決まっていない前提で扱え。'].join('\n')
  return text.length > OUTPUT_LIMIT ? `${text.slice(0, OUTPUT_LIMIT)}\n…（長すぎるので切った。keywords を絞れ）` : text
}
