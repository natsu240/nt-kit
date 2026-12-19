import { update, type EngineInterface, type Register, type VcsIsolateInput, type VcsIsolateResult } from 'claude-code'
import { bashDenial } from '../guard-bash/register'
import { denied } from '../otel/denials'
import { orcaJson } from '../shell/orca'
import { localConfig, mainRoot, resolvePath, worktreeRoot } from '../shell/repo'
import { WORKTREE_CREATE_GUIDE, withRepoParent, worktreeArgs } from '../shell/worktree-args'
import { askParent, rememberParent } from '../shell/worktree-parent'

const TOOL = 'mcp__nt-developer__worktree_start'
const CREATE_TIMEOUT_MS = 180_000
const STARTED = { plugin: 'nt-developer', key: 'startedWorktrees' } as const
const HANDOFF_TAIL =
  '最初に mcp__nt-developer__pr_create を draft: true で呼んで Draft の PR を作り、本文は pr skill の references/body.md の節で書け。続けて実装からマージまで進めろ。'

type StartInput = { name?: unknown; prompt?: unknown; repo?: unknown; separate?: unknown }

export async function startWorktreeStart($: EngineInterface): Promise<void> {
  await $.tool.register({
    name: TOOL.split('__').at(-1) ?? TOOL,
    description: '認識合わせが済んだ作業のために、Orca のワークツリーと、そこで動く新しいチャットの会話を作り、要約を渡す。新しい会話が Draft の PR を作って実装からマージまで進める。',
    inputSchema: {
      type: 'object',
      required: ['name', 'prompt'],
      properties: {
        name: { type: 'string', description: '作業内容の英語の名前。ブランチ名に使う' },
        prompt: { type: 'string', description: '新しい会話に渡す要約。やること・決めたこと・採らなかった案を書け。人への連絡（メール・チャット・Slack）は、ユーザーが頼んだときだけ書け' },
        repo: { type: 'string', description: '今の会話と別のリポジトリで作業するときだけ、そのリポジトリのフォルダの絶対パスを渡せ。省くと今の会話のリポジトリに作る' },
        separate: { type: 'boolean', description: 'この会話で作ったワークツリーが残っていても別の PR にするときの印。ユーザーが PR を分けると言ったときだけ true にしろ' },
      },
    },
  })
}

/** `orca worktree create --json` の結果からワークツリーのパスを取る。 */
export function createdPath(result: unknown): string | undefined {
  const r = (result ?? {}) as { worktree?: { path?: unknown }; path?: unknown }
  const path = r.worktree?.path ?? r.path

  return typeof path === 'string' && path !== '' ? path : undefined
}

/**
 * ワークツリーを作るリポジトリと、Orca のサイドバーで親にするワークツリー。
 * 同じリポジトリなら呼び出し元のワークツリーの子に、別のリポジトリならそのリポジトリの本体の子にする。
 */
export async function targetRepo($: EngineInterface, cwd: string, repo: unknown): Promise<{ dir: string; parent: string | undefined } | { deny: string }> {
  const here = await worktreeRoot($, cwd)
  const path = String(repo ?? '').trim()
  if (path === '') return { dir: cwd, parent: here }
  const root = await mainRoot($, resolvePath(path, cwd))
  if (root === undefined) return { deny: `repo の ${path} は git のリポジトリではない。作業するリポジトリのフォルダの絶対パスを渡せ` }
  if (root === (await mainRoot($, cwd))) return { dir: cwd, parent: here }

  return { dir: root, parent: root }
}

/** この会話で作り、フォルダがまだ残っているワークツリーがあれば、そこへ渡すよう断る文を返す。 */
async function liveWorktreeDenial($: EngineInterface): Promise<string | undefined> {
  for (const w of (await $.state.get(STARTED)).value ?? []) {
    if (!(await $.fs.exists(w.path))) continue

    return `この会話で作った ${w.path}（ブランチ ${w.branch}）の会話がまだ動いている。足す作業は SendMessage でその会話に渡し、同じ PR に入れろ。PR を分けるのはユーザーが分けると言ったときだけで、そのときは separate: true を付けて呼び直せ`
  }

  return undefined
}

/** ワークツリーと新しいチャットの会話を作り、要約を渡す。 */
async function startWorktree($: EngineInterface, input: StartInput): Promise<{ result: string } | { deny: string }> {
  const name = String(input.name ?? '').trim()
  const prompt = String(input.prompt ?? '').trim()
  if (name === '' || prompt === '') return { deny: 'name に作業内容の英語の名前、prompt に新しい会話へ渡す要約を書け' }
  if (input.separate !== true) {
    const live = await liveWorktreeDenial($)
    if (live !== undefined) return { deny: live }
  }

  const cwd = await $.session.cwd()
  const target = await targetRepo($, cwd, input.repo)
  if ('deny' in target) return target
  const args = await worktreeArgs($, target.dir, name)
  if (!args.ok) return { deny: args.message }
  const parent = target.parent
  const parentArgs = parent === undefined ? [] : ['--parent-worktree', `path:${parent}`]
  const created = await orcaJson($, ['worktree', 'create', ...args.args, ...parentArgs, '--agent', 'claude', '--surface', 'chat', '--prompt', `${prompt}\n\n${HANDOFF_TAIL}`], [], CREATE_TIMEOUT_MS)
  const path = created.ok ? createdPath(created.result) : undefined
  if (path === undefined) return { deny: 'orca worktree create が失敗した。orca が動いているか確かめてやり直せ' }
  // 再開した会話でも2回目を止めるよう、会話と一緒に残す。
  await update($, STARTED, (list = []) => [...list, { path, branch: args.branch }], { lasts: 'transcript' })
  await rememberParent($, path, await $.session.id()).catch(() => undefined)

  return { result: `ワークツリー ${path}（ブランチ ${args.branch}）と新しいチャットの会話を作り、要約を渡した。実装からマージまでは新しい会話が進める。` }
}

/** worktree の設定があるリポジトリでは、EnterWorktree で同じ会話のまま移らせず、worktree_start へ案内する。 */
async function isolate($: EngineInterface, e: VcsIsolateInput, next: (e: VcsIsolateInput) => Promise<VcsIsolateResult>): Promise<VcsIsolateResult> {
  if ((await mainRoot($, e.from)) === undefined) return next(e)
  const { worktree } = await localConfig($, e.from)
  if (worktree === undefined || worktree.use === false || !worktree.name) return next(e)

  return { deny: `このリポジトリでは EnterWorktree を使わない。${WORKTREE_CREATE_GUIDE}` }
}

export const register: Register = on => {
  on('tool.call', { tool: TOOL }, async ($, e) => startWorktree($, e as unknown as StartInput))
  // モデルの質問だけを回す。プラグインの $.ui.ask は人に聞く。
  on('tool.call', { tool: 'AskUserQuestion' }, async ($, e, next) => {
    if (e.agentId !== undefined || next.origin.plugin !== 'engine') return next(e)
    const routed = await askParent($, e.questions).catch(() => undefined)

    return routed === undefined ? next(e) : { deny: routed }
  }).catch(($, e, next) => next(e))
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const command = await withRepoParent($, e.command, await $.session.cwd())
    if (command === undefined) return next(e)
    // 前にある Bash の検査は書き換える前のコマンドしか見ていない。
    const denial = await bashDenial($, { command, ...(e.agentId === undefined ? {} : { agentId: e.agentId }) })
    if (denial !== undefined) return denied($, e, 'worktree-args', denial)

    return next({ ...e, command })
  }).catch(($, e, next) => next(e))
  on('vcs.isolate', { for: 'session' }, async ($, e, next) => isolate($, e, next)).catch(($, e, next) => next(e))
}
