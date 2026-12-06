import type { EngineInterface, TurnStepInput, TurnStepResult, TurnUsage } from 'claude-code'
import { INTERNAL_SEARCH } from '../doc-search/rules'
import { pause } from '../shell/process'

export type AgentAnswer = { answer: string; usage: TurnUsage | undefined; reason: string; agentId?: string }

/** 起動した agent の最後の答え。turn.complete の hook が書き込み、待つ側が読む。 */
export const answers = new Map<string, AgentAnswer>()

/** 中止したレビューが起動した agent。register の hook が、次のモデルへのリクエストとツール呼び出しを止める。 */
export const cancelledAgents = new Set<string>()

/** レビューの中止。ユーザーが止めた・レビューの agent が止められたときに投げる。 */
export class ReviewCancelled extends Error {}

export function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new ReviewCancelled(String(signal.reason))
}

/** 中止した agent のモデルへのリクエストに、送らずに返す答え（ツールを呼ばずに終わる）。それ以外の agent には undefined。 */
export function cancelledStep(e: Pick<TurnStepInput, 'turnId' | 'index' | 'agentId'>): TurnStepResult | undefined {
  if (!e.agentId || !cancelledAgents.has(e.agentId)) return undefined
  return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null }
}

/** 中止した agent のツール呼び出しか。 */
export function isCancelledCall(e: { agentId?: string }): boolean {
  return e.agentId !== undefined && cancelledAgents.has(e.agentId)
}

function cancelAgent(agentId: string): void {
  cancelledAgents.add(agentId)
  answers.delete(agentId)
}

export const AGENT_NAMES = ['deep-review-macro', 'deep-review-reviewer', 'deep-review-verifier', 'deep-review-runtime', 'deep-review-browser', 'rules-check'] as const
export type AgentName = (typeof AGENT_NAMES)[number]

export const ROLE_TOOLS: Record<Exclude<AgentName, 'deep-review-macro'>, string[]> = {
  'deep-review-reviewer': ['Read', 'Grep', 'Glob', 'Bash', 'WebFetch', 'ToolSearch'],
  'deep-review-verifier': ['Read', 'Grep', 'Glob', 'Bash', 'WebFetch', 'ToolSearch'],
  'deep-review-runtime': ['Read', 'Grep', 'Glob', 'Bash'],
  'rules-check': ['Read', 'Grep', 'Glob'],
  'deep-review-browser': ['Read', 'Bash', 'mcp__nt-developer__browser_open', 'mcp__nt-developer__browser_screenshot', 'mcp__nt-developer__browser_record', 'mcp__nt-developer__browser_close', 'mcp__nt-developer__browser_login'],
}

const SPEC_MCP = /^mcp__(claude_ai_(Notion|Linear|Figma|Slack|Meetings|Gmail|Google_Drive|Google_Docs|Google_Sheets)|notion|linear|figma|slack|plugin_nt-developer_google-workspace|laravel-boost|.*aws-iac.*)__/
const READ_ONLY_TOOL = /__(?:[a-z]+[-_])?(?:fetch|get|read|search|list|query|validate|check|describe)(?:[-_][a-z_-]*)?$/i

/** 指摘を出す役。仕様の検索と実データ参照の MCP のうち、読み取りのものを渡す。 */
const SPEC_READERS: readonly AgentName[] = ['deep-review-macro', 'deep-review-reviewer', 'deep-review-verifier']

/** 接続中のツールから、その役で使えるものだけを選ぶ。 */
async function toolsFor($: EngineInterface, name: AgentName, wanted: readonly string[]): Promise<string[]> {
  const available = (await $.tool.list()).map(t => t.name)
  const picked = available.filter(t => wanted.includes(t))
  if (SPEC_READERS.includes(name)) picked.push(...available.filter(isReadOnlySpecTool))
  return picked
}

export function isReadOnlySpecTool(tool: string): boolean {
  return tool === INTERNAL_SEARCH || (SPEC_MCP.test(tool) && READ_ONLY_TOOL.test(tool))
}

/**
 * 実行のたびに agent 型を登録し直す（接続中の MCP が変わるため）。
 * @param tools 役の道具。deep-review-macro と前提・設計も見るレビュアーは agent ファイルの tools を足して渡す。ほかは省いて ROLE_TOOLS の分を使う
 */
export async function registerAgent($: EngineInterface, name: AgentName, prompt: string, effort: string, model = 'opus', tools?: readonly string[]): Promise<string> {
  const { agent } = await $.agent.register({
    name,
    description: 'nt-developer の mod の内部で使う。',
    prompt,
    tools: await toolsFor($, name, tools ?? (name === 'deep-review-macro' ? [] : ROLE_TOOLS[name])),
    model,
    effort,
    omitClaudeMd: true,
  })

  return agent
}

/** agent を起動し、最後の答えが届くまで待つ。起動できない・失敗したときは reason に理由を入れて返す。中止されたら agent を止めて ReviewCancelled を投げる。 */
export async function runAgent($: EngineInterface, subagentType: string, prompt: string, description: string, signal?: AbortSignal, timeoutMinutes = 60): Promise<AgentAnswer> {
  throwIfCancelled(signal)
  const spawned = await $.agent.spawn({ subagentType, prompt, description })
  if (spawned.deny !== undefined || !spawned.agentId) return { answer: '', usage: undefined, reason: `起動を拒否された: ${spawned.deny ?? '理由不明'}` }
  return waitFor($, spawned.agentId, timeoutMinutes, signal)
}

/** 終わった agent のやり取りから、最後の答えを読む。 */
async function lastAnswerOf($: EngineInterface, agentId: string): Promise<string | undefined> {
  const messages = await $.session.messages({ agentId })
  if (!Array.isArray(messages)) return undefined
  return [...messages].reverse().find(m => m.role === 'assistant' && m.text.trim() !== '')?.text
}

export async function waitFor($: EngineInterface, agentId: string, timeoutMinutes: number, signal?: AbortSignal): Promise<AgentAnswer> {
  const deadline = (await $.clock.now()) + timeoutMinutes * 60_000
  while ((await $.clock.now()) < deadline) {
    if (signal?.aborted) {
      cancelAgent(agentId)
      throwIfCancelled(signal)
    }

    const got = answers.get(agentId)
    if (got) {
      answers.delete(agentId)
      return { ...got, agentId }
    }

    const info = (await $.agent.list()).find(a => a.id === agentId)
    if (info?.status === 'killed') throw new ReviewCancelled(`レビューの agent（${info.description}）が止められた`)
    if (info?.status === 'failed') return { answer: '', usage: undefined, reason: `agent が ${info.status} で終わった` }
    if (!info || info.status === 'completed' || info.status === 'idle') {
      const answer = await lastAnswerOf($, agentId)
      if (answer !== undefined) return { answer, usage: undefined, reason: '', agentId }
    }

    await pause($, 3)
  }

  cancelAgent(agentId)
  return { answer: '', usage: undefined, reason: `${timeoutMinutes} 分待っても答えが返らなかった` }
}
