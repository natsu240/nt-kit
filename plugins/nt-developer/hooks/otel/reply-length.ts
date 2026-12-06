import type { EngineInterface } from 'claude-code'
import { MAIN_QUERY_SOURCE, timestamp } from './conversation'
import type { Period } from './es'
import { allHits, JST_OFFSET_MS, jstMinute } from './reports'

type Source = Record<string, unknown>
type Hit = { _source: Source }

/** 集計の1件。発言は prompt、応答は promptId と length を持つ。 */
export type Prompt = { at: number; sessionId: string; project: string; text: string }
export type Response = { at: number; promptId: string; length: number }
export type WeekRow = { start: number; prompts: number; complaints: Prompt[]; p50: number; p90: number }

const DAY_MS = 86_400_000
const WEEKS = 6
const SESSION_LIMIT = 20

/** 無人の実行が書くプロジェクト。job 付きの実行と、Orca の bot のフォルダ（~/.orca/bots の下）で動いた実行と合わせて数えない。 */
const UNATTENDED_PROJECTS = ['automations']

/** 発言のうち、本人の言葉でない部分（貼り付け・別セッションの伝言・通知・引用の行）。 */
const NOT_OWN_WORDS = [/<pasted_content[^>]*>[\s\S]*?<\/pasted_content[^>]*>/g, /<cross-session-message[\s\S]*?<\/cross-session-message>/g, /<task-notification>[\s\S]*?<\/task-notification>/g, /^>.*$/gm]

/** mod・引き継ぎが発言として送る文。全体が本人の言葉でない。 */
const GENERATED_PROMPT = /^(?:The [\w-]+ plugin sent a message:|まず Skill ツールで)/

/** 応答の長さ・量に触れた言い回し。見た目・書式（改行・見やすさ）の不満は含めない。 */
const LENGTH_WORDS = /長すぎ|長い(?:な|よ|わ|って|ん|ね|$|[。、？?！!])|長ったらし|長々|長文|文章量|情報量|書きすぎ|多すぎて読|(?:文章|文字|md|コメント)[がの]?多すぎ|オーバードキュメ|読みにく|読む気|簡潔に|短くしろ|短くして|一言で|冗長(?!化|構成)|いらねえ情報/m

/** 長さでなく時間の長さに触れた言い回し。 */
const TIME_WORDS = /時間|[0-9０-９何]+分|秒|経過|かか[るっ]|遅|待|デプロイ|往復|何回/

const source = (hit: Hit) => hit._source
const attrs = (s: Source) => (s.attributes ?? {}) as Source
const resource = (s: Source) => ((s.resource as { attributes?: Source } | undefined)?.attributes ?? {}) as Source

/** 本人の言葉で、応答の長さへの不満を言っているか。 */
export function isLengthComplaint(prompt: string): boolean {
  if (GENERATED_PROMPT.test(prompt)) return false

  const own = NOT_OWN_WORDS.reduce((text, pattern) => text.replace(pattern, ''), prompt)
  if (!LENGTH_WORDS.test(own)) return false

  return !(/長すぎ|長い/.test(own) && TIME_WORDS.test(own))
}

/** Orca の bot のフォルダ名。無ければ空。 */
async function botFolders($: EngineInterface): Promise<string[]> {
  try {
    return (await $.fs.list(`${(await $.env.get('HOME')) ?? ''}/.orca/bots`)).filter(e => e.kind === 'dir').map(e => e.name)
  } catch {
    return []
  }
}

/** at を含む週（JST の月曜 0:00 始まり）の始まり。 */
export function weekStart(at: number): number {
  const jst = at + JST_OFFSET_MS
  const day = new Date(jst).getUTCDay()
  const midnight = jst - (jst % DAY_MS)

  return midnight - ((day + 6) % 7) * DAY_MS - JST_OFFSET_MS
}

/** 昇順に並べた値の、最も近い順位の百分位。 */
const percentile = (sorted: readonly number[], p: number) => (sorted.length === 0 ? 0 : (sorted[Math.ceil(p * sorted.length) - 1] ?? 0))

/** 発言と応答を週ごとの行にする。応答は発言ごとに足し、最初の応答の週に数える。 */
export function weeklyRows(prompts: readonly Prompt[], responses: readonly Response[], starts: readonly number[]): WeekRow[] {
  const perPrompt = new Map<string, { at: number; length: number }>()
  for (const r of responses) {
    const entry = perPrompt.get(r.promptId) ?? { at: r.at, length: 0 }
    perPrompt.set(r.promptId, { at: Math.min(entry.at, r.at), length: entry.length + r.length })
  }

  return starts.map(start => {
    const inWeek = (at: number) => weekStart(at) === start
    const weekPrompts = prompts.filter(p => inWeek(p.at))
    const lengths = [...perPrompt.values()].filter(r => inWeek(r.at)).map(r => r.length).sort((a, b) => a - b)

    return { start, prompts: weekPrompts.length, complaints: weekPrompts.filter(p => isLengthComplaint(p.text)), p50: percentile(lengths, 0.5), p90: percentile(lengths, 0.9) }
  })
}

/** 発言100件あたりの、長さへの不満の数。 */
export const complaintRate = (row: WeekRow) => (row.prompts === 0 ? 0 : (row.complaints.length / row.prompts) * 100)

const date = (ms: number) => jstMinute(ms).slice(5, 10).replace('-', '/')

/** 週ごとの表と、直近の週に長さの不満を言ったセッションを、bot のチャットにそのまま出せる文面にする。発言の本文は外へ出さない。 */
export function formatReport(rows: readonly WeekRow[]): string {
  const lines = ['**Claude の応答の長さ（週ごと、JST の月曜始まり）**', '```', '週        発言  不満/100件  応答p50  応答p90']
  for (const r of rows) lines.push(`${date(r.start)}〜  ${String(r.prompts).padStart(5)}  ${complaintRate(r).toFixed(2).padStart(10)}  ${String(r.p50).padStart(7)}  ${String(r.p90).padStart(7)}`)
  lines.push('```')

  const latest = rows.at(-1)
  if (latest === undefined || latest.complaints.length === 0) return [...lines, '直近の週に長さの不満は無かった。'].join('\n')

  const sessions = [...new Map(latest.complaints.map(p => [p.sessionId, p])).values()].slice(0, SESSION_LIMIT)
  lines.push('', `${date(latest.start)}〜 の週に長さの不満を言ったセッション（中身は session_read で読み、直すかは /gripe で決める）:`)
  for (const p of sessions) lines.push(`- ${jstMinute(p.at)} ${p.project} ${p.sessionId}`)

  return lines.join('\n')
}

/** 期間の終わり（無ければ今）を含む週の手前までの、直近6週の発言と応答を集計する。 */
export async function replyLengthWeekly($: EngineInterface, period: Period): Promise<string> {
  const end = weekStart(period.to === undefined ? await $.clock.now() : Date.parse(period.to))
  const starts = Array.from({ length: WEEKS }, (_, i) => end - (WEEKS - i) * 7 * DAY_MS)
  const range = { range: { '@timestamp': { gte: new Date(starts[0] ?? end).toISOString(), lt: new Date(end).toISOString() } } }

  const promptHits = await allHits($, { bool: { filter: [{ term: { event_name: 'user_prompt' } }, range] } }, ['@timestamp', 'attributes.prompt', 'attributes.session.id', 'resource.attributes.project', 'resource.attributes.job'])
  const projects = [...UNATTENDED_PROJECTS, ...(await botFolders($))]
  const unattended = (s: Source) => resource(s).job !== undefined || projects.includes(String(resource(s).project ?? ''))
  const prompts = promptHits.map(source).filter(s => !unattended(s)).map(s => ({
    at: timestamp(s),
    sessionId: String(attrs(s)['session.id'] ?? '?'),
    project: String(resource(s).project ?? '?'),
    text: String(attrs(s).prompt ?? ''),
  }))

  const responseHits = await allHits($, { bool: { filter: [{ term: { event_name: 'assistant_response' } }, MAIN_QUERY_SOURCE, range] } }, ['@timestamp', 'attributes.prompt.id', 'attributes.response_length', 'resource.attributes.project', 'resource.attributes.job'])
  const responses = responseHits.map(source).filter(s => !unattended(s) && attrs(s)['prompt.id'] !== undefined).map(s => ({
    at: timestamp(s),
    promptId: String(attrs(s)['prompt.id']),
    length: Number(attrs(s).response_length ?? 0),
  }))

  return formatReport(weeklyRows(prompts, responses, starts))
}
