import type { ContextSkills, EngineInterface } from 'claude-code'
import { toast } from '../shell/chat-ui'

const DEFAULT_FRACTION = 0.01
const WARN_RATIO = 0.8

/**
 * `~/.claude/settings.json` の skillListingBudgetFraction。無ければ既定の 0.01。
 */
async function budgetFraction($: EngineInterface): Promise<number> {
  try {
    const fraction = (JSON.parse(await $.fs.read(`${(await $.env.get('HOME')) ?? ''}/.claude/settings.json`)) as { skillListingBudgetFraction?: unknown }).skillListingBudgetFraction
    return typeof fraction === 'number' && fraction > 0 ? fraction : DEFAULT_FRACTION
  } catch {
    return DEFAULT_FRACTION
  }
}

/**
 * skill 一覧の説明文が予算で落ちた・予算（トークン数）の8割を超えたら、その知らせの文を返す。
 */
export function skillListingWarning(skills: Pick<ContextSkills, 'totalSkills' | 'includedSkills' | 'tokens'>, budget: number): string | undefined {
  if (skills.includedSkills < skills.totalSkills) {
    return `skill 一覧の予算を超え、${skills.totalSkills - skills.includedSkills}/${skills.totalSkills} 件の skill の説明文が落ちている（自動で起動されにくくなる）。/doctor で内訳を見られる`
  }
  const ratio = skills.tokens / budget
  if (ratio < WARN_RATIO) return undefined
  return `skill 一覧が予算の ${Math.round(ratio * 100)}% に達した。超えると使用頻度の低い skill から説明文が落ちる。/doctor で内訳を見られる`
}

/**
 * skill 一覧の予算を調べ、知らせることがあれば画面に出す。
 */
export async function checkSkillListing($: EngineInterface): Promise<void> {
  const { context } = await $.session.usage({ breakdown: 'summary' })
  const skills = context.breakdown?.skills
  if (skills === undefined) return
  const warning = skillListingWarning(skills, context.window * (await budgetFraction($)))
  if (warning !== undefined) void toast($, warning)
}
