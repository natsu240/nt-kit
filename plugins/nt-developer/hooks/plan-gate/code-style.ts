import { update } from 'claude-code'
import type { EngineInterface } from 'claude-code'
import { isFrontendFile } from '../shell/frontend-files'
import { calledSkills, isSkillNamed } from '../shell/records'
import { dirname } from '../shell/repo'
import { hasRulesSkill } from '../shell/rules-skills'
import { isScratchPath } from '../shell/state-change'

const SKILLS = { plugin: 'nt-developer', key: 'skills' } as const

/** 編集するファイルに要る領域別の code-style 系の skill。コードでなければ undefined。 */
async function domainSkills($: EngineInterface, path: string): Promise<string[] | undefined> {
  if (/\.php$/.test(path) || /\.(sh|bash|zsh)$/.test(path)) return []
  if (isFrontendFile(path)) return ['code-style-frontend']
  if (/\/\.github\/workflows\/[^/]+\.ya?ml$/.test(path)) return ['code-style-cicd']
  if (!/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(path)) return undefined
  // CDK のアプリ（cdk.json がある）の配下だけに CDK の規約を要る。フロントエンドの infra/ は対象外。
  for (let dir = dirname(path); dir !== '/'; dir = dirname(dir)) {
    if (await $.fs.exists(`${dir}/cdk.json`)) return ['code-style-cdk']
  }
  return []
}

/** 編集するファイルに要る code-style 系の skill。書き方の規則はリポジトリに rules skill が無いときだけ要る。 */
async function requiredSkills($: EngineInterface, path: string): Promise<string[]> {
  const domain = await domainSkills($, path)
  if (domain === undefined) return []
  const baseline = (await hasRulesSkill($, path)) ? [] : ['code-style-baseline']
  return ['code-style', ...baseline, ...domain]
}

/** SKILL.md の frontmatter を落とした本文。`${CLAUDE_SKILL_DIR}` は skill のフォルダに置き換える。 */
async function skillBody($: EngineInterface, name: string): Promise<string> {
  const dir = `${$.plugin.root}/skills/${name}`
  const text = await $.fs.read(`${dir}/SKILL.md`).catch(() => '')
  return text.replace(/^---\n[\s\S]*?\n---\n/, '').replaceAll('${CLAUDE_SKILL_DIR}', dir).trim()
}

/**
 * 要る code-style 系の skill が未起動のまま編集するなら、その skill の本文を載せた拒否文を返し、起動済みとして積む。
 *
 * Claude は Skill を起動し直さずに、載せた規約を読んで編集をやり直せばよい。
 */
export async function codeStyleDenial($: EngineInterface, filePath: string, agentId: string | undefined): Promise<string | undefined> {
  if (filePath === '' || (await isScratchPath($, filePath))) return undefined
  const called = (await calledSkills($)).filter(r => r.agentId === agentId)
  const missing = (await requiredSkills($, filePath)).filter(name => !called.some(r => isSkillNamed(r.skill, [name])))
  if (missing.length === 0) return undefined
  const bodies = await Promise.all(missing.map(async name => `## nt-developer:${name}\n\n${await skillBody($, name)}`))
  await update($, SKILLS, (list = []) => [...list, ...missing.map(name => ({ ...(agentId === undefined ? {} : { agentId }), skill: `nt-developer:${name}` }))])
  return `🚫 ${filePath} を編集する前に、次の code-style 系の規約を読め（${missing.join(', ')} を起動したのと同じ扱いにした。Skill を起動し直さず、規約に合わせて同じ編集をやり直せ）。\n\n${bodies.join('\n\n')}`
}
