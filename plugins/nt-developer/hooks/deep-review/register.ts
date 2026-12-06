import type { EngineInterface, Register, TurnCompleteInput } from 'claude-code'
import { AGENT_NAMES, answers, cancelledAgents } from './agents'
import { applyDecisions, loadRecord, recordPath, saveRecord, stateDir } from './record'
import { runReview, type ReviewOutcome } from './run'
import { gh } from '../shell/process'
import { toast } from '../shell/chat-ui'
import { askOwn } from '../shell/own-ask'

const REVIEW_TOOL_NAME = 'mcp__nt-developer__deep_review'
const DECIDE_TOOL_NAME = 'mcp__nt-developer__deep_review_decide'

/** 登録に使う短い名前（`mcp__<プラグイン名>__` を除いた部分）。 */
const shortName = (full: string): string => full.split('__').at(-1) ?? full

type ReviewInput = { target?: string; base_branch?: string; unattended?: boolean; stop?: boolean }
type DecideInput = { record_key?: string; decisions?: { id?: string; decision?: string; reason?: string }[]; questions?: { id?: string; question?: string }[] }

const ADOPT = '採用する'
const WITHDRAW = '取り下げる'

/** `/deep-review` の引数（`[対象] [--base <ブランチ>] [--unattended] [--stop]`）を読む。 */
export function parseCommandArgs(args: string): ReviewInput {
  const words = args.trim().split(/\s+/).filter(Boolean)
  const input: ReviewInput = {}
  for (let i = 0; i < words.length; i++) {
    const w = words[i] ?? ''
    if (w === '--unattended') input.unattended = true
    else if (w === '--stop') input.stop = true
    else if (w === '--base') input.base_branch = words[++i] ?? ''
    else input.target = w
  }

  return input
}

type Decision = { id?: string; decision: string; answer?: string; reason?: string }

/** 画面の答えを採否にする。「採用する / 取り下げる」以外（「その他」の自由記述）は本文を answer に残す。 */
export function decisionOf(id: string | undefined, answer: string): Decision {
  if (answer === ADOPT) return { id, decision: 'adopted' }
  if (answer === WITHDRAW) return { id, decision: 'withdrawn' }
  return { id, decision: 'other', answer }
}

/** 1文の質問を1件ずつ AskUserQuestion の画面で聞き、採否にする。聞けなかったら undefined。 */
async function askDecisions($: EngineInterface, questions: { id?: string; question?: string }[]): Promise<Decision[] | undefined> {
  const decisions: Decision[] = []
  for (const q of questions) {
    const question = (q.question ?? '').trim()
    const answer = await askOwn($, /[?？]$/.test(question) ? question : `${question}\n採用する？`, [ADOPT, WITHDRAW]).catch(() => undefined)
    if (answer === undefined) return undefined
    decisions.push(decisionOf(q.id, answer))
  }

  return decisions
}

function decisionLabel(d: Decision): string {
  if (d.decision === 'adopted') return '採用'
  if (d.decision === 'withdrawn') return '取り下げ'
  return d.decision === 'other' ? `未決（ユーザーの答え: ${d.answer ?? ''}）` : '未決'
}

/** 採否を記録したあとにツールが返す本文。 */
export function decideResultText(path: string, updated: number, missing: string[], decisions: Decision[]): string {
  const other = decisions.filter(d => d.decision === 'other').map(d => d.id)
  const missingNote = missing.length > 0 ? `。記録に無い id: ${missing.join(', ')}` : ''
  const otherNote = other.length > 0 ? `。「採用する / 取り下げる」以外の答えだった id: ${other.join(', ')}（下のユーザーの答えを読んで採否を決め、decisions で記録しろ。答えから採否が読み取れないときだけ聞き直せ）` : ''
  const lines = decisions.map(d => `- ${d.id}: ${decisionLabel(d)}${d.reason ? `（${d.reason}）` : ''}`)
  return `採否を ${updated} 件記録した（${path}）${missingNote}${otherNote}\n${lines.join('\n')}`
}

async function decide($: EngineInterface, input: DecideInput): Promise<string> {
  const root = await $.session.root()
  const repo = (await gh($, root, ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'])).stdout.trim()
  if (!repo || !input.record_key) return '記録を特定できなかった（record_key と、作業フォルダの GitHub リポジトリが要る）'
  const home = (await $.env.get('HOME')) ?? ''
  const dir = stateDir(home, repo)
  const path = recordPath(dir, input.record_key)
  if (!(await $.fs.exists(path))) return `記録が無い: ${path}`
  const decisions: Decision[] = (input.decisions ?? []).map(d => ({ id: d.id, decision: d.decision ?? '', ...(d.reason ? { reason: d.reason } : {}) }))
  if ((input.questions ?? []).length > 0) {
    const asked = await askDecisions($, input.questions ?? [])
    if (asked === undefined) {
      return `この画面からは聞けなかった（無人の実行か、画面が閉じられた）。何も記録していない。各 question を AskUserQuestion で1件ずつ「採用する / 取り下げる」と聞き、結果を decisions に足して呼び直せ`
    }

    decisions.push(...asked)
  }

  const record = await loadRecord($, path, repo, input.record_key)
  const { updated, missing } = applyDecisions(record, decisions)
  await saveRecord($, path, record)
  return decideResultText(path, updated, missing, decisions)
}

function review($: EngineInterface, input: ReviewInput, signal: AbortSignal): Promise<ReviewOutcome> {
  return runReview($, { target: input.target ?? '', baseBranch: input.base_branch ?? '', unattended: input.unattended === true }, DECIDE_TOOL_NAME, signal)
}

/** 無人実行は結果を後から届ける先が無い（`claude -p` はターンが終わると終了する）ので、終わるまで待つ。 */
const runsInBackground = (input: ReviewInput): boolean => !input.unattended

/** 裏で走っているレビューの中止の合図。 */
const running = new Set<AbortController>()

function stopAll(): string {
  if (running.size === 0) return '走っている deep-review は無い'
  const count = running.size
  for (const control of running) control.abort('ユーザーが止めた')
  return `走っている deep-review を ${count} 件止めた`
}

/** 会話に届ける本文。結果のあとに、受け取ったモデルがやることの指示を続ける。 */
export function deliveryText(outcome: ReviewOutcome): string {
  return outcome.guide ? `${outcome.text}\n\n---\n\n${outcome.guide}` : outcome.text
}

/** レビューを裏で始め、終わったら結果をプロンプトとして会話に届ける。stopAll で止めた回は届けない。 */
function startInBackground($: EngineInterface, input: ReviewInput): void {
  const control = new AbortController()
  running.add(control)
  $.clock.after(0, () => void runInBackground($, input, control))
}

async function runInBackground($: EngineInterface, input: ReviewInput, control: AbortController): Promise<void> {
  if (control.signal.aborted) {
    running.delete(control)
    return
  }

  const outcome = await review($, input, control.signal).catch((error: unknown): ReviewOutcome => ({ text: `deep-review が失敗した: ${String(error)}`, guide: '', done: false }))
  await deliver($, outcome, control)
}

/** 結果を会話に届ける。届ける前に止められていたら届けない。 */
async function deliver($: EngineInterface, outcome: ReviewOutcome, control: AbortController): Promise<void> {
  try {
    if (control.signal.aborted) return
    await $.prompt.submit({ text: deliveryText(outcome) }).catch((error: unknown) => void toast($, `deep-review の結果を会話に届けられなかった: ${String(error)}`))
  } finally {
    running.delete(control)
  }
}

/** セッションの開始時に `/deep-review` と2つのツールを登録する。 */
export async function startDeepReview($: EngineInterface): Promise<void> {
  await $.command.register({ name: 'deep-review', description: '差分をレビューする（Claude 1本・検証1本。他のプラグインが足した別のモデルのレビューも走る）', argumentHint: '[PR番号|Issue番号|計画書.md] [--base <ブランチ>] [--stop]' })
  await $.tool.register({
    name: shortName(REVIEW_TOOL_NAME),
    description: '差分をレビューし、指摘を「ユーザーに聞く」「却下」「自動で採用」に分けて出す。すぐ返り、結果は終わってから会話に届く（無人実行は待って返す）。target は PR 番号・Issue 番号・計画書（.md）のパス。省略で手元の変更。',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string' },
        base_branch: { type: 'string', description: '手元の変更の比較元。候補が複数あると言われたときだけ渡す' },
        unattended: { type: 'boolean', description: '無人実行のとき true' },
        stop: { type: 'boolean', description: 'true で、裏で走っている deep-review を止める' },
      },
    },
    isDeferred: false,
  })

  await $.tool.register({
    name: shortName(DECIDE_TOOL_NAME),
    description: 'deep-review の指摘の採否を記録する。decisions はそのまま記録し、questions は1件ずつユーザーに「採用する / 取り下げる」を聞いて記録する。両方渡してよい。',
    inputSchema: {
      type: 'object',
      required: ['record_key'],
      properties: {
        record_key: { type: 'string' },
        questions: {
          type: 'array',
          description: '「ユーザーに聞く」の指摘ごとの、どの指摘かが分かる1文の質問文。指摘の説明は呼ぶ前に本文に出し、質問文に入れるな',
          items: { type: 'object', required: ['id', 'question'], properties: { id: { type: 'string' }, question: { type: 'string' } } },
        },
        decisions: {
          type: 'array',
          items: { type: 'object', required: ['id', 'decision'], properties: { id: { type: 'string' }, decision: { type: 'string', enum: ['adopted', 'withdrawn'] }, reason: { type: 'string', description: 'Claude が採否を決めた理由' } } },
        },
      },
    },
  })
}

/** deep-review が起動した agent のターンの終わりに、答えを拾う（中止した agent の答えは捨てる）。 */
export function rememberAnswer(e: TurnCompleteInput): void {
  if (!e.agentId || cancelledAgents.delete(e.agentId)) return
  answers.set(e.agentId, { answer: e.answer, usage: e.usage, reason: e.reason === 'answer' ? '' : `agent が ${e.reason} で終わった` })
}

export const register: Register = on => {

  on('agent.offer', ($, e, next) => (AGENT_NAMES.some(n => e.agent === `${$.plugin.name}:${n}`) ? { isOffered: false } : next(e)))

  on('tool.call', { tool: REVIEW_TOOL_NAME }, async ($, e, next) => {
    const input = e as unknown as ReviewInput
    if (input.stop) return { result: stopAll() }
    if (runsInBackground(input)) {
      startInBackground($, input)
      return { result: 'deep-review を裏で始めた。終わると結果がプロンプトとしてこの会話に届く。待つ間もユーザーとの会話を続けろ。止めるよう頼まれたら stop: true で呼べ。' }
    }

    const outcome = await review($, input, next.signal)
    return outcome.guide && !input.unattended ? { result: outcome.text, context: [outcome.guide] } : { result: outcome.text }
  })

  on('tool.call', { tool: DECIDE_TOOL_NAME }, async ($, e) => ({ result: await decide($, e as unknown as DecideInput) }))

  on('command.run', { command: 'deep-review' }, async ($, e, next) => {
    const input = parseCommandArgs(e.args)
    if (input.stop) return { text: stopAll(), exitCode: 0 }
    if (runsInBackground(input)) {
      startInBackground($, input)
      return { text: 'deep-review を裏で始めた。終わると結果がこの会話に届く。止めるときは /deep-review --stop', exitCode: 0 }
    }

    const outcome = await review($, input, next.signal)
    if (outcome.guide && !input.unattended) $.clock.after(1, () => void $.prompt.submit({ text: outcome.guide }))
    return { text: outcome.text, exitCode: outcome.done ? 0 : 1 }
  })
}
