import type { EngineInterface } from 'claude-code'
import type { FoundDoc, NkDeveloperMcpText, NkDeveloperSearch } from '../../types'
import { ReviewCancelled } from '../deep-review/agents'
import { searchConversation } from '../otel/conversation'
import { callWhenConnected, mcpText } from '../shell/mcp'
import { run } from '../shell/process'
import { basename, mainRoot, originOwnerRepo } from '../shell/repo'
import {
  assertParsed,
  formatResults,
  interleave,
  keywordPrompt,
  parseChat,
  parseConversations,
  parseDrive,
  parseGithub,
  parseGmail,
  parseKeywords,
  reviewSearchFailure,
  savedOutputPath,
  sourceResult,
  SOURCES,
  withAllWords,
  words,
  type SourceId,
  type SourceResult,
} from './rules'

const GOOGLE = ['plugin:nt-developer:google-workspace', 'google-workspace'] as const

const PER_KEYWORD = 5
/** 語を AND で渡せず手元で絞る情報源から、絞る前に取る件数。 */
const BEFORE_FILTER = 20
/** 議事録・仕様書の形式。ほかの形式と混ぜると、更新の多いシートに押し出されて上位に入らない。 */
const GOOGLE_DOC = 'application/vnd.google-apps.document'

/**
 * from・to は YYYY-MM-DD。waitSeconds は MCP がつながるのを待つ秒数。
 */
export type SearchOptions = { from?: string; to?: string; waitSeconds?: number; signal?: AbortSignal }

/** project は OTel のログの resource.attributes.project と同じ、本体のチェックアウトのフォルダ名（git 管理外なら cwd のフォルダ名）の空白を `_` にした値。 */
type Context = { keywords: readonly string[]; options: SearchOptions; google: string; owner: string; cwd: string; session: string; project: string }

/** google-workspace の MCP に保存した資格情報のうち、最後に更新したアカウント。 */
async function googleAccount($: EngineInterface): Promise<string> {
  const dir = `${(await $.env.get('HOME')) ?? ''}/.google_workspace_mcp/credentials`
  const entries = (await $.fs.list(dir).catch(() => [])).filter(e => e.name.endsWith('.json') && e.name !== 'oauth_states.json')
  const stats = await Promise.all(entries.map(async e => ({ name: e.name.replace(/\.json$/, ''), mtime: (await $.fs.stat(`${dir}/${e.name}`).catch(() => undefined))?.mtimeMs ?? 0 })))

  return stats.sort((a, b) => b.mtime - a.mtime)[0]?.name ?? ''
}

/** 候補のサーバーを順に呼んで本文を返す。答えが大きすぎてファイルに保存されたら、その中身を返す。 */
export async function callMcp($: EngineInterface, servers: readonly string[], tool: string, args: Record<string, unknown>, options: SearchOptions): Promise<string> {
  const result = await callWhenConnected($, { servers, tool, args }, options.signal, options.waitSeconds ?? 0)
  const text = mcpText(result)
  if (result.isError) throw new Error(text.slice(0, 300) || `${tool} がエラーを返した`)

  const saved = savedOutputPath(text)

  return saved === undefined ? text : $.fs.read(saved)
}

/** 窓口の mcpText の答え。呼べなかった・止めたときも例外にせず理由を返す。 */
export async function mcpTextOf($: EngineInterface, e: { servers: readonly string[]; tool: string; args: Record<string, unknown>; waitSeconds?: number }, signal?: AbortSignal): Promise<NkDeveloperMcpText> {
  try {
    const result = await callWhenConnected($, { servers: e.servers, tool: e.tool, args: e.args }, signal, e.waitSeconds ?? 0)
    const text = mcpText(result)
    if (result.isError) return { text, isError: true }

    const saved = savedOutputPath(text)

    return { text: saved === undefined ? text : await $.fs.read(saved) }
  } catch (error) {
    if (error instanceof ReviewCancelled) return { text: '', failure: error.message, cancelled: true }

    return { text: '', failure: String(error instanceof Error ? error.message : error) }
  }
}

async function searchOne($: EngineInterface, source: SourceId, keyword: string, c: Context): Promise<FoundDoc[]> {
  const { from, to } = c.options
  if (source === 'drive' || source === 'sheets') {
    const kind = source === 'drive' ? `mimeType = '${GOOGLE_DOC}'` : `mimeType contains 'vnd.google-apps' and mimeType != '${GOOGLE_DOC}' and mimeType != 'application/vnd.google-apps.folder'`
    const contains = words(keyword).map(w => `fullText contains '${w.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`)
    const query = [...contains, kind, ...(from ? [`modifiedTime > '${from}T00:00:00'`] : []), ...(to ? [`modifiedTime < '${to}T23:59:59'`] : [])].join(' and ')

    const text = await callMcp($, GOOGLE, 'search_drive_files', { user_google_email: c.google, query, page_size: PER_KEYWORD }, c.options)

    return assertParsed(text, parseDrive(text, source), PER_KEYWORD)
  }

  if (source === 'gmail') {
    const query = [...words(keyword).map(w => `"${w.replace(/"/g, '')}"`), ...(from ? [`after:${from.replace(/-/g, '/')}`] : []), ...(to ? [`before:${to.replace(/-/g, '/')}`] : [])].join(' ')

    const text = await callMcp($, GOOGLE, 'search_gmail_messages', { user_google_email: c.google, query, page_size: PER_KEYWORD, include_headers: true }, c.options)

    return assertParsed(text, parseGmail(text), PER_KEYWORD)
  }

  if (source === 'chat') {
    const time = [...(from ? [`createTime > "${from}T00:00:00+09:00"`] : []), ...(to ? [`createTime < "${to}T23:59:59+09:00"`] : [])].join(' AND ')

    const [first = keyword, ...rest] = words(keyword)
    const size = rest.length > 0 ? BEFORE_FILTER : PER_KEYWORD
    const text = await callMcp($, GOOGLE, 'search_messages', { user_google_email: c.google, query: first, page_size: size, ...(time ? { time_filter: time } : {}) }, c.options)

    return withAllWords(assertParsed(text, parseChat(text), size), rest).slice(0, PER_KEYWORD)
  }

  if (source === 'github') {
    const r = await run($, ['gh', 'search', 'issues', ...words(keyword), '--owner', c.owner, '--include-prs', '--limit', String(PER_KEYWORD), '--json', 'title,url,body,state', ...(from ? ['--updated', `>=${from}`] : [])], { cwd: c.cwd, timeoutMs: 30_000 })
    if (!r.ok) throw new Error(r.stderr.trim().slice(0, 300) || 'gh search issues が失敗した')

    return parseGithub(r.stdout)
  }

  return searchConversations($, keyword, c)
}

/** 今のリポジトリの会話を先に出し、足りない分を全リポジトリの会話で埋める。 */
async function searchConversations($: EngineInterface, keyword: string, c: Context): Promise<FoundDoc[]> {
  const period = { from: c.options.from, to: c.options.to }
  const options = { size: PER_KEYWORD, allWords: true, bySession: true, excludeSession: c.session }
  const own = parseConversations(await searchConversation($, keyword, { ...options, project: c.project }, period))
  if (own.length >= PER_KEYWORD) return own

  const others = parseConversations(await searchConversation($, keyword, options, period)).filter(d => !own.some(o => o.url === d.url))

  return [...own, ...others].slice(0, PER_KEYWORD)
}

/** Google の API は一時的に 500 を返すことがあるので、失敗したら1回だけ取り直す。 */
async function searchOneWithRetry($: EngineInterface, source: SourceId, keyword: string, c: Context): Promise<FoundDoc[]> {
  try {
    return await searchOne($, source, keyword, c)
  } catch (error) {
    if (error instanceof ReviewCancelled) throw error

    return searchOne($, source, keyword, c)
  }
}

async function searchSource($: EngineInterface, source: SourceId, c: Context): Promise<SourceResult> {
  if (['drive', 'sheets', 'gmail', 'chat'].includes(source) && c.google === '') return sourceResult(source, [], 'google-workspace の資格情報が無い。start_google_auth で認証しろ')
  if (source === 'github' && c.owner === '') return sourceResult(source, [], '作業フォルダの origin から GitHub の owner を引けない')

  try {
    const lists: FoundDoc[][] = []
    for (const keyword of c.keywords) lists.push(await searchOneWithRetry($, source, keyword, c))

    return sourceResult(source, interleave(lists))
  } catch (error) {
    if (error instanceof ReviewCancelled) throw error

    return sourceResult(source, [], String(error instanceof Error ? error.message : error).slice(0, 300))
  }
}

/** 汎用の情報源を並列に探す。情報源ごとの失敗は error に入れ、ほかの情報源の結果は返す。 */
export async function searchGeneric($: EngineInterface, search: NkDeveloperSearch, signal?: AbortSignal): Promise<SourceResult[]> {
  const cwd = await $.session.cwd()
  const context: Context = {
    keywords: search.keywords,
    options: { from: search.from, to: search.to, waitSeconds: search.waitSeconds, signal },
    cwd,
    google: await googleAccount($),
    owner: (await originOwnerRepo($, cwd))?.split('/')[0] ?? '',
    session: await $.session.id(),
    project: basename((await mainRoot($, cwd)) ?? cwd).replaceAll(' ', '_'),
  }

  return Promise.all((Object.keys(SOURCES) as SourceId[]).map(source => searchSource($, source, context)))
}

/** 汎用の情報源と、他のプラグインが窓口に足した情報源を探す。 */
export async function searchAll($: EngineInterface, keywords: readonly string[], options: SearchOptions = {}): Promise<SourceResult[]> {
  const { signal, ...period } = options

  return $.nkDeveloper.search({ keywords: [...keywords], ...period }, { signal })
}

/** レビューの対象の文章から検索語を出して全部の情報源を探す。検索語が出ない・MCP の情報源が1つでも探せなければ、中止の理由を返す。 */
export async function searchForReview($: EngineInterface, context: string, signal?: AbortSignal): Promise<{ text: string } | { abort: string }> {
  const keywords = await suggestKeywords($, context)
  if (keywords.length === 0) return { abort: '資料を探す検索語を Haiku で出せなかった' }

  const results = await searchAll($, keywords, { waitSeconds: 120, signal })
  const failure = reviewSearchFailure(results)

  return failure === undefined ? { text: formatResults(keywords, results) } : { abort: failure }
}

/** 文脈から Haiku に検索語を出させる。答えが無い・読めなければ空。 */
export async function suggestKeywords($: EngineInterface, context: string): Promise<string[]> {
  const answer = await $.model.complete({ model: 'haiku', prompt: keywordPrompt(context), maxTokens: 200 })

  return answer.isAnswered ? parseKeywords(answer.text) : []
}
