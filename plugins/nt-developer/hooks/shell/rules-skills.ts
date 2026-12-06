import type { EngineInterface } from 'claude-code'
import { git } from './process'
import { nearestExistingDir } from './repo'

export type RulesSkill = { name: string; text: string }

const INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md', '.claude/CLAUDE.md']

/** 名前の前後が名前に使える文字なら、別の skill 名の一部なので一致にしない。 */
function isNamedIn(instructions: string, name: string): boolean {
  return new RegExp(`(^|[^A-Za-z0-9_-])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^A-Za-z0-9_-]|$)`, 'm').test(instructions)
}

/** baseRef があればそのコミットから、無ければ作業ツリーから、リポジトリ直下からの相対パスのファイルを読む。 */
async function readAt($: EngineInterface, root: string, baseRef: string, rel: string): Promise<string | undefined> {
  if (baseRef === '') return $.fs.read(`${root}/${rel}`).catch(() => undefined)
  const r = await git($, root, ['show', `${baseRef}:${rel}`])
  return r.ok ? r.stdout : undefined
}

async function skillNames($: EngineInterface, root: string, baseRef: string): Promise<string[]> {
  if (baseRef === '') return (await $.fs.list(`${root}/.claude/skills`).catch(() => [])).map(e => e.name)
  const r = await git($, root, ['ls-tree', '--name-only', baseRef, '.claude/skills/'])
  return r.stdout.split('\n').filter(Boolean).map(p => p.slice(p.lastIndexOf('/') + 1))
}

/** リポジトリ直下の `.claude/skills` のうち、名前が `rules-` で始まるかルートの指示ファイルに名前が出ていて、description に「レビュー」を含む skill を名前順に返す。baseRef を渡すとそのコミットから読む。 */
export async function rulesSkills($: EngineInterface, root: string, baseRef = ''): Promise<RulesSkill[]> {
  const instructions = (await Promise.all(INSTRUCTION_FILES.map(f => readAt($, root, baseRef, f)))).join('\n')
  const found: RulesSkill[] = []
  for (const name of (await skillNames($, root, baseRef)).sort()) {
    if (!name.startsWith('rules-') && !isNamedIn(instructions, name)) continue
    const text = await readAt($, root, baseRef, `.claude/skills/${name}/SKILL.md`)
    if (text === undefined) continue
    const front = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? ''
    if (/^description:.*レビュー/m.test(front)) found.push({ name, text })
  }
  return found
}

/** ファイルが属するリポジトリ（ワークツリー）の直下に rules skill があるか。 */
export async function hasRulesSkill($: EngineInterface, filePath: string): Promise<boolean> {
  const root = (await git($, await nearestExistingDir($, filePath), ['rev-parse', '--show-toplevel'])).stdout.trim()
  return root !== '' && (await rulesSkills($, root)).length > 0
}
