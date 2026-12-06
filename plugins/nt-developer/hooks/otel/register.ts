import type { EngineInterface, Register } from 'claude-code'
import { skillGateDenial } from '../shell/skill-gate'
import { LOG_INDEX, search, type Period } from './es'
import { readSession, SEARCH_TARGETS, searchConversation, type SearchTarget } from './conversation'
import { attributeFields, blockedCalls, checkEnv, costByAgentType, costByProject, rateLimitTimeline, rateLimitWindowCost } from './reports'
import { denied } from './denials'
import { replyLengthWeekly } from './reply-length'
import { runPanel } from './panels'
import { CATALOG, withNote } from './catalog'

const TOOL_NAME = 'mcp__nt-developer__otel_query'
const SEARCH_TOOL = 'mcp__nt-developer__otel_search'
const SESSION_TOOL = 'mcp__nt-developer__session_read'
/** 応答に載せる上限。超えた分は捨てて、その旨を添える。 */
const OUTPUT_LIMIT = 60_000

type OtelInput = { name?: string; panel?: string; body?: string; args?: string[]; from?: string; to?: string }
type SearchInput = { query?: string; target?: string; project?: string; size?: number; from?: string; to?: string }
type SessionInput = { session_id?: string; offset?: number }

const REPORTS = ['blocked_calls', 'check_env', 'cost_by_agent_type', 'cost_by_project', 'fields', 'rate_limit_timeline', 'rate_limit_window_cost', 'reply_length_weekly']

/** ツール内の集計を走らせる。名前が当たらなければ undefined。 */
async function runReport($: EngineInterface, name: string, args: string[], period: Period): Promise<string | undefined> {
  switch (name) {
    case 'blocked_calls':
      return blockedCalls($, period)
    case 'check_env':
      return checkEnv($)
    case 'cost_by_agent_type':
      return costByAgentType($, period)
    case 'cost_by_project':
      return costByProject($, period)
    case 'fields':
      return attributeFields($, args[0] ?? 'api_request', period)
    case 'rate_limit_timeline':
      return rateLimitTimeline($, Number(args[0] ?? 3), period)
    case 'rate_limit_window_cost':
      return rateLimitWindowCost($, Number(args[0] ?? 4), period)
    case 'reply_length_weekly':
      return replyLengthWeekly($, period)
    default:
      return undefined
  }
}

/** ダッシュボードのパネル・同梱の集計（`skills/otel-analysis/scripts/*.json` かツール内の集計）・渡された検索の本文のどれかで集計する。 */
async function query($: EngineInterface, input: OtelInput): Promise<string> {
  const period: Period = { from: input.from, to: input.to }
  if (input.panel !== undefined) return runPanel($, input.panel, period)
  if (input.body !== undefined) return JSON.stringify(await search($, LOG_INDEX, JSON.parse(input.body) as Record<string, unknown>, period), null, 2)
  if (input.name === undefined) return `panel（ダッシュボードのパネル名）か name（同梱の集計の名前）か body（検索の本文）を渡せ。同梱の集計は次のとおり。\n\n${CATALOG}`

  const name = input.name.replace(/\.(py|sh)$/, '')
  const report = await runReport($, name, input.args ?? [], period)
  if (report !== undefined) return withNote(name, report)

  const missing = `同梱の集計に ${input.name} は無い。次から選べ。\n\n${CATALOG}`
  if (!/^[\w-]+\.json$/.test(name)) return missing

  const path = `${$.plugin.root}/skills/otel-analysis/scripts/${name}`
  const body = await $.fs.read(path).catch(() => undefined)
  if (body === undefined) return missing

  return withNote(name, JSON.stringify(await search($, LOG_INDEX, JSON.parse(body) as Record<string, unknown>, period), null, 2))
}

async function searchTool($: EngineInterface, input: SearchInput): Promise<string> {
  if (input.query === undefined) return 'query（検索語句）を渡せ'
  if (input.target !== undefined && !SEARCH_TARGETS.includes(input.target as SearchTarget)) return `target は ${SEARCH_TARGETS.join(' / ')} のどれかを渡せ`

  return searchConversation($, input.query, { target: input.target as SearchTarget | undefined, project: input.project, size: input.size }, { from: input.from, to: input.to })
}

async function sessionTool($: EngineInterface, input: SessionInput): Promise<string> {
  if (input.session_id === undefined) return 'session_id を渡せ'
  return readSession($, input.session_id, input.offset ?? 0)
}

/** 応答を上限で切り、失敗は文で返す。 */
async function respond(run: Promise<string>): Promise<{ result: string }> {
  try {
    const output = await run

    return { result: output.length <= OUTPUT_LIMIT ? output : `${output.slice(0, OUTPUT_LIMIT)}\n…（${output.length - OUTPUT_LIMIT} 文字を省いた。size や集計の件数を絞って呼び直せ）` }
  } catch (error) {
    return { result: `失敗した: ${error instanceof Error ? error.message : String(error)}` }
  }
}

export async function startOtelQuery($: EngineInterface): Promise<void> {
  await $.tool.register({
    name: TOOL_NAME.split('__').at(-1) ?? TOOL_NAME,
    description: `ローカルの Elasticsearch の OTel ログを集計する。panel に Grafana ダッシュボードのパネル名（そのパネルの ES|QL をそのまま実行する）、name に同梱の集計（${REPORTS.join(' / ')} か scripts/ の .json）、または body に _search の本文（JSON 文字列）を渡す。from / to（ISO 8601、タイムゾーン付き）で期間を絞る。name / body の attributes.cost_usd は公式単価へ補正した値で集計され、text 型の属性は term・prefix・集約・sort で .keyword へ読み替えられる（panel はどちらもしない）。`,
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        panel: { type: 'string', description: 'Grafana ダッシュボードのパネルのタイトル' },
        body: { type: 'string' },
        args: { type: 'array', items: { type: 'string' }, description: 'rate_limit_timeline は日数（既定 3）、rate_limit_window_cost は枠の数（既定 4）、fields はイベント名（既定 api_request）' },
        from: { type: 'string' },
        to: { type: 'string' },
      },
    },
  })
  await $.tool.register({
    name: SEARCH_TOOL.split('__').at(-1) ?? SEARCH_TOOL,
    description: '過去の会話（ユーザーの発言・メインの返事・AskUserQuestion の答え）を日本語のあいまい検索で探し、1件1行（日時 JST・セッション ID・プロジェクト・種類・抜粋）で返す。中身は session_read で読む。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '検索語句' },
        target: { type: 'string', enum: SEARCH_TARGETS, description: '1種類に絞るときだけ渡す（発言 / 返事 / Ask の答え）' },
        project: { type: 'string', description: 'リポジトリ名' },
        size: { type: 'number', description: '件数。既定 20' },
        from: { type: 'string', description: 'ISO 8601、タイムゾーン付き' },
        to: { type: 'string', description: 'ISO 8601、タイムゾーン付き' },
      },
      required: ['query'],
    },
  })
  await $.tool.register({
    name: SESSION_TOOL.split('__').at(-1) ?? SESSION_TOOL,
    description: '1つのセッションの会話（ユーザーの発言・メインの返事・AskUserQuestion の答え・作業中の割り込みの発言）を時刻順に返す。長いときは途中で止まり、続きの offset を添える。',
    inputSchema: {
      type: 'object',
      properties: { session_id: { type: 'string' }, offset: { type: 'number', description: '続きから読むときに、前の応答が示した番号を渡す' } },
      required: ['session_id'],
    },
  })
}

export const register: Register = on => {
  on('tool.call', { tool: TOOL_NAME }, async ($, e) => {
    const gate = await skillGateDenial($, e.agentId, 'otelAnalysis', 'otel_query')
    if (gate !== undefined) return denied($, e, 'otel', gate)

    return respond(query($, e as unknown as OtelInput))
  })
  on('tool.call', { tool: SEARCH_TOOL }, async ($, e) => {
    const gate = await skillGateDenial($, e.agentId, 'otelAnalysis', 'otel_search')
    if (gate !== undefined) return denied($, e, 'otel', gate)

    return respond(searchTool($, e as unknown as SearchInput))
  })
  on('tool.call', { tool: SESSION_TOOL }, async ($, e) => respond(sessionTool($, e as unknown as SessionInput)))
}
