import type { EngineInterface, Register } from 'claude-code'
import { isSameRepo, otherRepoGhTarget } from '../plan-gate/rules'
import { GH_SUB, SP } from '../shell/command'
import { worktreeProject } from '../shell/compose'
import { agentLaunched, orcaRemove } from '../shell/orca'
import { askOwn } from '../shell/own-ask'
import { commandWithBodyFiles } from '../shell/patterns'
import { gitCommonDir, originOwnerRepo } from '../shell/repo'
import { stripQuoted } from '../shell/strip'

const TOOL_NAME = 'mcp__nt-developer__gripe_submit'
const REPO_KEY = 'gripeRepo'

type GripeInput = { request?: string; repo?: string }
type RunResult = { ok: boolean; stdout: string; stderr: string }

async function run($: EngineInterface, argv: readonly string[]): Promise<RunResult> {
  try {
    const r = await $.process.run(argv, { timeoutMs: 120_000 })
    return { ok: r.exitCode === 0, stdout: r.stdout, stderr: r.stderr }
  } catch (error) {
    return { ok: false, stdout: '', stderr: String(error) }
  }
}

function parsed(stdout: string): Record<string, unknown> {
  try {
    return (JSON.parse(stdout) as { result?: Record<string, unknown> }).result ?? {}
  } catch {
    return {}
  }
}

/** 起動先の Claude が Issue を起票する前に名前を決めるので、日時（JST）で衝突を避ける。 */
export function requestName(nowMs: number): string {
  const jst = new Date(nowMs + 9 * 3600_000).toISOString()
  return `gripe-${jst.slice(0, 10).replaceAll('-', '')}-${jst.slice(11, 19).replaceAll(':', '')}`
}

/** 保存した修正先、無ければ作者の環境の clone 先。どちらも git リポジトリでなければ undefined。 */
async function resolveRepo($: EngineInterface, home: string): Promise<string | undefined> {
  const saved = (await $.store.get(REPO_KEY)) as string | undefined
  for (const candidate of [saved, `${home}/code/nt-kit`]) {
    if (candidate !== undefined && (await $.fs.exists(`${candidate}/.git`))) return candidate
  }
  return undefined
}

/** 改善依頼を、修正先のリポジトリの新しいワークツリーで動く Claude に投げる。 */
async function submit($: EngineInterface, input: GripeInput): Promise<string> {
  const home = (await $.env.get('HOME')) ?? ''
  if (input.repo) {
    const repo = input.repo.replace(/^~\//, `${home}/`)
    if (!(await $.fs.exists(`${repo}/.git`))) return `git リポジトリが見つからない: ${repo}`
    await $.store.set(REPO_KEY, repo)
  }
  const repo = await resolveRepo($, home)
  if (repo === undefined) return '修正先のリポジトリが未設定だ。プラグインのリポジトリの clone 先をユーザーに聞き、repo に渡して呼び直せ'
  if (!input.request) return '依頼文（request）が空だ'

  const name = requestName(await $.clock.now())
  const template = await $.fs.read(`${$.plugin.root}/skills/gripe/prompts/gripe-prompt.md`)
  const promptFile = `${home}/.claude/state/gripe/requests/${name}.md`
  const prompt = `${String(template).replace('__REQUEST__', () => input.request ?? '')}\n`
  await $.fs.write(promptFile, prompt)

  const created = await run($, ['orca', 'worktree', 'create', '--repo', `path:${repo}`, '--name', name, '--no-parent', '--agent', 'claude', '--model', 'opus', '--effort', 'medium', '--prompt', prompt, '--json'])
  const result = parsed(created.stdout)
  const worktree = (result.worktree as { path?: string } | undefined)?.path
  if (worktree === undefined) return `ワークツリーの作成に失敗した。出力:\n${created.stdout}${created.stderr}`

  if (!agentLaunched(result.launch)) {
    await orcaRemove($, worktree, await worktreeProject($, worktree), { force: true, timeoutMs: 120_000 })

    return `Claude の起動に失敗した。出力:\n${created.stdout}${created.stderr}`
  }

  return `投げた: ${name}\nワークツリー: ${worktree}\n指示文: ${promptFile}`
}

const SUBMIT = 'gripe で投げる'
const ISSUE_CREATE = new RegExp(`^${SP}*${GH_SUB}issue${SP}+create${SP}`)

/** 確認画面で gripe に投げるかを聞き、投げたなら gripe_submit の結果を、投げなかったなら拒否文を返す。無人実行・確認画面を出せないときは聞かずに止める。 */
async function offerGripe($: EngineInterface, request: string, what: string): Promise<{ result: string } | { deny: string }> {
  const fallback = `🚫 ${what}。プラグインへの改善依頼は Skill ツールで nt-developer:gripe を起動して投げろ。`
  if (await $.env.get('NT_UNATTENDED')) return { deny: fallback }
  const answer = await askOwn($, `${what}。プラグインへの改善依頼として gripe で投げる？`, { options: [SUBMIT, 'やめる'], header: 'gripe' }).catch(() => undefined)
  if (answer === undefined) return { deny: fallback }
  if (answer !== SUBMIT) return { deny: `🚫 ${what}。ユーザーが gripe で投げるのをやめた。起票も引き継ぎもせず、ユーザーに次の指示を聞け。` }
  return { result: await submit($, { request }) }
}

/** 修正先のリポジトリの git 共通フォルダ。修正先が無ければ undefined。 */
async function pluginCommonDir($: EngineInterface): Promise<string | undefined> {
  const repo = await resolveRepo($, (await $.env.get('HOME')) ?? '')
  return repo === undefined ? undefined : gitCommonDir($, repo)
}

/**
 * 別リポジトリのセッションから、プラグインのリポジトリへの単独の `gh issue create -R` なら gripe に差し替えるかを聞き、Bash の拒否として結果を返す。当たらなければ undefined。
 *
 * 投げたときも拒否で返すのは、成功で返すと Bash の記録に `gh issue create` が残り、今のリポジトリに計画の Issue を作ったと判定されるため。
 */
export async function issueToGripe($: EngineInterface, command: string): Promise<{ deny: string } | undefined> {
  const stripped = stripQuoted(command)
  if (!ISSUE_CREATE.test(stripped) || /[&|;`]|\$\(/.test(stripped)) return undefined
  const other = await otherRepoGhTarget($, command)
  const repo = await resolveRepo($, (await $.env.get('HOME')) ?? '')
  if (other === undefined || repo === undefined) return undefined
  const plugin = await originOwnerRepo($, repo)
  if (plugin === undefined || !isSameRepo(other.target, plugin)) return undefined
  const request = await commandWithBodyFiles($, command, await $.session.cwd())
  const offered = await offerGripe($, request, `${other.current} のセッションから、プラグインのリポジトリ（${other.target}）へ Issue を起票しようとしている`)
  if ('deny' in offered) return offered
  return { deny: `Issue は起票せず、gripe に投げた。元の作業に戻れ。\n${offered.result}` }
}

/** 今と違うリポジトリの worktree への引き継ぎなら、プラグインのリポジトリは gripe に差し替えるかを聞き、それ以外は止める。同じリポジトリなら undefined。 */
export async function handoffToGripe($: EngineInterface, input: { skill: string; target: string; worktree: string }): Promise<{ result: string } | { deny: string } | undefined> {
  const cwd = await $.session.cwd()
  const current = await gitCommonDir($, cwd)
  const target = await gitCommonDir($, input.worktree)
  if (current === undefined || target === undefined || current === target) return undefined
  if (target !== (await pluginCommonDir($))) {
    return { deny: `🚫 このセッションと違うリポジトリのワークツリー（${input.worktree}）へは引き継げない。今どのリポジトリの話なのかをユーザーに確認しろ。` }
  }
  const request = `## 何が起きたか\n- ${cwd} のセッションから、プラグインのリポジトリのワークツリー ${input.worktree} へ ${input.skill} を引き継ごうとした\n\n## 手がかり\n${input.target}`
  return offerGripe($, request, `${cwd} のセッションから、プラグインのリポジトリ（${input.worktree}）へ ${input.skill} を引き継ごうとしている`)
}

export async function startGripe($: EngineInterface): Promise<void> {
  await $.tool.register({
    name: TOOL_NAME.split('__').at(-1) ?? TOOL_NAME,
    description: 'Claude 自身の動き方への改善依頼を、プラグインのリポジトリの新しいワークツリーで動く Claude に投げる。repo を渡すと修正先として保存する。',
    inputSchema: { type: 'object', properties: { request: { type: 'string', description: '依頼文の全文' }, repo: { type: 'string', description: '修正先のリポジトリの clone 先。未設定と返されたときだけ渡す' } } },
  })
}

export const register: Register = on => {
  on('tool.call', { tool: TOOL_NAME }, async ($, e) => ({ result: await submit($, e as unknown as GripeInput) }))
}
