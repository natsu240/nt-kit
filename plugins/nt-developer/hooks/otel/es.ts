import type { EngineInterface } from 'claude-code'

export const ES_URL = 'http://localhost:9200'
export const LOG_INDEX = 'logs-generic.otel-default'
export const RATE_LIMIT_INDEX = 'claude-rate-limits'
export const DENIAL_INDEX = 'claude-hook-denials'

// この時刻より前の claude-sonnet-5 の cost_usd は、内部単価が公式単価の 1.5 倍で計算されている。
const SONNET_5_OVERPRICED_UNTIL_MS = Date.parse('2026-08-22T13:20:00+09:00')
const COST_FIELD = 'attributes.cost_usd'
const OFFICIAL_COST_FIELD = 'cost_usd_official'
const OFFICIAL_COST_SCRIPT = `
double c = 0;
if (doc.containsKey('attributes.cost_usd') && doc['attributes.cost_usd'].size() > 0) { c = doc['attributes.cost_usd'].value; }
if (doc.containsKey('attributes.model.keyword') && doc['attributes.model.keyword'].size() > 0
    && doc['attributes.model.keyword'].value == 'claude-sonnet-5'
    && doc['@timestamp'].value.toInstant().toEpochMilli() < params.until) { c = c / 1.5; }
emit(c);
`

export type Period = { from?: string; to?: string }
export type EsBody = Record<string, unknown>

const ANTIGRAVITY_REQUEST = [{ term: { 'resource.attributes.service.name': 'antigravity' } }, { term: { 'resource.attributes.service.name.keyword': 'antigravity' } }]
const ANTIGRAVITY_RATE_LIMIT = [{ term: { service: 'antigravity' } }, { term: { 'service.keyword': 'antigravity' } }]

/** 期間内の Claude の api_request を絞る条件。Antigravity の api_request は Claude の利用枠を使わないので除く。 */
export function subscriptionRequests(range: EsBody): EsBody {
  return { bool: { filter: [{ term: { event_name: 'api_request' } }, { range: { '@timestamp': range } }], must_not: ANTIGRAVITY_REQUEST } }
}

/** 期間内の Antigravity の api_request を絞る条件。 */
export function antigravityRequests(range: EsBody): EsBody {
  return { bool: { filter: [{ term: { event_name: 'api_request' } }, { range: { '@timestamp': range } }, { bool: { should: ANTIGRAVITY_REQUEST, minimum_should_match: 1 } }] } }
}

export type RateLimitService = 'claude-code' | 'antigravity'

/** claude-rate-limits のうち、その service の記録を絞る条件。service が無い記録は Claude Code のもの。 */
export function rateLimitsOf(service: RateLimitService): EsBody {
  return service === 'antigravity' ? { bool: { should: ANTIGRAVITY_RATE_LIMIT, minimum_should_match: 1 } } : { bool: { must_not: ANTIGRAVITY_RATE_LIMIT } }
}

/** 検索の本文の cost_usd を公式単価へ補正した値に置き換え、期間を渡されたら条件を足す。検索でない本文（PIT を閉じる等）には期間を渡すな。 */
export function prepare(body: EsBody, period?: Period): EsBody {
  let out = body
  const text = JSON.stringify(body)
  if (text.includes(COST_FIELD)) {
    out = JSON.parse(text.replaceAll(COST_FIELD, OFFICIAL_COST_FIELD)) as EsBody
    out.runtime_mappings = {
      ...((out.runtime_mappings as Record<string, unknown> | undefined) ?? {}),
      [OFFICIAL_COST_FIELD]: { type: 'double', script: { source: OFFICIAL_COST_SCRIPT, params: { until: SONNET_5_OVERPRICED_UNTIL_MS } } },
    }
  }
  const bounds = { ...(period?.from ? { gte: period.from } : {}), ...(period?.to ? { lt: period.to } : {}) }
  if (Object.keys(bounds).length > 0) out = { ...out, query: { bool: { filter: [out.query ?? { match_all: {} }, { range: { '@timestamp': bounds } }] } } }
  return out
}

export class EsError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

const readyTemplates = new Set<string>()

/** 時間内に返った状態コード。繋がらない・時間切れなら undefined。 */
async function statusOf($: EngineInterface, path: string, init: { method: string; body?: string }, timeoutMs: number): Promise<number | undefined> {
  const request = $.http.fetch(`${ES_URL}${path}`, { ...init, headers: { 'Content-Type': 'application/json' } }).catch(() => undefined)
  const r = await Promise.race([request, $.clock.sleep(timeoutMs).then(() => undefined)])
  return r?.status
}

/** インデックスの型をテンプレートで先に決める（無いと Elasticsearch が型を推測し、数値が丸められ文字列が kuromoji で分解される）。置けなければ次の呼び出しでやり直す。 */
export async function ensureIndexTemplate($: EngineInterface, index: string, templatePath: string): Promise<void> {
  if (readyTemplates.has(index)) return
  const path = `/_index_template/${index}`
  const probe = await statusOf($, path, { method: 'GET' }, 2_000)
  if (probe === 200) {
    readyTemplates.add(index)
    return
  }
  if (probe !== 404) return
  const body = await $.fs.read(`${$.plugin.root}/${templatePath}`)
  if ((await statusOf($, path, { method: 'PUT', body }, 5_000)) === 200) readyTemplates.add(index)
}

/** Elasticsearch へ JSON を送る。`$.http.fetch` は打ち切りの指定を持たないので、時間内に返らなければ失敗にする。 */
export async function esRequest($: EngineInterface, path: string, body?: EsBody, method = 'POST', timeoutMs = 60_000): Promise<Record<string, unknown>> {
  const request = $.http.fetch(`${ES_URL}${path}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  const r = await Promise.race([request.catch(() => undefined), $.clock.sleep(timeoutMs).then(() => 'timeout' as const)])
  if (r === 'timeout') throw new EsError(`Elasticsearch が ${timeoutMs / 1000} 秒以内に返さなかった`, 0)
  if (r === undefined) throw new EsError(`Elasticsearch に接続できない（${ES_URL}）。'bash ~/.claude/otel/compose.sh up -d' でコンテナを起動しろ`, 0)
  if (!r.ok) throw new EsError(`Elasticsearch が ${r.status} を返した: ${r.text.slice(0, 400)}`, r.status)
  return JSON.parse(r.text) as Record<string, unknown>
}

const KEYWORD_QUERIES = new Set(['term', 'terms', 'prefix', 'wildcard'])
const ATTRIBUTE_PREFIXES = ['attributes.', 'resource.attributes.']
// この時間ごとに一覧を引き直す（ロールオーバーで新しいインデックスの型が増える）。
const KEYWORD_FIELDS_TTL_MS = 3_600_000
let keywordFieldsCache: { at: number; fields: ReadonlySet<string> } | undefined

export type FieldCaps = Record<string, Record<string, { indices?: string[] }>>

/**
 * `.keyword` へ読み替える属性の一覧。text 型を持つ属性のうち、text 型のインデックスでは必ず `.keyword` を持ち、ほかのインデックスでは keyword 型のものを選ぶ。
 *
 * text 型の属性を集約すると該当シャードが失敗し、term で引くと黙って0件になる。
 */
export function keywordFields(caps: FieldCaps): Set<string> {
  const out = new Set<string>()
  for (const [name, types] of Object.entries(caps)) {
    const kinds = Object.keys(types).filter(t => t !== 'unmapped')
    if (!kinds.includes('text') || kinds.some(t => t !== 'text' && t !== 'keyword')) continue
    const sub = caps[`${name}.keyword`]
    if (sub === undefined || Object.keys(sub).some(t => t !== 'keyword' && t !== 'unmapped')) continue
    const withoutText = new Set([...(types.keyword?.indices ?? []), ...(types.unmapped?.indices ?? [])])
    if ((sub.unmapped?.indices ?? []).every(i => withoutText.has(i))) out.add(name)
  }

  return out
}

/** 属性の項目ごとの型を、どのインデックスに無いかも含めて引く。 */
export async function attributeCaps($: EngineInterface): Promise<FieldCaps> {
  const r = await esRequest($, `/${LOG_INDEX}/_field_caps?fields=${ATTRIBUTE_PREFIXES.map(p => `${p}*`).join(',')}&include_unmapped=true`, undefined, 'GET', 10_000)

  return (r.fields ?? {}) as FieldCaps
}

/** 読み替えの一覧を引く。引けなければ空にし、次の呼び出しで引き直す。 */
async function cachedKeywordFields($: EngineInterface): Promise<ReadonlySet<string>> {
  const now = await $.clock.now()
  if (keywordFieldsCache !== undefined && now - keywordFieldsCache.at < KEYWORD_FIELDS_TTL_MS) return keywordFieldsCache.fields

  try {
    const fields = keywordFields(await attributeCaps($))
    keywordFieldsCache = { at: now, fields }

    return fields
  } catch {
    return new Set()
  }
}

/** オブジェクトのキーを visit で置き換える。オブジェクトでなければそのまま返す。 */
function renameKeys(node: unknown, visit: (name: string) => string): unknown {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) return node
  return Object.fromEntries(Object.entries(node).map(([k, v]) => [visit(k), v]))
}

/** sort の1要素（項目名の文字列か、項目名をキーにしたオブジェクト）の項目名を visit で置き換える。 */
function renameSort(node: unknown, visit: (name: string) => string): unknown {
  return typeof node === 'string' ? visit(node) : renameKeys(node, visit)
}

/** term・terms・prefix・wildcard の検索キー、集約の field、sort のキーにある項目名を visit で置き換える。Painless・runtime_mappings・exists の中は触らない（exists を `.keyword` で引くと ignore_above を超える値を数え落とす）。 */
function mapKeywordTargets(node: unknown, visit: (name: string) => string, inAggs = false): unknown {
  if (Array.isArray(node)) return node.map(n => mapKeywordTargets(n, visit, inAggs))
  if (node === null || typeof node !== 'object') return node

  const out: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(node)) {
    if (key === 'script' || key === 'runtime_mappings' || key === 'exists') out[key] = child
    else if (KEYWORD_QUERIES.has(key)) out[key] = mapKeywordTargets(renameKeys(child, visit), visit, inAggs)
    else if (key === 'sort') out[key] = Array.isArray(child) ? child.map(s => renameSort(s, visit)) : renameSort(child, visit)
    else if (key === 'field' && inAggs && typeof child === 'string') out[key] = visit(child)
    else out[key] = mapKeywordTargets(child, visit, inAggs || key === 'aggs' || key === 'aggregations')
  }

  return out
}

/** 一覧にある属性へ `.keyword` を足す。全文検索（match 等）は触らない。 */
export function useKeywordFields(body: EsBody, fields: ReadonlySet<string>): EsBody {
  return mapKeywordTargets(body, name => (fields.has(name) ? `${name}.keyword` : name)) as EsBody
}

/** 読み替えの対象になりうる属性名が本文にあるときだけ、一覧を引いて読み替える。 */
export async function withKeywordFields($: EngineInterface, body: EsBody): Promise<EsBody> {
  let found = false
  mapKeywordTargets(body, name => {
    if (ATTRIBUTE_PREFIXES.some(p => name.startsWith(p)) && !name.endsWith('.keyword')) found = true
    return name
  })

  return found ? useKeywordFields(body, await cachedKeywordFields($)) : body
}

/** シャードの一部が失敗した検索の結果は欠けているので、理由を添えて失敗にする。 */
export function assertShards(result: Record<string, unknown>): Record<string, unknown> {
  const shards = result._shards as { failed?: number; failures?: { reason?: { reason?: string; caused_by?: { reason?: string } } }[] } | undefined
  if ((shards?.failed ?? 0) === 0) return result

  const reasons = [...new Set((shards?.failures ?? []).map(f => f.reason?.caused_by?.reason ?? f.reason?.reason ?? '理由なし'))]
  throw new EsError(`Elasticsearch の ${shards?.failed} シャードで検索が失敗し、結果が欠けている: ${reasons.join(' / ').slice(0, 400)}`, 0)
}

/** 補正と期間を足し、text 型の属性を `.keyword` へ読み替えて _search を投げる。 */
export async function search($: EngineInterface, index: string, body: EsBody, period?: Period): Promise<Record<string, unknown>> {
  return assertShards(await esRequest($, `/${index}/_search`, await withKeywordFields($, prepare(body, period))))
}
