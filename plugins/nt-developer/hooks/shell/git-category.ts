import { atCommandHead, GH_SUB, GIT_SUB, SP } from './command'
import { stripQuoted } from './strip'

/** skill を通して打つべき git・gh のコマンドの種類と、それを通す skill。 */
export const GitCategory = {
  commit: { skills: ['commit'], pattern: atCommandHead(`${GIT_SUB}commit(${SP}|$)`) },
  pr: { skills: ['pr'], pattern: atCommandHead(`${GH_SUB}pr${SP}+(create|edit)(${SP}|$)`) },
} as const

export type GitCategoryName = keyof typeof GitCategory

/** コマンドの種類。どれにも当たらなければ undefined。 */
export function gitCommandCategory(command: string): GitCategoryName | undefined {
  const stripped = stripQuoted(command)
  if (GitCategory.commit.pattern.test(stripped)) return 'commit'
  if (GitCategory.pr.pattern.test(stripped)) return 'pr'
  return undefined
}
