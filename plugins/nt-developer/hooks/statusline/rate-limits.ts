import type { EngineInterface, HttpInit, HttpResponse, SessionRateLimit } from 'claude-code'
import { subscriptionRequests } from '../otel/es'

export type RateLimit = { percent: number; resetsAt?: number }

// weekday・weekend は勤務日・休みの日の値。store に保存済みの値と合わせるため名前を変えない
type Split = { reset: number; checkedAt: number; weekday?: number; weekend?: number; offDays?: string[] }
type Trace = { reset: number; lastTs: number; lastPct: number; weekdayUsed: number; weekendUsed: number }

const ES_URL = 'http://localhost:9200'
const ES_INDEX = 'logs-generic.otel-default'
const RATE_LIMIT_INDEX = 'claude-rate-limits'
const DAYS_OFF_INDEX = 'claude-days-off'
const SPLIT_KEY = 'statusline.weekdaySplit'
const TRACE_KEY = 'statusline.weekTrace'
const SPLIT_TTL_SECONDS = 30
const FIVE_HOURS = 18_000
const WEEK = 604_800
const DAY = 86_400

const ES_TIMEOUT_MS = 2_000

const isWeekdayDate = (date: Date) => date.getDay() >= 1 && date.getDay() <= 5
const localDay = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
/** 休みの日の一覧があればそれに無い日を、無ければ月〜金を勤務日にする。 */
const isWorkdayDate = (date: Date, offDays?: ReadonlySet<string>) => (offDays ? !offDays.has(localDay(date)) : isWeekdayDate(date))
const isoSeconds = (epochSeconds: number) => new Date(epochSeconds * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z')

/** Elasticsearch へ問い合わせる。`$.http.fetch` は打ち切りの指定を持たないので、時間内に返らなければ undefined にする。 */
function fetchEs($: EngineInterface, url: string, init?: HttpInit, timeoutMs = ES_TIMEOUT_MS): Promise<HttpResponse | undefined> {
  return Promise.race([$.http.fetch(url, init).catch(() => undefined), $.clock.sleep(timeoutMs).then(() => undefined)])
}

/** 経過時間の割合で枠の終わりの使用率を見積もる。経過が1分未満なら見積もらない。 */
export function projectPercent(percent: number, elapsedSeconds: number, windowSeconds: number): number | undefined {
  if (elapsedSeconds < 60) return undefined
  return Math.round((percent * windowSeconds) / elapsedSeconds)
}

/** 5時間枠の終わりの使用率の見積もり。 */
export function projectFiveHour(limit: RateLimit, now: number): number | undefined {
  if (limit.resetsAt === undefined) return undefined
  return projectPercent(limit.percent, now - (limit.resetsAt - FIVE_HOURS), FIVE_HOURS)
}

/** start から end までのうち、この Mac のタイムゾーンで勤務日に当たる秒数。 */
export function workdaySeconds(start: number, end: number, offDays?: ReadonlySet<string>): number {
  if (end <= start) return 0
  const midnight = new Date(start * 1000)
  midnight.setHours(0, 0, 0, 0)
  let total = 0
  for (let cursor = midnight.getTime() / 1000; cursor < end; cursor += DAY) {
    if (!isWorkdayDate(new Date(cursor * 1000), offDays)) continue
    total += Math.min(cursor + DAY, end) - Math.max(cursor, start)
  }
  return total
}

/** start の日の 0:00 から end までの休みの日を claude-days-off から読む。インデックスが無いか1件も無ければ 'empty'、繋がらない・読めなければ undefined。 */
async function queryDaysOff($: EngineInterface, start: number, end: number): Promise<string[] | 'empty' | undefined> {
  const midnight = new Date(start * 1000)
  midnight.setHours(0, 0, 0, 0)
  // post_filter は hits.total に効かないので、total でインデックス全体が空かを見分けられる
  const query = { size: 31, track_total_hits: true, post_filter: { range: { day: { gte: isoSeconds(midnight.getTime() / 1000), lt: isoSeconds(end) } } } }
  const r = await fetchEs($, `${ES_URL}/${DAYS_OFF_INDEX}/_search`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(query),
  })
  if (r?.status === 404) return 'empty'
  if (!r?.ok) return undefined
  try {
    const hits = (JSON.parse(r.text) as { hits?: { total?: { value: number }; hits?: { _source: { day: string } }[] } }).hits
    if (hits?.total?.value === 0) return 'empty'
    if (!Array.isArray(hits?.hits)) return undefined
    return hits.hits.map(h => h._source.day.slice(0, 10))
  } catch {
    return undefined
  }
}

/** 週の始まりから今までのサブスクリプションの消費（cost_usd）を、Elasticsearch で勤務日と休みの日に分けて集計する。 */
async function queryWorkdaySplit($: EngineInterface, start: number, end: number, offDays?: ReadonlySet<string>): Promise<{ weekday: number; weekend: number } | undefined> {
  const query = {
    size: 0,
    query: subscriptionRequests({ gte: isoSeconds(start), lt: isoSeconds(end) }),
    aggs: {
      by_day: {
        date_histogram: { field: '@timestamp', calendar_interval: 'day', time_zone: 'Asia/Tokyo', format: 'yyyy-MM-dd' },
        aggs: { total_cost: { sum: { field: 'attributes.cost_usd' } } },
      },
    },
  }
  const r = await fetchEs($, `${ES_URL}/${ES_INDEX}/_search`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(query),
  })
  if (!r) return undefined
  try {
    const buckets = (JSON.parse(r.text) as { aggregations?: { by_day?: { buckets?: { key_as_string: string; total_cost: { value: number | null } }[] } } })
      .aggregations?.by_day?.buckets
    if (!Array.isArray(buckets)) return undefined
    let workday = 0
    let offDay = 0
    for (const b of buckets) {
      const [y = 0, m = 1, d = 1] = b.key_as_string.split('-').map(Number)
      if (isWorkdayDate(new Date(y, m - 1, d), offDays)) workday += b.total_cost.value ?? 0
      else offDay += b.total_cost.value ?? 0
    }
    return { weekday: workday, weekend: offDay }
  } catch {
    return undefined
  }
}

/** Elasticsearch に消費が無い週の代わりに、描くたびの増分をその時点が勤務日か休みの日かで積み上げる。 */
export function advanceTrace(
  previous: Trace | undefined,
  args: { reset: number; now: number; percent: number; elapsedWorkday: number; elapsedTotal: number; offDays?: ReadonlySet<string> },
): Trace {
  const { reset, now, percent } = args
  let workdayUsed: number
  let offDayUsed: number
  if (previous && previous.reset === reset) {
    const delta = percent - previous.lastPct
    const isGrowing = now > previous.lastTs && delta > 0
    const isWorkday = isWorkdayDate(new Date(now * 1000), args.offDays)
    workdayUsed = previous.weekdayUsed + (isGrowing && isWorkday ? delta : 0)
    offDayUsed = previous.weekendUsed + (isGrowing && !isWorkday ? delta : 0)
  } else if (args.elapsedTotal > 0) {
    workdayUsed = (percent * args.elapsedWorkday) / args.elapsedTotal
    offDayUsed = Math.max(0, percent - workdayUsed)
  } else {
    workdayUsed = 0
    offDayUsed = 0
  }
  workdayUsed = Math.min(workdayUsed, percent)
  const cap = percent - workdayUsed
  if (offDayUsed > cap) offDayUsed = Math.max(0, cap)
  return { reset, lastTs: now, lastPct: percent, weekdayUsed: workdayUsed, weekendUsed: offDayUsed }
}

/** 7日枠の終わりの使用率を、勤務日の消費ペースだけで残りの勤務日ぶん伸ばして見積もる。 */
export async function projectSevenDay($: EngineInterface, limit: RateLimit, now: number): Promise<number | undefined> {
  if (limit.resetsAt === undefined) return undefined
  const reset = limit.resetsAt
  const weekStart = reset - WEEK
  let split = (await $.store.get(SPLIT_KEY)) as Split | undefined
  if (split?.reset !== reset || now - split.checkedAt > SPLIT_TTL_SECONDS) {
    const read = await queryDaysOff($, weekStart, reset)
    const kept: Partial<Split> = split?.reset === reset ? split : {}
    const latest = read === undefined ? kept.offDays : read === 'empty' ? undefined : read
    const fresh = await queryWorkdaySplit($, weekStart, now, latest && new Set(latest))
    split = { ...kept, ...fresh, offDays: latest, reset, checkedAt: now }
    await $.store.set(SPLIT_KEY, split)
  }
  const offDays = split.offDays && new Set(split.offDays)
  const elapsedWorkday = workdaySeconds(weekStart, now, offDays)
  const remainingWorkday = workdaySeconds(now, reset, offDays)

  let workdayUsed: number
  const total = (split.weekday ?? 0) + (split.weekend ?? 0)
  if (total > 0) {
    workdayUsed = (limit.percent * (split.weekday ?? 0)) / total
  } else {
    const trace = advanceTrace((await $.store.get(TRACE_KEY)) as Trace | undefined, {
      reset,
      now,
      percent: limit.percent,
      elapsedWorkday,
      elapsedTotal: now - weekStart,
      offDays,
    })
    await $.store.set(TRACE_KEY, trace)
    workdayUsed = trace.weekdayUsed
  }
  if (elapsedWorkday < 60) return undefined
  return Math.round(limit.percent + (workdayUsed / elapsedWorkday) * remainingWorkday)
}

/** Claude Code が返した利用枠から、5時間枠と7日枠を取り出す。リセット時刻は epoch 秒。 */
export function limitsOf(rateLimits: readonly SessionRateLimit[]): { fiveHour?: RateLimit; sevenDay?: RateLimit } {
  const limitOf = (kind: string): RateLimit | undefined => {
    const limit = rateLimits.find(l => l.kind === kind)
    if (!limit) return undefined
    return { percent: limit.percentUsed, ...(limit.resetsAt ? { resetsAt: Math.floor(Date.parse(limit.resetsAt) / 1000) } : {}) }
  }
  const fiveHour = limitOf('five_hour')
  const sevenDay = limitOf('seven_day')
  return { ...(fiveHour ? { fiveHour } : {}), ...(sevenDay ? { sevenDay } : {}) }
}

/** 利用枠の使用率を Elasticsearch に残す。 */
export async function recordRateLimits(
  $: EngineInterface,
  args: { now: number; project: string; sessionId: string; model: string; version: string; fiveHour?: RateLimit; sevenDay?: RateLimit },
): Promise<void> {
  const { fiveHour, sevenDay } = args
  if (!fiveHour && !sevenDay) return

  const doc: Record<string, unknown> = { '@timestamp': isoSeconds(args.now), project: args.project, session_id: args.sessionId, model: args.model }
  if (args.version) doc.version = args.version
  if (fiveHour) doc.five_hour = limitDoc(fiveHour)
  if (sevenDay) doc.seven_day = limitDoc(sevenDay)
  await fetchEs($, `${ES_URL}/${RATE_LIMIT_INDEX}/_doc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(doc),
  })
}

const limitDoc = (limit: RateLimit) => ({ used_percentage: limit.percent, ...(limit.resetsAt === undefined ? {} : { resets_at: limit.resetsAt }) })

export const RATE_LIMIT_TEMPLATE = 'hooks/statusline/rate-limits-index-template.json'
