import type { EngineInterface } from 'claude-code'
import { PLAN_CONFIRM } from '../judgment-gate/rules'
import { askOwn } from '../shell/own-ask'
import { run } from '../shell/process'
import { recordQuestion } from '../shell/records'
import { currentTurn } from '../shell/turn'

export type ConfirmInput = { background?: string; changes?: string; checks?: string[]; url?: string; agentId?: string }

export const CONFIRM_QUESTION = 'この計画の内容で確定していいか？'

const CONFIRM_OPTIONS = ['確定する', '直してほしい']

/** Orca が chat の worker に渡す ORCA_TERMINAL_HANDLE の接頭辞。 */
const WORKER_HANDLE = 'structworker_'

/** `orca orchestration ask` に1回で待たせる長さ。`$.process.run` の上限の10分に、orca が足す5秒の余裕を残して収める。 */
const ASK_WAIT_MS = 540_000

const ASK_RUN_MS = 600_000

/** coordinator への質問で、計画の全文の後に置く頼み。judgment-gate は答えに「確定」があるときだけ着手を通す。 */
export const RELAY_REQUEST = '人にこの計画の全文を URL ごと見せて確定を聞き（人との Slack の DM があればそこで）、人の返事を orca orchestration reply でそのまま返して。確定なら「確定する」、直す点があればその内容を返して。自分で答えないで。確定待ちが複数あって返事がどれ宛てか読めなければ、どれかを人に聞いてから返して。'

/** 確定のダイアログの質問文。計画の中身の全文の後に、確定を聞く1文を置く。 */
export function confirmBody(input: Required<Pick<ConfirmInput, 'background' | 'changes' | 'url'>> & Pick<ConfirmInput, 'checks'>): string {
  const checks = (input.checks ?? []).map(c => c.trim()).filter(c => c !== '')
  const sections = [`## 背景\n${input.background.trim()}`, `## 変わること\n${input.changes.trim()}`]
  if (checks.length > 0) sections.push(`## 確かめてほしいこと\n${checks.map(c => `- ${c}`).join('\n')}`)

  return [...sections, `計画: ${input.url.trim()}`, CONFIRM_QUESTION].join('\n\n')
}

/** Orca の chat の worker として動いているか。 */
export async function isOrcaWorker($: EngineInterface): Promise<boolean> {
  return ((await $.env.get('ORCA_TERMINAL_HANDLE').catch(() => undefined)) ?? '').startsWith(WORKER_HANDLE)
}

type AskResult = { answer?: string | null; messageId?: string | null; timedOut?: boolean }

function parseAsk(stdout: string): AskResult {
  try {
    return (JSON.parse(stdout) as { result?: AskResult }).result ?? {}
  } catch {
    return {}
  }
}

/** coordinator に question を送り、答えが返るまで待つ。待ちの上限を過ぎたら同じ質問を待ち直す。 */
async function askCoordinator($: EngineInterface, question: string): Promise<string> {
  let target = ['--question', question]
  for (;;) {
    const r = await run($, ['orca', 'orchestration', 'ask', ...target, '--wait', '--timeout-ms', String(ASK_WAIT_MS), '--json'], { timeoutMs: ASK_RUN_MS })
    const result = parseAsk(r.stdout)
    if (typeof result.answer === 'string') return result.answer
    if (result.timedOut !== true || typeof result.messageId !== 'string') throw new Error((r.stderr || r.stdout).trim() || `終了コード ${r.exitCode}`)

    target = ['--resume', result.messageId]
  }
}

/** coordinator 経由で持ち主に確定を聞き、答えを確定の質問の記録に積む。 */
async function confirmByCoordinator($: EngineInterface, body: string, agentId: string | undefined): Promise<string> {
  const answer = await askCoordinator($, `${body}\n\n${RELAY_REQUEST}`)
  const turn = (await currentTurn($)).index
  await recordQuestion($, { ...(agentId === undefined ? {} : { agentId }), questions: [body], answers: { [body]: answer }, source: PLAN_CONFIRM, turn })

  return answer
}

/** 計画の中身を全文で出して確定を聞き、答えを返す。Orca の worker ではダイアログの代わりに coordinator に聞く。中身が欠けていれば聞かずに突き返す。 */
export async function planConfirm($: EngineInterface, input: ConfirmInput): Promise<string> {
  const missing = (['background', 'changes', 'url'] as const).filter(k => (input[k] ?? '').trim() === '')
  if (missing.length > 0) return `${missing.join('・')} が空なので聞かなかった。計画の「背景」「変わること」節の全文と、Issue の URL を渡して呼び直せ。`

  const body = confirmBody({ background: input.background ?? '', changes: input.changes ?? '', url: input.url ?? '', checks: input.checks })
  if (await isOrcaWorker($)) {
    try {
      return `ユーザーの答え: ${await confirmByCoordinator($, body, input.agentId)}`
    } catch (error) {
      return `coordinator に確定を聞けなかった（${String(error)}）。確定していない。`
    }
  }

  try {
    return `ユーザーの答え: ${await askOwn($, body, { options: CONFIRM_OPTIONS, header: '計画確定' }, PLAN_CONFIRM)}`
  } catch (error) {
    return `確定の質問を出せなかった（${String(error)}）。確定していない。`
  }
}
