import type { EngineInterface } from 'claude-code'
import { LOG_INDEX, search, type EsBody, type Period } from './es'
import { jstMinute } from './reports'

type Hit = { _source: Record<string, unknown>; highlight?: Record<string, string[]> }
type Entry = { at: number; speaker: string; text: string }

/** 1回に返す上限。otel の mod の応答の上限より、続きの番号を添える分だけ小さくしてある。 */
export const SESSION_OUTPUT_LIMIT = 58_000
/** 1件だけで上限を超えるときに残す長さ。番号・時刻・省いた旨の行の分を引いてある。 */
const ITEM_LIMIT = SESSION_OUTPUT_LIMIT - 200
const MAX_EVENTS = 10_000
const SNIPPET_LENGTH = 200
// request の本文は JSON のまま探す。attributes.body は途中で切れていて JSON として読めないことがある。
const INTERJECTION_PREFIX = 'The user sent a new message while you were working:\\n'
const INTERJECTION_SUFFIX = '\n\nThis is how Claude Code surfaces'

// メインの会話の query_source。対話起動は repl_main_thread の後ろに出力スタイル等が付き、SDK 経由は sdk になる。
export const MAIN_QUERY_SOURCE: EsBody = {
  bool: { should: [{ prefix: { 'attributes.query_source.keyword': 'repl_main_thread' } }, { term: { 'attributes.query_source.keyword': 'sdk' } }], minimum_should_match: 1 },
}

/** 検索の対象。キーは otel_search の target に渡す値。 */
const TARGETS = {
  prompt: { label: '発言', field: 'attributes.prompt', filter: [{ term: { event_name: 'user_prompt' } }] },
  response: { label: '返事', field: 'attributes.response', filter: [{ term: { event_name: 'assistant_response' } }, MAIN_QUERY_SOURCE] },
  answer: { label: 'Ask の答え', field: 'attributes.tool_input', filter: [{ term: { event_name: 'tool_result' } }, { term: { 'attributes.tool_name.keyword': 'AskUserQuestion' } }] },
} as const

export type SearchTarget = keyof typeof TARGETS
export const SEARCH_TARGETS = Object.keys(TARGETS) as SearchTarget[]

// otel の data stream の _source の @timestamp はエポックミリ秒の文字列になっている。
export const timestamp = (source: Record<string, unknown>) => {
  const raw = String(source['@timestamp'] ?? '')

  return /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : Date.parse(raw)
}
const jst = (source: Record<string, unknown>) => jstMinute(timestamp(source))
const attrs = (source: Record<string, unknown>) => (source.attributes ?? {}) as Record<string, unknown>

/** 検索の絞り方。allWords なら検索語を分けた語を全部含むものだけ、bySession なら新しい順に1セッション1件、excludeSession はそのセッションを除く。 */
export type ConversationSearchOptions = { target?: SearchTarget; project?: string; size?: number; allWords?: boolean; bySession?: boolean; excludeSession?: string }

/** Ask の答えの tool_input を「質問 → 答え」の行にする。読めなければ undefined。 */
export function answerLines(toolInput: string): string[] | undefined {
  try {
    const answers = (JSON.parse(toolInput) as { answers?: Record<string, string> }).answers

    return answers === undefined ? undefined : Object.entries(answers).map(([q, answer]) => `${q} → ${answer}`)
  } catch {
    return undefined
  }
}

const joinEmphasis = (text: string) => text.replace(/】([\s\-_./:]*)【/g, '$1')
const emphasize = (text: string) => joinEmphasis(text.replaceAll('<em>', '【').replaceAll('</em>', '】').replace(/\s+/g, ' '))

/** Ask の答えの抜粋。JSON の強調から当たった語を拾い、「質問 → 答え」の行のうち語を含むものに付け直す。 */
function answerSnippet(toolInput: string, highlight: string): string {
  const lines = answerLines(toolInput)
  if (lines === undefined || lines.length === 0) return emphasize(highlight)

  const terms = [...new Set([...highlight.matchAll(/<em>(.+?)<\/em>/g)].map(m => m[1] ?? '').filter(Boolean))]
  const matched = lines.filter(l => terms.some(t => l.includes(t)))
  const text = (matched.length > 0 ? matched : lines).join(' / ').replace(/\s+/g, ' ')
  const first = Math.min(text.length, ...terms.map(t => text.indexOf(t)).filter(i => i >= 0))
  const start = Math.max(0, first - SNIPPET_LENGTH / 4)

  return joinEmphasis(terms.reduce((s, t) => s.replaceAll(t, `【${t}】`), text.slice(start, start + SNIPPET_LENGTH)))
}

/** 発言・メインの返事・AskUserQuestion の答えを kuromoji であいまい検索し、1件1行で返す。 */
export async function searchConversation($: EngineInterface, keyword: string, options: ConversationSearchOptions, period: Period): Promise<string> {
  const targets = options.target ? [TARGETS[options.target]] : Object.values(TARGETS)
  const query: EsBody = {
    bool: {
      should: targets.map(t => ({ bool: { filter: t.filter, must: [{ match: { [t.field]: options.allWords ? { query: keyword, operator: 'and' } : keyword } }] } })),
      minimum_should_match: 1,
      ...(options.project ? { filter: [{ term: { 'resource.attributes.project.keyword': options.project } }] } : {}),
      ...(options.excludeSession ? { must_not: [{ term: { 'attributes.session.id.keyword': options.excludeSession } }] } : {}),
    },
  }
  const r = await search(
    $,
    LOG_INDEX,
    {
      size: options.size ?? 20,
      query,
      ...(options.bySession ? { sort: [{ '@timestamp': 'desc' }], collapse: { field: 'attributes.session.id.keyword' } } : {}),
      highlight: { fields: Object.fromEntries(targets.map(t => [t.field, { fragment_size: SNIPPET_LENGTH, number_of_fragments: 1 }])) },
      _source: ['@timestamp', 'attributes.session.id', 'resource.attributes.project', 'attributes.tool_input'],
    },
    period,
  )
  const hits = (r.hits as { hits: Hit[] }).hits
  if (hits.length === 0) return `「${keyword}」に一致する発言は見つからなかった。`

  const lines = hits.map(h => {
    const target = targets.find(t => h.highlight?.[t.field] !== undefined)
    const highlight = h.highlight?.[target?.field ?? '']?.[0] ?? ''
    const toolInput = attrs(h._source).tool_input
    const snippet = target === TARGETS.answer && typeof toolInput === 'string' ? answerSnippet(toolInput, highlight) : emphasize(highlight)
    const project = ((h._source.resource as { attributes?: { project?: string } } | undefined)?.attributes?.project) ?? '?'

    return `${jst(h._source)} | ${String(attrs(h._source)['session.id'] ?? '?')} | ${project} | ${target?.label ?? '?'} | ${snippet}`
  })
  const order = options.bySession ? '新しい順、1セッション1件' : '関連度順'

  return [`「${keyword}」の検索結果（${order}、${hits.length}件。日時 JST | セッション | プロジェクト | 種類 | 抜粋）:`, ...lines].join('\n')
}

async function sessionEvents($: EngineInterface, sessionId: string, query: EsBody): Promise<Hit[]> {
  const r = await search($, LOG_INDEX, {
    size: MAX_EVENTS,
    query: { bool: { filter: [{ term: { 'attributes.session.id.keyword': sessionId } }, query] } },
    sort: [{ '@timestamp': 'asc' }],
    _source: ['@timestamp', 'event_name', 'attributes.prompt', 'attributes.response', 'attributes.tool_input', 'attributes.body_ref', 'attributes.body'],
  })
  return (r.hits as { hits: Hit[] }).hits
}

/** 会話のイベント1件を話し手と本文にする。 */
function toEntry(source: Record<string, unknown>): Entry {
  const a = attrs(source)
  const at = timestamp(source)
  if (source.event_name === 'user_prompt') return { at, speaker: 'ユーザー', text: String(a.prompt ?? '') }
  if (source.event_name === 'assistant_response') return { at, speaker: 'Claude', text: String(a.response ?? '') }
  return { at, speaker: 'Ask の答え', text: (answerLines(String(a.tool_input ?? '{}')) ?? []).join('\n') }
}

/** request の本文（JSON の文字列）に埋め込まれた割り込みの発言を返す。 */
export function interjections(raw: string): string[] {
  const found: string[] = []
  let start = raw.indexOf(INTERJECTION_PREFIX)
  while (start !== -1) {
    start += INTERJECTION_PREFIX.length
    let end = start
    while (end < raw.length && raw[end] !== '"') end += raw[end] === '\\' ? 2 : 1
    try {
      found.push(((JSON.parse(`"${raw.slice(start, Math.min(end, raw.length))}"`) as string).split(INTERJECTION_SUFFIX)[0] ?? '').trim())
    } catch {
      // 本文の終わりで切れてエスケープが途中になったものは拾わない。
    }
    start = raw.indexOf(INTERJECTION_PREFIX, end)
  }
  return found
}

/** メインの request（本文のファイルか attributes.body）から、初めて出た割り込みの発言を返す。 */
async function interjectionEntries($: EngineInterface, sessionId: string, known: Set<string>): Promise<Entry[]> {
  const query = {
    bool: {
      filter: [{ term: { event_name: 'api_request_body' } }, MAIN_QUERY_SOURCE],
      should: [{ exists: { field: 'attributes.body_ref' } }, { match_phrase: { 'attributes.body': 'new message while you were working' } }],
      minimum_should_match: 1,
    },
  }
  const found: Entry[] = []
  for (const hit of await sessionEvents($, sessionId, query)) {
    const a = attrs(hit._source)
    const raw = (typeof a.body_ref === 'string' ? await $.fs.read(a.body_ref).catch(() => undefined) : undefined) ?? String(a.body ?? '')
    for (const text of interjections(raw)) {
      if (known.has(text)) continue
      known.add(text)
      found.push({ at: timestamp(hit._source), speaker: '割り込み', text })
    }
  }
  return found
}

/** 1つのセッションの会話を時刻順に返す。上限を超えたら続きの offset を添えて止める。 */
export async function readSession($: EngineInterface, sessionId: string, offset: number): Promise<string> {
  const conversation: Entry[] = (
    await sessionEvents($, sessionId, {
      bool: {
        should: [
          { term: { event_name: 'user_prompt' } },
          { bool: { filter: [{ term: { event_name: 'assistant_response' } }, MAIN_QUERY_SOURCE] } },
          { bool: { filter: [{ term: { event_name: 'tool_result' } }, { term: { 'attributes.tool_name.keyword': 'AskUserQuestion' } }] } },
        ],
        minimum_should_match: 1,
      },
    })
  ).map(h => toEntry(h._source))
  const known = new Set(conversation.filter(e => e.speaker === 'ユーザー').map(e => e.text.trim()))
  const entries = [...conversation, ...(await interjectionEntries($, sessionId, known))].sort((a, b) => a.at - b.at)
  if (entries.length === 0) return `セッション ${sessionId} の会話は見つからなかった。`
  const blocks: string[] = []
  let used = 0
  for (const [index, { at, speaker, text: whole }] of entries.slice(offset).entries()) {
    const number = offset + index
    let text = whole
    if (text.length > ITEM_LIMIT) text = `${text.slice(0, ITEM_LIMIT)}\n…（${text.length - ITEM_LIMIT} 文字を省いた）`
    const block = `[${number}] ${jstMinute(at)} ${speaker}:\n${text}\n`
    if (used > 0 && used + block.length > SESSION_OUTPUT_LIMIT) {
      blocks.push(`…（全${entries.length}件のうち ${number} 件目の手前で止めた。続きは offset=${number} で呼べ）`)
      break
    }
    blocks.push(block)
    used += block.length + 1
  }
  return blocks.join('\n')
}
