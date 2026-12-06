import { update } from 'claude-code'
import type { EngineInterface, ToolCallResult } from 'claude-code'
import type { BashRecord, QuestionRecord, SkillRecord } from '../../types'

const SKILLS = { plugin: 'nt-developer', key: 'skills' } as const
const READS = { plugin: 'nt-developer', key: 'reads' } as const
const QUESTIONS = { plugin: 'nt-developer', key: 'questions' } as const
const BASH_COMMANDS = { plugin: 'nt-developer', key: 'bashCommands' } as const

/** ツールが拒否されず、エラーも返さずに終わったか。 */
export function succeeded(result: ToolCallResult): boolean {
  return result.deny === undefined && result.isError !== true
}

/** プラグイン名の有無を問わず、skill 名が names のどれかか。 */
export function isSkillNamed(skill: string, names: readonly string[]): boolean {
  return names.includes(skill.replace(/^nt-developer:/, ''))
}

/** このセッションで、agentId のループ（メインは undefined）が names のどれかの skill を起動したか。 */
export async function hasCalledSkill($: EngineInterface, agentId: string | undefined, names: readonly string[]): Promise<boolean> {
  const { value = [] } = await $.state.get(SKILLS)
  return value.some(r => r.agentId === agentId && isSkillNamed(r.skill, names))
}

/** このセッションで走った Bash（失敗したものも含む）。 */
export async function bashCommands($: EngineInterface): Promise<BashRecord[]> {
  return (await $.state.get(BASH_COMMANDS)).value ?? []
}

/** このセッションで起動した skill。 */
export async function calledSkills($: EngineInterface): Promise<SkillRecord[]> {
  return (await $.state.get(SKILLS)).value ?? []
}

/** 質問文と突き合わせる前に両側へ当てる正規化。見出し記号・リンク記法まで落とすと、別の文どうしが同じと見なされる。 */
export function normalizeForMatch(text: string): string {
  return text.replace(/[ \t\r\n`*_　]/g, '')
}

/** このセッションの AskUserQuestion の質問と回答。 */
export async function askedQuestions($: EngineInterface): Promise<QuestionRecord[]> {
  return (await $.state.get(QUESTIONS)).value ?? []
}

/** AskUserQuestion を通さずに聞いた質問と回答を、質問の記録に積む。 */
export async function recordQuestion($: EngineInterface, record: QuestionRecord): Promise<void> {
  await update($, QUESTIONS, (list = []) => [...list, record])
}

/** このセッションで、agentId のループが filePath を範囲指定なしで読んだか。 */
export async function hasRead($: EngineInterface, agentId: string | undefined, filePath: string): Promise<boolean> {
  const { value = [] } = await $.state.get(READS)
  return value.some(r => r.agentId === agentId && r.filePath === filePath)
}
