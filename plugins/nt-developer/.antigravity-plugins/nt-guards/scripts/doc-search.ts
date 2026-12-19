// Antigravity から1回で複数の情報源を並列に探す doc_search。整形・絞り込みは Claude Code の doc-search の rules をそのまま使う。
import { execFile } from 'node:child_process'
import { readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import type { FoundDoc } from '../../../types'
import {
  assertParsed,
  formatResults,
  interleave,
  makeDoc,
  parseChat,
  parseDrive,
  parseGithub,
  parseGmail,
  sourceResult,
  SOURCES,
  withAllWords,
  words,
  type SourceId,
  type SourceResult,
} from '../../../hooks/doc-search/rules.ts'
import { StdioClient, type Tool } from './mcp-stdio.ts'
import { searchHits } from './otel-search.ts'

const execFileAsync = promisify(execFile)

export type Search = { keywords: string[]; from?: string; to?: string }

/** 別のプラグインが足す情報源の1件。docs にする前の形で、秘密の判定はこちらで揃える。 */
export type Hit = { title: string; url: string; snippet?: string }
export type ExtraResult = { source: string; label: string; open: string; hits: Hit[]; error?: string; private?: true }

const PER_KEYWORD = 5
const BEFORE_FILTER = 20
const GOOGLE_DOC = 'application/vnd.google-apps.document'
const DATE = /^\d{4}-\d{2}-\d{2}$/
const HERE = dirname(fileURLToPath(import.meta.url))
const OTEL_SEARCH = join(HERE, 'otel-search.ts')

/** Antigravity から開くときの開き方。Claude Code 向けの書き方と違う情報源だけを差し替える。 */
const OPEN: Partial<Record<SourceId, string>> = {
  github: 'run_command で gh issue view / gh pr view に URL',
  conversations: `run_command で node ${OTEL_SEARCH} session <session-id>（URL の session: の後ろ）`,
}

/** 別のプラグインが置く、情報源を足すモジュールの名前。 */
export const EXTRA_MODULE = 'scripts/doc-search-source.ts'

export const TOOL_DESCRIPTION =
  '資料（GitHub・Google ドキュメント／Drive／Gmail／Chat・Claude Code と Antigravity の過去の会話と、他のプラグインが足した Slack・Notion などの検索先）を検索語でまとめて並列に探し、タイトル・URL・抜粋を返す。過去の経緯が要るときに最初に呼び、当たった資料は全文読め。'

export const INPUT_SCHEMA = {
  type: 'object',
  required: ['keywords'],
  properties: {
    keywords: { type: 'array', items: { type: 'string' }, description: '固有名詞・テーブル名・列名・機能名・案件名。1〜4個。話題を絞るなら1つの検索語に空白区切りで語を並べろ' },
    from: { type: 'string', description: 'この日以降に絞る（YYYY-MM-DD）。今の状態を知りたいときは渡せ' },
    to: { type: 'string', description: 'この日以前に絞る（YYYY-MM-DD）' },
  },
}

export type Context = { google: StdioClient; account: string; owner: string }

/** google-workspace の MCP に保存した資格情報のうち、最後に更新したアカウント。 */
export async function googleAccount(home = homedir()): Promise<string> {
  const dir = join(home, '.google_workspace_mcp/credentials')
  const names = (await readdir(dir).catch(() => [] as string[])).filter(n => n.endsWith('.json') && n !== 'oauth_states.json')
  const stats = await Promise.all(names.map(async n => ({ name: n.replace(/\.json$/, ''), mtime: (await stat(join(dir, n)).catch(() => undefined))?.mtimeMs ?? 0 })))

  return stats.sort((a, b) => b.mtime - a.mtime)[0]?.name ?? ''
}

/** GitHub の owner。作業フォルダの origin から引き、引けなければこのプラグインのリポジトリの origin から引く。 */
export async function githubOwner(cwds: readonly string[]): Promise<string> {
  for (const cwd of cwds) {
    const url = await execFileAsync('git', ['-C', cwd, 'remote', 'get-url', 'origin']).then(
      r => r.stdout.trim(),
      () => '',
    )
    const owner = url.match(/github\.com[:/]([^/]+)\//)?.[1]
    if (owner !== undefined) return owner
  }

  return ''
}

async function searchGoogle(source: 'drive' | 'sheets' | 'gmail' | 'chat', keyword: string, search: Search, c: Context): Promise<FoundDoc[]> {
  const { from, to } = search
  const call = (tool: string, args: Record<string, unknown>): Promise<string> => c.google.callText(tool, { user_google_email: c.account, ...args })
  if (source === 'drive' || source === 'sheets') {
    const kind = source === 'drive' ? `mimeType = '${GOOGLE_DOC}'` : `mimeType contains 'vnd.google-apps' and mimeType != '${GOOGLE_DOC}' and mimeType != 'application/vnd.google-apps.folder'`
    const contains = words(keyword).map(w => `fullText contains '${w.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`)
    const query = [...contains, kind, ...(from ? [`modifiedTime > '${from}T00:00:00'`] : []), ...(to ? [`modifiedTime < '${to}T23:59:59'`] : [])].join(' and ')
    const text = await call('search_drive_files', { query, page_size: PER_KEYWORD })

    return assertParsed(text, parseDrive(text, source), PER_KEYWORD)
  }
  if (source === 'gmail') {
    const query = [...words(keyword).map(w => `"${w.replace(/"/g, '')}"`), ...(from ? [`after:${from.replace(/-/g, '/')}`] : []), ...(to ? [`before:${to.replace(/-/g, '/')}`] : [])].join(' ')
    const text = await call('search_gmail_messages', { query, page_size: PER_KEYWORD, include_headers: true })

    return assertParsed(text, parseGmail(text), PER_KEYWORD)
  }

  const time = [...(from ? [`createTime > "${from}T00:00:00+09:00"`] : []), ...(to ? [`createTime < "${to}T23:59:59+09:00"`] : [])].join(' AND ')
  const [first = keyword, ...rest] = words(keyword)
  const size = rest.length > 0 ? BEFORE_FILTER : PER_KEYWORD
  const text = await call('search_messages', { query: first, page_size: size, ...(time ? { time_filter: time } : {}) })

  return withAllWords(assertParsed(text, parseChat(text), size), rest).slice(0, PER_KEYWORD)
}

/** gh search の --updated に渡す期間。 */
export function updatedRange(from?: string, to?: string): string[] {
  if (from && to) return ['--updated', `${from}..${to}`]
  if (from) return ['--updated', `>=${from}`]
  if (to) return ['--updated', `<=${to}`]

  return []
}

async function searchGithub(keyword: string, search: Search, c: Context): Promise<FoundDoc[]> {
  const argv = ['search', 'issues', ...words(keyword), '--owner', c.owner, '--include-prs', '--limit', String(PER_KEYWORD), '--json', 'title,url,body,state', ...updatedRange(search.from, search.to)]
  const r = await execFileAsync('gh', argv, { timeout: 30_000, maxBuffer: 10 * 1024 * 1024 })

  return parseGithub(r.stdout).map(d => ({ ...d, open: OPEN.github ?? d.open }))
}

/** Claude Code と Antigravity の両方の会話を、語を全部含むセッションごとに新しい順で探す。 */
async function searchConversations(keyword: string, search: Search): Promise<FoundDoc[]> {
  const hits = (await searchHits(keyword, { limit: PER_KEYWORD, 'all-words': true, 'by-session': true, from: search.from, to: search.to })) as {
    at: string
    service: string
    session: string
    project: string
    snippet: string
  }[]

  return hits.map(h => makeDoc('conversations', OPEN.conversations ?? '', `${h.service} ${h.project} ${h.at}`, `session:${h.session}`, h.snippet))
}

function searchOne(source: SourceId, keyword: string, search: Search, c: Context): Promise<FoundDoc[]> {
  if (source === 'github') return searchGithub(keyword, search, c)
  if (source === 'conversations') return searchConversations(keyword, search)

  return searchGoogle(source, keyword, search, c)
}

/** 一時的な失敗があるので、失敗したら1回だけ取り直す。 */
async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch {
    return fn()
  }
}

function errorText(error: unknown): string {
  return String(error instanceof Error ? error.message : error).slice(0, 300)
}

async function searchSource(source: SourceId, search: Search, c: Context): Promise<SourceResult> {
  const base = (docs: FoundDoc[], error?: string): SourceResult => ({ ...sourceResult(source, docs, error), open: OPEN[source] ?? SOURCES[source].open })
  if (['drive', 'sheets', 'gmail', 'chat'].includes(source) && c.account === '') return base([], 'google-workspace の資格情報が無い。google-workspace の start_google_auth で認証しろ')
  if (source === 'github' && c.owner === '') return base([], '作業フォルダの origin から GitHub の owner を引けない')

  try {
    const lists: FoundDoc[][] = []
    for (const keyword of search.keywords) lists.push(await withRetry(() => searchOne(source, keyword, search, c)))

    return base(interleave(lists))
  } catch (error) {
    return base([], errorText(error))
  }
}

/** 足された情報源の1件を資料にし、検索語の重複を除いて PER_SOURCE 件に揃える。 */
export function extraResult(r: ExtraResult): SourceResult {
  const docs = interleave([r.hits.map(h => makeDoc(r.source, r.open, h.title, h.url, h.snippet))])

  return { source: r.source, label: r.label, open: r.open, docs, ...(r.error === undefined ? {} : { error: r.error }), ...(r.private ? { private: true as const } : {}) }
}

/** Antigravity のプラグインのフォルダから、情報源を足すモジュールを探す。 */
export async function extraModules(pluginsDir: string): Promise<string[]> {
  const names = await readdir(pluginsDir).catch(() => [] as string[])
  const paths = names.map(n => join(pluginsDir, n, EXTRA_MODULE))
  const found = await Promise.all(paths.map(p => stat(p).then(() => p, () => undefined)))

  return found.filter((p): p is string => p !== undefined)
}

async function searchExtra(path: string, search: Search): Promise<SourceResult[]> {
  try {
    const mod = (await import(pathToFileURL(path).href)) as { searchSources?: (s: Search) => Promise<ExtraResult[]> }
    if (typeof mod.searchSources !== 'function') return []

    return (await mod.searchSources(search)).map(extraResult)
  } catch (error) {
    return [{ source: path, label: path, open: '', docs: [], error: errorText(error) }]
  }
}

/** 汎用の情報源と、足された情報源を並列に探す。情報源ごとの失敗は error に入れ、ほかの結果は返す。 */
export async function searchAll(search: Search, c: Context, pluginsDir: string): Promise<SourceResult[]> {
  const generic = Promise.all((Object.keys(SOURCES) as SourceId[]).map(source => searchSource(source, search, c)))
  const extras = Promise.all((await extraModules(pluginsDir)).map(path => searchExtra(path, search)))

  return [...(await extras).flat(), ...(await generic)]
}

/** ツールの引数を確かめる。読めなければ直し方の文を返す。 */
export function parseInput(input: Record<string, unknown>): Search | string {
  const keywords = Array.isArray(input.keywords) ? input.keywords.filter((k): k is string => typeof k === 'string' && k.trim() !== '').slice(0, 4) : []
  if (keywords.length === 0) return 'keywords に検索語を1つ以上渡せ'

  const from = typeof input.from === 'string' && input.from !== '' ? input.from : undefined
  const to = typeof input.to === 'string' && input.to !== '' ? input.to : undefined
  if ([from, to].some(d => d !== undefined && !DATE.test(d))) return 'from・to は YYYY-MM-DD で渡せ'

  return { keywords, ...(from ? { from } : {}), ...(to ? { to } : {}) }
}

/** Antigravity に登録する doc_search。 */
export function docSearchTool(c: Context, pluginsDir: string): Tool {
  return {
    name: 'doc_search',
    description: TOOL_DESCRIPTION,
    inputSchema: INPUT_SCHEMA,
    call: async input => {
      const search = parseInput(input)
      if (typeof search === 'string') return search

      return formatResults(search.keywords, await searchAll(search, c, pluginsDir))
    },
  }
}
