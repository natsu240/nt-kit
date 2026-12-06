import type { AskOptions, EngineInterface } from 'claude-code'

/** askOwn で聞いている最中の質問文から、その質問の記録に付ける札。`$.ui.ask` の AskUserQuestion には metadata を付けられないので、質問文で見分ける。 */
const asking = new Map<string, string | undefined>()

/** hook から確認画面で聞く。judgment-gate は聞いている最中の質問を止めないので、hook の確認画面は `$.ui.ask` を直接呼ばずにこれで出せ。source は質問の記録に付ける札。 */
export async function askOwn($: EngineInterface, question: string, options: readonly string[] | AskOptions, source?: string): Promise<string> {
  asking.set(question, source)
  try {
    return await $.ui.ask(question, options)
  } finally {
    asking.delete(question)
  }
}

const questionOf = (e: { questions?: readonly { question: string }[] }) => e.questions?.[0]?.question ?? ''

/** この AskUserQuestion が、askOwn で聞いている最中の質問か。 */
export function isOwnAsk(e: { questions?: readonly { question: string }[] }): boolean {
  return asking.has(questionOf(e))
}

/** askOwn で聞いている最中の質問に付けた札。 */
export function ownAskSource(e: { questions?: readonly { question: string }[] }): string | undefined {
  return asking.get(questionOf(e))
}
