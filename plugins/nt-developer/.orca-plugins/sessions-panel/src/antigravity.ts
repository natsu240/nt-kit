import type { PanelData, SessionFile } from './protocol'

/** Orca の `agent_session_records` の1行。 */
export type RecordRow = { session_id: string; record_json: string }

/** Orca の `journal_items` の context_window=1 の行。古い順に並べて渡す。 */
export type UsageRow = { session_id: string; payload_json: string }

type SessionRecord = {
  provider?: unknown
  createdAt?: unknown
  updatedAt?: unknown
  location?: { workspaceId?: unknown } | null
  providerConversationTitle?: { title?: unknown; providerSessionId?: unknown } | null
  providerHandleChain?: { handle?: { nativeId?: unknown } | null }[]
  lease?: { claimStatus?: unknown } | null
}

type ContextUsed = {
  kind?: unknown
  usage?: { inputTokens?: unknown; cacheReadInputTokens?: unknown; cacheCreationInputTokens?: unknown }
  usedTokens?: unknown
  windowTokens?: unknown
}

type ContextUsage = { used?: ContextUsed | null; window?: { tokens?: unknown } | null }

type Used = { tokens: number; window?: number; cacheRead?: number }

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0

const isSize = (value: unknown): value is number => isCount(value) && value > 0

/** コンテキストに入ったトークン数。Orca と同じく input・cacheCreation・cacheRead の和にする。 */
function usedOf(used: ContextUsed | null | undefined): Used | undefined {
  if (used?.kind === 'estimate') {
    const { inputTokens, cacheReadInputTokens, cacheCreationInputTokens } = used.usage ?? {}
    if (!isCount(inputTokens) || !isCount(cacheReadInputTokens) || !isCount(cacheCreationInputTokens)) return undefined

    return { tokens: inputTokens + cacheReadInputTokens + cacheCreationInputTokens, cacheRead: cacheReadInputTokens }
  }
  if (used?.kind !== 'report' || !isCount(used.usedTokens)) return undefined

  return { tokens: used.usedTokens, ...(isSize(used.windowTokens) ? { window: used.windowTokens } : {}) }
}

function contextUsageOf(payload: string): ContextUsage | undefined {
  try {
    const usage = (JSON.parse(payload) as { body?: { contextUsage?: unknown } }).body?.contextUsage

    return typeof usage === 'object' && usage !== null ? (usage as ContextUsage) : undefined
  } catch {
    return undefined
  }
}

/** セッションごとに、使った量と上限をそれぞれ一番新しい行から取る。Orca は2つを別の行に書くことがある。 */
function usageBySession(rows: readonly UsageRow[]): Map<string, { used?: Used; window?: number }> {
  const result = new Map<string, { used?: Used; window?: number }>()
  for (const row of rows) {
    const usage = contextUsageOf(row.payload_json)
    if (!usage) continue

    const used = usedOf(usage.used)
    const window = usage.window?.tokens
    result.set(row.session_id, { ...result.get(row.session_id), ...(used ? { used } : {}), ...(isSize(window) ? { window } : {}) })
  }

  return result
}

function parseRecord(text: string): SessionRecord | undefined {
  try {
    return JSON.parse(text) as SessionRecord
  } catch {
    return undefined
  }
}

/** Antigravity 側の会話 ID。`providerHandleChain` の最新の `nativeId`、無ければ `providerConversationTitle.providerSessionId` を使う。 */
function nativeIdOf(record: SessionRecord): string | undefined {
  const chain = record.providerHandleChain
  if (Array.isArray(chain)) {
    for (let i = chain.length - 1; i >= 0; i--) {
      const id = chain[i]?.handle?.nativeId
      if (typeof id === 'string' && id) return id
    }
  }
  const titleId = record.providerConversationTitle?.providerSessionId

  return typeof titleId === 'string' && titleId ? titleId : undefined
}

/** Antigravity のレコードから、Orca のセッション ID と Antigravity 側の会話 ID の対応を取る。 */
export function antigravityNativeIds(records: readonly RecordRow[]): Map<string, string> {
  const result = new Map<string, string>()
  for (const row of records) {
    const record = parseRecord(row.record_json)
    if (record?.provider !== 'antigravity') continue

    const id = nativeIdOf(record)
    if (id) result.set(row.session_id, id)
  }

  return result
}

type TranscriptLine = { type?: unknown; input_tokens?: unknown; cache_read_tokens?: unknown }

/** Antigravity の `transcript.jsonl` から、セッション全体のキャッシュヒット率を計算する。Claude Code と同じく `PLANNER_RESPONSE` の累計から求め、応答が無ければ undefined。 */
export function parseTranscriptCacheHit(text: string): number | undefined {
  let read = 0
  let all = 0
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      const item = JSON.parse(line) as TranscriptLine
      if (item.type !== 'PLANNER_RESPONSE' || !isCount(item.input_tokens) || !isCount(item.cache_read_tokens)) continue
      read += item.cache_read_tokens
      all += item.input_tokens + item.cache_read_tokens
    } catch {
      // 書き込み途中の行や壊れた行は飛ばす。
    }
  }

  return all > 0 ? read / all : undefined
}

/** Orca の Antigravity チャットのセッションを、パネルのセッションの形にする。形が違うものとコンテキストの量がまだ無いものは落とし、プロセスが動いていなければ終わったものとして扱う。キャッシュのヒット率は `transcript.jsonl` の実測値を優先し、取れなければ Orca の DB の正の値を使う（Orca の DB は Antigravity に対して 0 を書くため、0 は補完無しでは出さない）。 */
export function antigravitySessions(
  records: readonly RecordRow[],
  usages: readonly UsageRow[],
  transcriptHits?: ReadonlyMap<string, number>,
): SessionFile[] {
  const usage = usageBySession(usages)

  return records.flatMap(row => {
    const record = parseRecord(row.record_json)
    const workspaceId = record?.location?.workspaceId
    if (record?.provider !== 'antigravity' || !isCount(record.createdAt) || !isCount(record.updatedAt)) return []
    if (typeof workspaceId !== 'string' || !workspaceId.includes('::')) return []

    const { used, window: reported } = usage.get(row.session_id) ?? {}
    const window = used?.window ?? reported
    if (!used || !window) return []

    const transcriptHit = transcriptHits?.get(row.session_id)
    const dbHit = used.cacheRead !== undefined && used.cacheRead > 0 && used.tokens > 0 ? used.cacheRead / used.tokens : undefined
    const hitRatio = transcriptHit ?? dbHit
    const panel: PanelData = {
      context: { percent: (used.tokens / window) * 100, tokens: used.tokens, window },
      ...(hitRatio !== undefined ? { cache: { hitRatio } } : {}),
      links: [],
    }
    const title = record.providerConversationTitle?.title
    const session: SessionFile = {
      sessionId: row.session_id,
      agent: 'antigravity',
      cwd: workspaceId.slice(workspaceId.indexOf('::') + 2),
      workspaceId,
      orcaSessionId: row.session_id,
      title: typeof title === 'string' && title ? title : 'Antigravity Chat',
      startedAt: record.createdAt,
      updatedAt: record.updatedAt,
      ...(record.lease?.claimStatus === 'live' ? {} : { endedAt: record.updatedAt }),
      panel,
    }

    return [session]
  })
}
