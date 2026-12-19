import { update } from 'claude-code'
import type { EngineInterface, ToolCallResult } from 'claude-code'
import type { BashRecord, QuestionRecord, SkillRecord } from '../../types'

const BASH_COMMANDS = { plugin: 'nt-developer', key: 'bashCommands' } as const

/** ツールが拒否されず、エラーも返さずに終わったか。 */
export function succeeded(result: ToolCallResult): boolean {
  return result.deny === undefined && result.isError !== true
}

/** プラグイン名の有無を問わず、skill 名が names のどれかか。 */
export function isSkillNamed(skill: string, names: readonly string[]): boolean {
  return names.includes(skill.replace(/^nt-developer:/, ''))
}

/** このセッションで走った Bash（失敗したものも含む）。 */
export async function bashCommands($: EngineInterface): Promise<BashRecord[]> {
  return (await $.state.get(BASH_COMMANDS)).value ?? []
}

/** 起動した skill を積む。再開後の hook の判定に要るので会話と一緒に残す。他の記録は会話に残せる上限を超えうるので残さない。 */
export async function appendSkills($: EngineInterface, records: SkillRecord[]): Promise<void> {
  await update($, { plugin: 'nt-developer', key: 'skills' }, (list = []) => [...list, ...records], { lasts: 'transcript' })
}

/** このセッションで起動した skill。 */
export async function calledSkills($: EngineInterface): Promise<SkillRecord[]> {
  return (await $.state.get({ plugin: 'nt-developer', key: 'skills' })).value ?? []
}

/** 質問文と突き合わせる前に両側へ当てる正規化。見出し記号・リンク記法まで落とすと、別の文どうしが同じと見なされる。 */
export function normalizeForMatch(text: string): string {
  return text.replace(/[ \t\r\n`*_　]/g, '')
}

/** このセッションの AskUserQuestion の質問と回答。 */
export async function askedQuestions($: EngineInterface): Promise<QuestionRecord[]> {
  return (await $.state.get({ plugin: 'nt-developer', key: 'questions' })).value ?? []
}

/** AskUserQuestion を通さずに聞いた質問と回答を、質問の記録に積む。 */
export async function recordQuestion($: EngineInterface, record: QuestionRecord): Promise<void> {
  await update($, { plugin: 'nt-developer', key: 'questions' }, (list = []) => [...list, record])
}
