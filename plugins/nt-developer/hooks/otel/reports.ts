import type { EngineInterface } from 'claude-code'
import { NOTE_PREFIXES } from './denials'
import { antigravityRequests, assertShards, attributeCaps, DENIAL_INDEX, EsError, esRequest, keywordFields, LOG_INDEX, prepare, RATE_LIMIT_INDEX, rateLimitsOf, search, subscriptionRequests, withKeywordFields, type EsBody, type FieldCaps, type Period, type RateLimitService } from './es'

type Hit = { _source: Record<string, unknown>; fields?: Record<string, unknown[]>; sort?: unknown[]; highlight?: Record<string, string[]> }
type Bucket = Record<string, unknown> & { key: unknown; doc_count?: number }

// 1回のリクエストで取る件数。全体はページングで舐めるので、変えても集計結果は変わらない。
const PAGE_SIZE = 1000
const PIT_KEEP_ALIVE = '2m'
const NOT_SUBAGENT = '(サブエージェントではない: メイン会話が agent:custom として記録された分)'
export const JST_OFFSET_MS = 9 * 3600_000

const round = (n: number, digits: number) => Number(n.toFixed(digits))
const attrs = (hit: Hit) => (hit._source.attributes ?? {}) as Record<string, unknown>
const value = (bucket: Bucket, name: string) => ((bucket[name] as { value?: number } | undefined)?.value ?? 0) as number
const buckets = (bucket: Bucket | Record<string, unknown>, name: string) => ((bucket[name] as { buckets?: Bucket[] } | undefined)?.buckets ?? []) as Bucket[]

/**
 * 条件に一致するドキュメントを PIT と search_after で全件列挙する。
 *
 * 1回で返せる件数に上限があり、名前解決の対応表は全件そろって初めて正しくなる（打ち切ると欠けた分が「サブエージェントではない」側へ流れ込む）。
 */
export async function allHits($: EngineInterface, query: EsBody, source: string[], docvalueFields?: EsBody[]): Promise<Hit[]> {
  let pit = (await esRequest($, `/${LOG_INDEX}/_pit?keep_alive=${PIT_KEEP_ALIVE}`)).id as string
  const hits: Hit[] = []
  try {
    let after: unknown[] | undefined
    for (;;) {
      const body: EsBody = {
        size: PAGE_SIZE,
        query,
        _source: source,
        sort: [{ '@timestamp': 'asc' }, { _shard_doc: 'asc' }],
        pit: { id: pit, keep_alive: PIT_KEEP_ALIVE },
        ...(docvalueFields ? { docvalue_fields: docvalueFields } : {}),
        ...(after ? { search_after: after } : {}),
      }

      const result = assertShards(await esRequest($, '/_search', await withKeywordFields($, prepare(body))))
      const page = (result.hits as { hits: Hit[] }).hits
      if (page.length === 0) return hits
      hits.push(...page)
      after = page.at(-1)?.sort
      pit = (result.pit_id as string | undefined) ?? pit
    }
  } finally {
    // keep_alive で自動失効するので、解放に失敗しても集計には響かない。
    await esRequest($, '/_pit', { id: pit }, 'DELETE').catch(() => undefined)
  }
}

/** フィールドの値ごとの集約を after_key で全件列挙する。terms は size を超える種類を黙って落とす。 */
async function allCompositeBuckets($: EngineInterface, query: EsBody, field: string, aggs: EsBody, period?: Period): Promise<Bucket[]> {
  const out: Bucket[] = []
  let after: unknown
  for (;;) {
    const composite: EsBody = { size: PAGE_SIZE, sources: [{ value: { terms: { field } } }], ...(after ? { after } : {}) }
    const result = await search($, LOG_INDEX, { size: 0, query, aggs: { grouped: { composite, aggs } } }, period)
    const grouped = (result.aggregations as { grouped: { buckets: Bucket[]; after_key?: unknown } }).grouped
    if (grouped.buckets.length === 0) return out
    out.push(...grouped.buckets.map(b => ({ ...b, key: (b.key as { value: unknown }).value })))
    after = grouped.after_key
    if (!after) return out
  }
}

type AgentCall = { name: string; startedAt: number; endedAt: number }
type AgentRequest = { cost: number; sessionId?: string; workflow?: string; agentName?: string; startedAt: number; endedAt: number }
type AgentTotal = { cost: number; count: number; efforts: Map<string, number>; models: Map<string, number> }

/** agent.name のうち、サブエージェントの名前を指さない値。 */
const GENERIC_AGENT_NAMES = ['custom', 'workflow-subagent']
const NO_RECORD = '(記録なし)'

/** 実行時間帯が重なる Agent の呼び出しからサブエージェント名を推定する。 */
export function matchByTime(request: AgentRequest, calls: Map<string, AgentCall[]>): string | undefined {
  const overlapped = new Set((calls.get(request.sessionId ?? '') ?? []).filter(c => c.startedAt <= request.endedAt && request.startedAt <= c.endedAt).map(c => c.name))
  if (overlapped.size === 0) return undefined
  if (overlapped.size === 1) return `${[...overlapped][0]} (推定)`
  return `${[...overlapped].sort().join(' or ')} (推定・候補複数)`
}

/** span の行名を workflow.name・agent.name・subagent_completed・時間帯の重なる Agent の順に引く。どれにも当たらなければ undefined。 */
export function agentRowName(request: AgentRequest, completedName: string | undefined, calls: Map<string, AgentCall[]>): string | undefined {
  if (request.workflow) return `Workflow: ${request.workflow}`
  if (request.agentName && !GENERIC_AGENT_NAMES.includes(request.agentName)) return request.agentName

  return completedName ?? matchByTime(request, calls)
}

/** 値ごとのコストのバケットを表へ足し、バケットに入らない分は記録なしとして足す。 */
function addBreakdown(into: Map<string, number>, list: Bucket[], cost: number): void {
  let rest = cost
  for (const b of list) {
    const c = value(b, 'cost')
    into.set(String(b.key), (into.get(String(b.key)) ?? 0) + c)
    rest -= c
  }

  if (rest > 1e-6) into.set(NO_RECORD, (into.get(NO_RECORD) ?? 0) + rest)
}

/** 内訳を「値 コスト」のコスト降順で並べる。 */
function formatBreakdown(map: Map<string, number>): string {
  return [...map]
    .filter(([, c]) => c >= 0.00005)
    .sort((a, b) => b[1] - a[1])
    .map(([k, c]) => `${k} ${round(c, 4)}`)
    .join(' / ')
}

/**
 * query_source が agent:* の api_request を、span_id で実際のサブエージェント名に突き合わせて集計する。
 *
 * span_id はサブエージェント1回の実行を一意に指す（prompt.id は1ターン全体なので、同じターンの別エージェントやメインの消費を巻き込む）。どの名前にも当たらない分はサブエージェントではないので合計から切り離す。
 */
export async function costByAgentType($: EngineInterface, period: Period): Promise<string> {
  const completed = new Map<string, string>()
  for (const hit of await allHits($, { term: { event_name: 'subagent_completed' } }, ['span_id', 'attributes.agent_type'])) {
    const span = hit._source.span_id as string | undefined
    if (span) completed.set(span, (attrs(hit).agent_type as string | undefined) ?? '(不明)')
  }

  const calls = new Map<string, AgentCall[]>()
  const agentHits = await allHits(
    $,
    { bool: { filter: [{ term: { event_name: 'tool_result' } }, { term: { 'attributes.tool_name.keyword': 'Agent' } }] } },
    ['attributes.session.id', 'attributes.tool_parameters', 'attributes.duration_ms'],
    [{ field: '@timestamp', format: 'epoch_millis' }],
  )
  for (const hit of agentHits) {
    const a = attrs(hit)
    const session = a['session.id'] as string | undefined
    let type: string | undefined
    try {
      type = (JSON.parse((a.tool_parameters as string | undefined) ?? '{}') as { subagent_type?: string }).subagent_type
    } catch {
      type = undefined
    }

    if (!session || !type) continue
    const endedAt = Number(hit.fields?.['@timestamp']?.[0] ?? 0)
    const list = calls.get(session) ?? []
    list.push({ name: type, startedAt: endedAt - Math.trunc(Number(a.duration_ms ?? 0)), endedAt })
    calls.set(session, list)
  }

  const requests = await allCompositeBuckets(
    $,
    { bool: { filter: [{ term: { event_name: 'api_request' } }, { prefix: { 'attributes.query_source.keyword': 'agent:' } }] } },
    'span_id',
    {
      total_cost: { sum: { field: 'attributes.cost_usd' } },
      session: { terms: { field: 'attributes.session.id.keyword', size: 1 } },
      workflow: { terms: { field: 'attributes.workflow.name.keyword', size: 1 } },
      agent_name: { terms: { field: 'attributes.agent.name.keyword', size: 1, exclude: GENERIC_AGENT_NAMES } },
      by_effort: { terms: { field: 'attributes.effort.keyword', size: 10 }, aggs: { cost: { sum: { field: 'attributes.cost_usd' } } } },
      by_model: { terms: { field: 'attributes.model.keyword', size: 10 }, aggs: { cost: { sum: { field: 'attributes.cost_usd' } } } },
      started_at: { min: { field: '@timestamp' } },
      ended_at: { max: { field: '@timestamp' } },
    },
    period,
  )
  const totals = new Map<string, AgentTotal>()
  for (const b of requests) {
    const request: AgentRequest = {
      cost: value(b, 'total_cost'),
      sessionId: buckets(b, 'session')[0]?.key as string | undefined,
      workflow: buckets(b, 'workflow')[0]?.key as string | undefined,
      agentName: buckets(b, 'agent_name')[0]?.key as string | undefined,
      startedAt: value(b, 'started_at'),
      endedAt: value(b, 'ended_at'),
    }

    const name = agentRowName(request, completed.get(String(b.key)), calls) ?? NOT_SUBAGENT
    const entry = totals.get(name) ?? { cost: 0, count: 0, efforts: new Map(), models: new Map() }
    entry.cost += request.cost
    entry.count++
    addBreakdown(entry.efforts, buckets(b, 'by_effort'), request.cost)
    addBreakdown(entry.models, buckets(b, 'by_model'), request.cost)
    totals.set(name, entry)
  }

  const notSubagent = totals.get(NOT_SUBAGENT) ?? { cost: 0, count: 0 }
  totals.delete(NOT_SUBAGENT)
  const ranked = [...totals].sort((a, b) => b[1].cost - a[1].cost)
  const subagentCost = ranked.reduce((n, [, e]) => n + e.cost, 0)
  const lines = [
    'サブエージェント別コスト内訳(合計コストUSD降順、effort・モデル別のコストを添える):',
    ...ranked.flatMap(([name, e]) => [`  ${name}: ${round(e.cost, 4)} USD (${e.count} 回)`, `    effort: ${formatBreakdown(e.efforts)}`, `    model: ${formatBreakdown(e.models)}`]),
    `  --- サブエージェント消費 合計: ${round(subagentCost, 4)} USD ---`,
  ]
  if (notSubagent.count > 0) {
    const total = subagentCost + notSubagent.cost
    const ratio = total ? (notSubagent.cost / total) * 100 : 0
    lines.push('', NOT_SUBAGENT, `  ${round(notSubagent.cost, 4)} USD (${notSubagent.count} 回) / query_source が agent:* の全体 ${round(total, 4)} USD の ${ratio.toFixed(1)}%`, '  サブエージェント消費として合算するな（合算すると過大評価になる）')
  }

  return lines.join('\n')
}

/** 会話ログの置き場所のフォルダ名が既知の属性名で終わっていれば、その属性名を返す。複数当たれば最長を選ぶ（短い名前への誤マッチを避ける）。 */
export function matchAttributeName(raw: string, known: ReadonlySet<string>): string | undefined {
  const matches = [...known].filter(name => raw === name || raw.endsWith(`-${name}`))
  return matches.sort((a, b) => b.length - a.length)[0]
}

/**
 * プロジェクト（リポジトリ）別のコストに集計する。
 *
 * resource.attributes.project が無いセッションは、会話ログの置き場所のフォルダ名から逆算し、末尾が既知の属性名なら統合する（"-" で単純に分けると、名前に "-" を含むリポジトリを区別できない）。
 */
export async function costByProject($: EngineInterface, period: Period): Promise<string> {
  const result = await search(
    $,
    LOG_INDEX,
    {
      size: 0,
      query: { term: { event_name: 'api_request' } },
      aggs: {
        by_session: {
          terms: { field: 'attributes.session.id.keyword', size: 10000 },
          aggs: {
            total_cost: { sum: { field: 'attributes.cost_usd' } },
            project_attr: { terms: { field: 'resource.attributes.project.keyword', size: 1 } },
            job_attr: { terms: { field: 'resource.attributes.job.keyword', size: 1 } },
          },
        },
      },
    },
    period,
  )
  const sessions = buckets(result.aggregations as Record<string, unknown>, 'by_session').map(b => ({
    id: String(b.key),
    cost: value(b, 'total_cost'),
    project: buckets(b, 'project_attr')[0]?.key as string | undefined,
    job: buckets(b, 'job_attr')[0]?.key as string | undefined,
  }))

  const home = (await $.env.get('HOME')) ?? ''
  const sessionProject = new Map<string, string>()
  for (const dir of await $.fs.list(`${home}/.claude/projects`).catch(() => [])) {
    for (const file of await $.fs.list(`${home}/.claude/projects/${dir.name}`).catch(() => [])) {
      if (file.name.endsWith('.jsonl')) sessionProject.set(file.name.slice(0, -'.jsonl'.length), dir.name)
    }
  }

  const known = new Set(sessions.flatMap(s => (s.project ? [s.project] : [])))
  const totals = new Map<string, { cost: number; sessions: number; sources: Map<string, number>; jobs: Set<string> }>()
  for (const s of sessions) {
    let project: string
    let source: string
    if (s.project) [project, source] = [s.project, '属性']
    else if (sessionProject.has(s.id)) {
      const raw = sessionProject.get(s.id) ?? ''
      ;[project, source] = [matchAttributeName(raw, known) ?? raw, 'ログ照合']
    } else if (s.job) [project, source] = [`(作業ディレクトリなし: job=${s.job})`, '属性']
    else [project, source] = ['(不明: 削除済みセッション)', '不明']
    const entry = totals.get(project) ?? { cost: 0, sessions: 0, sources: new Map(), jobs: new Set() }
    entry.cost += s.cost
    entry.sessions++
    entry.sources.set(source, (entry.sources.get(source) ?? 0) + 1)
    if (s.job) entry.jobs.add(s.job)
    totals.set(project, entry)
  }

  const lines = ['プロジェクト別コスト内訳(合計コストUSD降順):']
  for (const [project, e] of [...totals].sort((a, b) => b[1].cost - a[1].cost)) {
    const breakdown = [...e.sources].sort(([a], [b]) => a.localeCompare(b)).map(([s, n]) => `${s} ${n}`).join(' / ')
    lines.push(`  ${project}: ${round(e.cost, 4)} USD (${e.sessions} セッション、特定経路: ${breakdown})${e.jobs.size > 0 ? ` [無人実行: ${[...e.jobs].sort().join(', ')}]` : ''}`)
  }

  return lines.join('\n')
}

/** JST の「YYYY-MM-DD HH:00」。 */
function hourKey(ms: number): string {
  return new Date(ms + JST_OFFSET_MS).toISOString().slice(0, 13).replace('T', ' ') + ':00'
}

/** JST の「YYYY-MM-DD HH:MM」。 */
export function jstMinute(ms: number): string {
  return new Date(ms + JST_OFFSET_MS).toISOString().slice(0, 16).replace('T', ' ')
}

/** 全角を2幅として数えて詰める。 */
function pad(text: string, width: number, align: 'left' | 'right' = 'left'): string {
  const w = [...text].reduce((n, c) => n + ((c.codePointAt(0) ?? 0) > 0x2e80 ? 2 : 1), 0)
  const space = ' '.repeat(Math.max(0, width - w))
  return align === 'right' ? space + text : text + space
}

/** 隣り合う記録の差を1時間ごとに足し上げる。差が負なのは枠がリセットされたときなので、増加に数えずリセットの回数だけ記録する。 */
export function accumulateIncrease(points: readonly { ts: number; value: number | undefined }[]): { perHour: Map<string, number>; resets: Map<string, number> } {
  const perHour = new Map<string, number>()
  const resets = new Map<string, number>()
  let previous: number | undefined
  for (const p of points) {
    if (p.value === undefined) continue
    if (previous !== undefined) {
      const key = hourKey(p.ts)
      const delta = p.value - previous
      if (delta < 0) resets.set(key, (resets.get(key) ?? 0) + 1)
      else if (delta > 0) perHour.set(key, (perHour.get(key) ?? 0) + delta)
    }

    previous = p.value
  }

  return { perHour, resets }
}

const NO_RATE_LIMIT_INDEX = `${RATE_LIMIT_INDEX} インデックスがまだ無い。nt-developer の statusline の mod が記録するので、nt-developer を入れて Claude Code を開き直せ。`

type RatePoint = { ts: number; five?: number; seven?: number; project?: string }

async function rateLimitPoints($: EngineInterface, service: RateLimitService, since: string, period: Period): Promise<RatePoint[]> {
  const query = { bool: { filter: [{ range: { '@timestamp': { gte: since } } }, rateLimitsOf(service)] } }
  const r = await search($, RATE_LIMIT_INDEX, { size: 10000, query, sort: [{ '@timestamp': 'asc' }], _source: ['@timestamp', 'five_hour', 'seven_day', 'project'] }, period)
  return (r.hits as { hits: Hit[] }).hits.map(h => ({
    ts: Date.parse(h._source['@timestamp'] as string),
    five: (h._source.five_hour as { used_percentage?: number } | undefined)?.used_percentage,
    seven: (h._source.seven_day as { used_percentage?: number } | undefined)?.used_percentage,
    project: h._source.project as string | undefined,
  }))
}

/** 利用枠（5時間枠・7日枠）の使用率の増え方を、同じ時間帯の消費の内訳と1時間単位で並べる。Antigravity（Gemini）の枠は Claude の枠と別に、トークン消費と並べる。 */
export async function rateLimitTimeline($: EngineInterface, days: number, period: Period): Promise<string> {
  const since = new Date((await $.clock.now()) - days * 86_400_000).toISOString()
  let claude: RatePoint[]
  let antigravity: RatePoint[]
  try {
    ;[claude, antigravity] = await Promise.all([rateLimitPoints($, 'claude-code', since, period), rateLimitPoints($, 'antigravity', since, period)])
  } catch (error) {
    if (error instanceof EsError && error.status === 404) return NO_RATE_LIMIT_INDEX
    throw error
  }

  const claudeText = await claudeTimeline($, claude, days, since, period)
  if (antigravity.length === 0) return claudeText
  return `${claudeText}\n\n${await antigravityTimeline($, antigravity, since, period)}`
}

async function claudeTimeline($: EngineInterface, points: RatePoint[], days: number, since: string, period: Period): Promise<string> {
  if (points.length === 0) return `直近 ${days} 日の使用率の記録が無い(ステータスラインを出したセッションが無いか利用枠が動かなかった期間か、記録が無効)。`
  const five = accumulateIncrease(points.map(p => ({ ts: p.ts, value: p.five })))
  const seven = accumulateIncrease(points.map(p => ({ ts: p.ts, value: p.seven })))
  const projects = new Map<string, Set<string>>()
  for (const p of points) if (p.project) projects.set(hourKey(p.ts), (projects.get(hourKey(p.ts)) ?? new Set()).add(p.project))
  const costResult = await search(
    $,
    LOG_INDEX,
    {
      size: 0,
      query: subscriptionRequests({ gte: since }),
      aggs: {
        by_hour: {
          date_histogram: { field: '@timestamp', calendar_interval: 'hour', time_zone: 'Asia/Tokyo', format: 'yyyy-MM-dd HH:00' },
          aggs: { cost: { sum: { field: 'attributes.cost_usd' } }, by_source: { terms: { field: 'attributes.query_source.keyword', size: 3 }, aggs: { cost: { sum: { field: 'attributes.cost_usd' } } } } },
        },
      },
    },
    period,
  )
  const costs = new Map(
    buckets(costResult.aggregations as Record<string, unknown>, 'by_hour').map(b => [
      b.key_as_string as string,
      { cost: value(b, 'cost'), sources: buckets(b, 'by_source').filter(s => value(s, 'cost') > 0).map(s => `${String(s.key)} ${round(value(s, 'cost'), 3)}`) },
    ]),
  )
  const hours = [...new Set([...five.perHour.keys(), ...seven.perHour.keys(), ...five.resets.keys(), ...seven.resets.keys()])].sort()
  if (hours.length === 0) return `直近 ${days} 日は記録が1点しかなく、増減を出せない(2点以上必要)。`
  const row = (t: string, f: string, s: string, c: string, d: string) => `  ${pad(t, 18)} ${pad(f, 7, 'right')} ${pad(s, 7, 'right')} ${pad(c, 14, 'right')}  ${d}`
  const lines = ['時刻ごとの利用枠の増え方と消費(JST):', row('時刻', '5h増', '7d増', '消費(USD相当)', '内訳 / 作業先')]
  for (const key of hours) {
    const c = costs.get(key) ?? { cost: 0, sources: [] }
    let detail = c.sources.join(' / ') || '-'
    const repos = projects.get(key)
    if (repos) detail += `  [${[...repos].sort().join(', ')}]`
    const notes = [...(five.resets.has(key) ? ['5hリセット'] : []), ...(seven.resets.has(key) ? ['7dリセット'] : [])]
    if (notes.length > 0) detail += `  (${notes.join('・')})`
    const f = five.perHour.get(key)
    const s = seven.perHour.get(key)
    lines.push(row(key, f === undefined ? '-' : `+${f.toFixed(1)}`, s === undefined ? '-' : `+${s.toFixed(1)}`, String(round(c.cost, 4)), detail))
  }

  const top = [...seven.perHour].sort((a, b) => b[1] - a[1]).slice(0, 3)
  if (top.length > 0) {
    lines.push('', '7日枠を最も食った時間帯:')
    top.forEach(([key, inc], i) => {
      const c = costs.get(key) ?? { cost: 0, sources: [] }
      lines.push(`  ${i + 1}. ${key}  +${inc.toFixed(1)}%（消費 ${round(c.cost, 4)} USD相当、主に ${c.sources[0] ?? '消費の記録なし'}）`)
    })
  }

  lines.push(
    '',
    '※ 使用率は、ステータスラインを出したセッションで利用枠が1ポイント動いたときだけ記録される。',
    '   記録が無い区間の増加は、次に記録された時刻にまとめて計上される。',
    '※ 利用枠はアカウント全体で共有される値。[ ] 内のリポジトリ名はその時刻に記録した',
    '   セッションの作業先であって、枠を食った主体の特定ではない。',
  )
  return lines.join('\n')
}

const sumTokens = { input: { sum: { field: 'attributes.input_tokens' } }, output: { sum: { field: 'attributes.output_tokens' } }, cache_read: { sum: { field: 'attributes.cache_read_tokens' } } }
const tokenText = (b: Bucket) => `入力 ${Math.round(value(b, 'input')).toLocaleString('en-US')} / 出力 ${Math.round(value(b, 'output')).toLocaleString('en-US')} / キャッシュ読み ${Math.round(value(b, 'cache_read')).toLocaleString('en-US')}`

/** Antigravity（Gemini）の利用枠の増え方を、同じ時間帯のトークン消費と1時間単位で並べる。単価が取れないので費用は出さない。 */
async function antigravityTimeline($: EngineInterface, points: RatePoint[], since: string, period: Period): Promise<string> {
  const five = accumulateIncrease(points.map(p => ({ ts: p.ts, value: p.five })))
  const seven = accumulateIncrease(points.map(p => ({ ts: p.ts, value: p.seven })))
  const projects = new Map<string, Set<string>>()
  for (const p of points) if (p.project) projects.set(hourKey(p.ts), (projects.get(hourKey(p.ts)) ?? new Set()).add(p.project))
  const r = await search(
    $,
    LOG_INDEX,
    { size: 0, query: antigravityRequests({ gte: since }), aggs: { by_hour: { date_histogram: { field: '@timestamp', calendar_interval: 'hour', time_zone: 'Asia/Tokyo', format: 'yyyy-MM-dd HH:00' }, aggs: sumTokens } } },
    period,
  )
  const tokens = new Map(buckets(r.aggregations as Record<string, unknown>, 'by_hour').map(b => [b.key_as_string as string, tokenText(b)]))
  const hours = [...new Set([...five.perHour.keys(), ...seven.perHour.keys(), ...five.resets.keys(), ...seven.resets.keys()])].sort()
  const lines = ['Antigravity（Gemini）の利用枠の増え方とトークン消費(JST):']
  if (hours.length === 0) return [...lines, '  記録が1点しかなく、増減を出せない(2点以上必要)。'].join('\n')
  const row = (t: string, f: string, s: string, d: string) => `  ${pad(t, 18)} ${pad(f, 7, 'right')} ${pad(s, 7, 'right')}  ${d}`
  lines.push(row('時刻', '5h増', '7d増', 'トークン / 作業先'))
  for (const key of hours) {
    let detail = tokens.get(key) ?? '-'
    const repos = projects.get(key)
    if (repos) detail += `  [${[...repos].sort().join(', ')}]`
    const notes = [...(five.resets.has(key) ? ['5hリセット'] : []), ...(seven.resets.has(key) ? ['7dリセット'] : [])]
    if (notes.length > 0) detail += `  (${notes.join('・')})`
    const f = five.perHour.get(key)
    const s = seven.perHour.get(key)
    lines.push(row(key, f === undefined ? '-' : `+${f.toFixed(1)}`, s === undefined ? '-' : `+${s.toFixed(1)}`, detail))
  }
  lines.push('※ Gemini の利用枠は Claude の利用枠と別物だ。Antigravity の hook が Stop のたびに最短5分おきに記録する。')
  return lines.join('\n')
}

// 一度ここまで使ったあとに、ここまで下がった記録があればリセットとみなす。古い値を書き続けるセッションの1%ほどの揺れはリセットに数えない。
const RESET_AFTER_PERCENT = 10
const RESET_FLOOR_PERCENT = 2

/** 枠の使用率。リセットがあれば、リセット前の最大に今の値を足す。 */
export function windowUsed(peak: number, latest: number, beforeReset: number | undefined): number {
  return beforeReset === undefined ? peak : beforeReset + latest
}

/** 枠の最初のリセットの時刻と、その前の最大・今の値を引く。2回目以降のリセットは数えない。 */
async function windowUsage($: EngineInterface, resetsAt: number, period: Period, service: RateLimitService = 'claude-code'): Promise<{ latest: number; beforeReset?: number; resetAt?: number }> {
  const inWindow = { bool: { filter: [{ range: { 'seven_day.resets_at': { gte: resetsAt, lte: resetsAt, format: 'epoch_millis' } } }, rateLimitsOf(service)] } }
  const firstAt = async (filter: EsBody[]) => {
    const r = await search($, RATE_LIMIT_INDEX, { size: 0, query: { bool: { filter: [inWindow, ...filter] } }, aggs: { at: { min: { field: '@timestamp' } } } }, period)
    return (r.aggregations as { at: { value: number | null } }).at.value ?? undefined
  }

  const usedAt = (op: 'gte' | 'lte', percent: number) => ({ range: { 'seven_day.used_percentage': { [op]: percent } } })
  const highAt = await firstAt([usedAt('gte', RESET_AFTER_PERCENT)])
  const resetAt = highAt === undefined ? undefined : await firstAt([usedAt('lte', RESET_FLOOR_PERCENT), { range: { '@timestamp': { gt: highAt, format: 'epoch_millis' } } }])
  const r = await search(
    $,
    RATE_LIMIT_INDEX,
    {
      size: 1,
      sort: [{ '@timestamp': 'desc' }],
      _source: ['seven_day.used_percentage'],
      query: { bool: { filter: [inWindow] } },
      aggs: { before: { filter: { range: { '@timestamp': { lt: resetAt ?? 0, format: 'epoch_millis' } } }, aggs: { max: { max: { field: 'seven_day.used_percentage' } } } } },
    },
    period,
  )
  const latest = ((r.hits as { hits: Hit[] }).hits[0]?._source.seven_day as { used_percentage?: number } | undefined)?.used_percentage ?? 0
  if (resetAt === undefined) return { latest }
  const before = (r.aggregations as { before: { max: { value: number | null } } }).before.max.value ?? 0
  return { latest, beforeReset: before, resetAt }
}

/**
 * 7日枠を1本ずつ切り出し、その枠の消費と「使用率100%相当の総コスト」を出す。
 *
 * 枠の区切りは seven_day.resets_at から取る。100%相当は使用率と消費が比例すると仮定した線形推定で、実測値ではない。
 */
export async function rateLimitWindowCost($: EngineInterface, limit: number, period: Period): Promise<string> {
  const claude = await claudeWindowCost($, limit, period)
  if (claude === NO_RATE_LIMIT_INDEX) return claude
  const antigravity = await antigravityWindowUsage($, limit, period)
  return antigravity ? `${claude}\n\n${antigravity}` : claude
}

const windowsAgg = (limit: number) => ({
  terms: { field: 'seven_day.resets_at', size: limit, order: { _key: 'desc' } },
  aggs: {
    max_used: { max: { field: 'seven_day.used_percentage' } },
    min_used: { min: { field: 'seven_day.used_percentage' } },
    first_seen: { min: { field: '@timestamp' } },
    last_seen: { max: { field: '@timestamp' } },
  },
})

/** Antigravity（Gemini）の7日枠ごとの使用率とトークン消費。記録が無ければ空文字。 */
async function antigravityWindowUsage($: EngineInterface, limit: number, period: Period): Promise<string> {
  const r = await search($, RATE_LIMIT_INDEX, { size: 0, query: rateLimitsOf('antigravity'), aggs: { windows: windowsAgg(limit) } }, period)
  const windows = buckets(r.aggregations as Record<string, unknown>, 'windows')
  if (windows.length === 0) return ''
  const now = await $.clock.now()
  const lines = ['Antigravity（Gemini）の7日枠ごとの使用率とトークン消費(JST、単価が取れないので費用は出さない):', '']
  for (const w of windows) {
    const resetsAt = Number(w.key)
    const startsAt = resetsAt - 7 * 86_400_000
    const t = await search(
      $,
      LOG_INDEX,
      { size: 0, query: antigravityRequests({ gte: new Date(startsAt).toISOString(), lt: new Date(Math.min(resetsAt, now)).toISOString() }), aggs: { ...sumTokens, by_model: { terms: { field: 'attributes.model.keyword', size: 20 }, aggs: sumTokens } } },
      period,
    )
    const aggs = t.aggregations as Record<string, unknown>
    const { latest, beforeReset, resetAt } = await windowUsage($, resetsAt, period, 'antigravity')
    const used = windowUsed(value(w, 'max_used'), latest, beforeReset)
    lines.push(
      `枠 ${jstMinute(startsAt)} 〜 ${jstMinute(resetsAt)}`,
      `  観測できた使用率      ${value(w, 'min_used').toFixed(1)}% 〜 ${value(w, 'max_used').toFixed(1)}%（最新 ${latest.toFixed(1)}%）`,
      `  使用率の合計          ${used.toFixed(1)}%${resetAt === undefined ? '' : `（${jstMinute(resetAt).slice(5)} に ${RESET_FLOOR_PERCENT}% 以下へ戻ったので、その前の最大 ${beforeReset?.toFixed(1)}% を足した）`}`,
      `  記録があった範囲      ${jstMinute(value(w, 'first_seen')).slice(5)} 〜 ${jstMinute(value(w, 'last_seen')).slice(5)}（${(w.doc_count ?? 0).toLocaleString('en-US')} 点）`,
      `  期間内のトークン      ${tokenText(aggs as Bucket)}`,
      '  モデル別:',
      ...buckets(aggs, 'by_model').map(b => `    ${String(b.key).padEnd(32)} ${tokenText(b)}`),
      '',
    )
  }
  lines.push('※ Gemini の利用枠は Claude の利用枠と別物だ。Claude の消費・100%相当の推定には含めていない。')
  return lines.join('\n')
}

async function claudeWindowCost($: EngineInterface, limit: number, period: Period): Promise<string> {
  let windows: Bucket[]
  try {
    const r = await search(
      $,
      RATE_LIMIT_INDEX,
      {
        size: 0,
        query: rateLimitsOf('claude-code'),
        aggs: { windows: windowsAgg(limit) },
      },
      period,
    )
    windows = buckets(r.aggregations as Record<string, unknown>, 'windows')
  } catch (error) {
    if (error instanceof EsError && error.status === 404) return NO_RATE_LIMIT_INDEX
    throw error
  }

  if (windows.length === 0) return '7日枠の使用率の記録が無い(ステータスラインを出したセッションが無いか、記録が無効)。'
  const now = await $.clock.now()
  const lines = ['7日枠ごとの消費と、使用率100%相当の推定コスト(JST):', '']
  for (const w of windows) {
    const resetsAt = Number(w.key)
    const startsAt = resetsAt - 7 * 86_400_000
    const r = await search(
      $,
      LOG_INDEX,
      {
        size: 0,
        query: subscriptionRequests({ gte: new Date(startsAt).toISOString(), lt: new Date(Math.min(resetsAt, now)).toISOString() }),
        aggs: { by_model: { terms: { field: 'attributes.model.keyword', size: 20 }, aggs: { cost: { sum: { field: 'attributes.cost_usd' } } } } },
      },
      period,
    )
    const models = buckets(r.aggregations as Record<string, unknown>, 'by_model')
      .map(b => ({ model: String(b.key), cost: value(b, 'cost') }))
      .sort((a, b) => b.cost - a.cost)
    const total = models.reduce((n, m) => n + m.cost, 0)
    const maxUsed = value(w, 'max_used')
    const { latest, beforeReset, resetAt } = await windowUsage($, resetsAt, period)
    const used = windowUsed(maxUsed, latest, beforeReset)
    const usd = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    lines.push(
      `枠 ${jstMinute(startsAt)} 〜 ${jstMinute(resetsAt)}`,
      `  観測できた使用率      ${value(w, 'min_used').toFixed(1)}% 〜 ${maxUsed.toFixed(1)}%（最新 ${latest.toFixed(1)}%）`,
      `  使用率の合計          ${used.toFixed(1)}%${resetAt === undefined ? '' : `（${jstMinute(resetAt).slice(5)} に ${RESET_FLOOR_PERCENT}% 以下へ戻ったので、その前の最大 ${beforeReset?.toFixed(1)}% を足した）`}`,
      `  記録があった範囲      ${jstMinute(value(w, 'first_seen')).slice(5)} 〜 ${jstMinute(value(w, 'last_seen')).slice(5)}（${(w.doc_count ?? 0).toLocaleString('en-US')} 点）`,
      `  期間内の消費          ${usd(total)} USD相当`,
    )
    if (!used) {
      lines.push('  使用率が0%のため100%相当は推定できない', '')
      continue
    }

    const full = total / (used / 100)
    lines.push(`  使用率100%相当        ${usd(full)} USD相当`, `  使用率50%相当         ${usd(full / 2)} USD相当`, '  モデル別:', ...models.map(m => `    ${m.model.padEnd(32)} ${usd(m.cost).padStart(12)}`), '')
  }

  lines.push(
    '※ 100%相当は「使用率と消費が比例する」と仮定した線形推定だ。実測値として報告するな。',
    '※ 使用率はステータスラインを出したセッションで利用枠が動いたときだけ記録される。枠の終盤に記録が無いと、',
    '   使用率の合計が実際より低く出て、100%相当が過大になる。',
    '※ 使用率の合計は、枠の途中で 2% 以下へ戻ったら戻る前の最大を足した値だ。2回以上戻った枠は少なく出る。',
    '※ 消費は claude-sonnet-5 の 2026-08-22 13:20 より前を公式単価($2/$10系)へ補正済み。その期間のログ側は $3/$15 系で記録されている。',
  )
  return lines.join('\n')
}

const SAFETY_FIELDS = ['category', 'decision', 'decision_source', 'rule_source', 'tool_name', 'reason_code'] as const

/** バケットを「値: 件数」の行にする。 */
function countLines(list: Bucket[]): string[] {
  return list.map(b => `    ${String(b.key)}: ${b.doc_count ?? 0} 件`)
}

/** safety_event を仕組み・判定・判定の出どころ・設定元・ツール・理由の符号ごとに数える。 */
async function safetyEventCounts($: EngineInterface, period: Period): Promise<string[]> {
  const aggs = Object.fromEntries(SAFETY_FIELDS.map(f => [f, { terms: { field: `attributes.${f}.keyword`, size: 20 } }]))
  const r = await search($, LOG_INDEX, { size: 0, track_total_hits: true, query: { term: { event_name: 'safety_event' } }, aggs }, period)
  const total = (r.hits as { total: { value: number } }).total.value
  const lines = [`Claude Code が止めた・確認した呼び出し（safety_event）: ${total} 件`]
  if (total === 0) return [...lines, '  記録が無い（Claude Code 2.1.307 より前の期間か、権限ルール・hook 等で止まった呼び出しが無い）']
  for (const field of SAFETY_FIELDS) lines.push(`  ${field} 別:`, ...countLines(buckets(r.aggregations as Record<string, unknown>, field)))
  return lines
}

/** mod が止めた呼び出しを mod ごと・理由ごとに数える。 */
async function modDenialCounts($: EngineInterface, period: Period): Promise<string[]> {
  let r: Record<string, unknown>
  try {
    r = await search(
      $,
      DENIAL_INDEX,
      { size: 0, track_total_hits: true, query: { bool: { must_not: NOTE_PREFIXES.map(p => ({ prefix: { reason: p } })) } }, aggs: { by_mod: { terms: { field: 'mod', size: 50 }, aggs: { by_tool: { terms: { field: 'tool', size: 5 } }, by_reason: { terms: { field: 'reason', size: 5 } } } } } },
      period,
    )
  } catch (error) {
    if (error instanceof EsError && error.status === 404) return [`nt-developer の mod が止めた呼び出し: ${DENIAL_INDEX} インデックスがまだ無い（mod が初めて止めたときに作られる）`]
    throw error
  }

  const total = (r.hits as { total: { value: number } }).total.value
  const lines = [`nt-developer の mod が止めた呼び出し: ${total} 件`]
  for (const mod of buckets(r.aggregations as Record<string, unknown>, 'by_mod')) {
    const tools = buckets(mod, 'by_tool').map(t => `${String(t.key)} ${t.doc_count ?? 0}`).join(' / ')
    lines.push(`  ${String(mod.key)}: ${mod.doc_count ?? 0} 件（${tools}）`, ...buckets(mod, 'by_reason').map(b => `    ${b.doc_count ?? 0} 件: ${String(b.key)}`))
  }

  return lines
}

/** safety_event と mod の拒否を並べ、何がどれだけ呼び出しを止めているかを出す。 */
export async function blockedCalls($: EngineInterface, period: Period): Promise<string> {
  const lines = [...(await safetyEventCounts($, period)), '', ...(await modDenialCounts($, period))]
  lines.push(
    '',
    '※ safety_event には止めた hook の名前・権限ルールの文字列が入らない。どの設定から来たかは rule_source、どの判定かは reason_code で見ろ。',
    '※ safety_event は許可された確認（decision が accept）も含む。止めた件数は decision で絞れ。',
  )
  return lines.join('\n')
}

/** Elasticsearch に繋がり、ログがあるかを確かめる。 */
export async function checkEnv($: EngineInterface): Promise<string> {
  const r = await esRequest($, `/${LOG_INDEX}/_count`, undefined, 'GET', 3_000)
  const count = Number(r.count ?? 0)
  if (count === 0) return `ERROR: ${LOG_INDEX} にドキュメントが無い。/setup otel でセットアップ済みか、OTel Collectorが実際にログを送っているか確認しろ`
  return `OK: Elasticsearch は使用可能(${count} 件のログドキュメント)`
}

const INDEX_PREFIX = `.ds-${LOG_INDEX}-`
const FIELD_TYPES_SKIPPED = new Set(['object', 'nested', 'unmapped'])

/** 項目の型を「型(インデックス)」の形で並べる。全インデックスで同じ型なら型だけにする。 */
export function describeTypes(types: FieldCaps[string]): string {
  const kinds = Object.entries(types).filter(([t]) => !FIELD_TYPES_SKIPPED.has(t))
  const [only] = kinds
  if (kinds.length === 1 && only !== undefined && only[1].indices === undefined) return only[0]

  return kinds.map(([t, v]) => `${t}(${(v.indices ?? ['他すべて']).map(i => i.replace(INDEX_PREFIX, '')).join(', ')})`).join(' / ')
}

/** 集計できる項目名。keyword 型だけならそのまま、`.keyword` へ読み替えられるならその名前、どちらでもなければ undefined。 */
function aggregatableName(name: string, types: FieldCaps[string], keywords: ReadonlySet<string>): string | undefined {
  if (keywords.has(name)) return `${name}.keyword`
  const kinds = Object.keys(types).filter(t => !FIELD_TYPES_SKIPPED.has(t))

  return kinds.length === 1 && kinds[0] === 'keyword' ? name : undefined
}

/** 期間内にイベントが持つ属性を、件数・インデックスごとの型・集計できるなら値の上位3件で並べる。 */
export async function attributeFields($: EngineInterface, eventName: string, period: Period): Promise<string> {
  const caps = await attributeCaps($)
  const keywords = keywordFields(caps)
  const names = Object.keys(caps)
    .filter(n => Object.keys(caps[n] ?? {}).some(t => !FIELD_TYPES_SKIPPED.has(t)))
    .filter(n => !(n.endsWith('.keyword') && caps[n.slice(0, -'.keyword'.length)] !== undefined))
    .sort()
  const aggs = Object.fromEntries(
    names.map((n, i) => {
      const field = aggregatableName(n, caps[n] ?? {}, keywords)
      return [`f${i}`, { filter: { exists: { field: n } }, ...(field ? { aggs: { top: { terms: { field, size: 3 } } } } : {}) }]
    }),
  )
  const r = await search($, LOG_INDEX, { size: 0, query: { term: { event_name: eventName } }, aggs }, period)

  const result = (r.aggregations ?? {}) as Record<string, Bucket>
  const lines = [`${eventName} が持つ属性（件数降順、型はインデックスごと）:`]
  const rows = names.map((n, i) => ({ name: n, bucket: result[`f${i}`] })).filter(row => (row.bucket?.doc_count ?? 0) > 0)
  for (const { name, bucket } of rows.sort((a, b) => (b.bucket?.doc_count ?? 0) - (a.bucket?.doc_count ?? 0))) {
    const top = buckets(bucket ?? {}, 'top').map(b => `${String(b.key)} ${b.doc_count ?? 0}`)
    lines.push(`  ${name}: ${bucket?.doc_count ?? 0} 件 / ${describeTypes(caps[name] ?? {})}${top.length > 0 ? ` / 例: ${top.join(' / ')}` : ''}`)
  }

  if (rows.length === 0) lines.push('  期間内に該当する記録が無い（event_name の綴りか期間を見直せ）')

  return lines.join('\n')
}
