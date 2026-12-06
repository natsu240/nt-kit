import type { QuestionRecord, SkillRecord, TurnRecord } from '../../types'
import { isSkillNamed } from '../shell/records'

/** plan_confirm が出した確定の質問の記録に付ける札。AskUserQuestion の `metadata.source` にこの値があれば止める。 */
export const PLAN_CONFIRM = 'plan-confirm'

/** AskUserQuestion で計画の確定を聞いたときの拒否文。 */
export const CONFIRM_BY_TOOL = '🚫 計画の確定は AskUserQuestion で聞くな。mcp__nt-developer__plan_confirm に計画の「背景」「変わること」節の全文・確かめてほしいこと・URL を渡して聞き直せ。'

const APPROVAL = /進めて|進めろ|実装して|実装しろ|着手して|着手しろ|承認/

const DECLINE = /しない|せず|直す|やめ|待って|保留|まだ|前に|[?？]/

/** plan の確定の質問で、sinceTurn 以降に確定の答えが返っているか。 */
export function confirmedByQuestion(records: readonly QuestionRecord[], sinceTurn: number): boolean {
  return records.some(r => r.agentId === undefined && r.source === PLAN_CONFIRM && (r.turn ?? 0) >= sinceTurn && Object.values(r.answers).some(a => /確定/.test(a) && !DECLINE.test(a)))
}

/** 最後の発言が着手の承認か。否定・保留・疑問を含む発言は承認と数えない。 */
export function isApprovalPrompt(prompt: string): boolean {
  return APPROVAL.test(prompt) && !DECLINE.test(prompt)
}

/** メインのループで最後に plan を起動した後に、確定の答えも、承認の発言も、人の /implement も無ければ拒否文を返す。 */
export function implementDenial(skills: readonly SkillRecord[], questions: readonly QuestionRecord[], turn: TurnRecord): string | undefined {
  const main = skills.filter(s => s.agentId === undefined)
  const plans = main.filter(s => isSkillNamed(s.skill, ['plan']))
  if (plans.length === 0) return undefined

  const planTurn = Math.max(...plans.map(s => s.turn ?? 0))
  if (main.some(s => s.typed === true && isSkillNamed(s.skill, ['implement']) && (s.turn ?? 0) > planTurn)) return undefined
  if (confirmedByQuestion(questions, planTurn)) return undefined
  if (turn.index > planTurn && isApprovalPrompt(turn.prompt)) return undefined

  return [
    '🚫 計画の確定の承認を取らずに実装へ進もうとしている。',
    'plan skill の「実装に着手する前に承認を取れ」に従い、mcp__nt-developer__plan_confirm で確定を聞け。確定が返るまで implement も handoff も呼ぶな。',
  ].join('\n')
}

/** 2文以上の質問文。括弧・引用符・コード・URL の中の句点は数えない。全部1文なら undefined。 */
export function multiSentenceQuestion(questions: readonly { question: string }[]): string | undefined {
  return questions
    .map(q => q.question)
    .find(q =>
      /[。！？!?]\s*\S/.test(
        q
          .replace(/https?:\/\/\S+/g, '')
          .replace(/「[^」]*」|『[^』]*』|`[^`]*`|"[^"]*"|（[^）]*）|\([^)]*\)/g, '')
          .trim(),
      ),
    )
}

export const oneSentenceDenial = (question: string) => `🚫 質問ダイアログの質問文は1文にしろ（2文以上ある: ${question}）。判断に要る中身は会話の本文に出し、質問文は聞くことだけにしろ。`
