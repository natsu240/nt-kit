import type { EngineInterface } from 'claude-code'
import { CMD_HEAD, quotedCommandWords, shellQuote, SP } from './command'
import { orcaJson } from './orca'
import { gh, git } from './process'
import { stripQuoted } from './strip'
import { type LocalConfig, localConfig, mainRoot, matchesDeletePatterns, resolvePath } from './repo'

export type WorktreeArgs = { ok: true; args: string[]; branch: string } | { ok: false; message: string }

/** ワークツリーを作るときの手順の案内。 */
export const WORKTREE_CREATE_GUIDE = 'ワークツリーは mcp__nt-developer__worktree_start に作業内容の英語の名前と新しい会話へ渡す要約を渡し（今の会話と別のリポジトリなら repo にそのフォルダのパスも渡し）、新しいチャットの会話ごと作れ'

type Worktree = NonNullable<LocalConfig['worktree']>
type VersionBranch = NonNullable<Worktree['versionBranch']>

/** worktree.name の `<名前>` を埋める。label が `<名前>` より前の部分で始まっていれば、二重にならないよう削ってから差し込む。 */
export function fillWorktreeName(template: string, label: string | undefined): string {
  if (label === undefined) return template
  const prefix = template.split('<名前>')[0] ?? ''
  return template.replaceAll('<名前>', prefix !== '' && label.startsWith(prefix) ? label.slice(prefix.length) : label)
}

/** label に当たる最初の labelRules の名前と元ブランチ。当たった prefix は label から削る。どれにも当たらなければ worktree.name・worktree.baseBranch。 */
export function pickLabelRule(worktree: Worktree & { name: string; baseBranch: string }, label: string | undefined): { name: string; baseBranch: string; label?: string } {
  const fallback = { name: worktree.name, baseBranch: worktree.baseBranch, ...(label === undefined ? {} : { label }) }
  if (label === undefined) return fallback
  const rule = (worktree.labelRules ?? []).find(r => r.prefix === undefined || label.startsWith(r.prefix))
  if (rule === undefined) return fallback
  return { name: rule.name, baseBranch: rule.baseBranch, label: label.slice(rule.prefix?.length ?? 0) }
}

/** pattern に当たるブランチを、捕獲した数字の大きい順に並べる。 */
export function sortVersionBranches(branches: readonly string[], pattern: RegExp): string[] {
  const versionOf = (branch: string) => (pattern.exec(branch) ?? []).slice(1).map(Number)
  return branches
    .filter(b => pattern.test(b))
    .sort((a, b) => {
      const [va, vb] = [versionOf(a), versionOf(b)]
      const diff = va.findIndex((n, i) => n !== vb[i])
      return diff === -1 ? 0 : (vb[diff] ?? 0) - (va[diff] ?? 0)
    })
}

/** releaseBranch に取り込まれ、head が branch のマージ済み PR もあればリリース済み。作ったばかりでコミットの無い版は取り込まれていても PR が無いので外さない。PR を問い合わせられなければ undefined。 */
async function isReleased($: EngineInterface, root: string, branch: string, releaseBranch: string): Promise<boolean | undefined> {
  if (!(await git($, root, ['merge-base', '--is-ancestor', `origin/${branch}`, `origin/${releaseBranch}`])).ok) return false
  const merged = await gh($, root, ['pr', 'list', '--head', branch, '--state', 'merged', '--limit', '1', '--json', 'number', '-q', 'length'], 30_000)
  if (!merged.ok) return undefined
  return merged.stdout.trim() !== '0'
}

/** origin の版のブランチのうち、まだリリースされていないものの中で版が最大のもの。決められなければ理由の文を error に入れる。 */
async function activeVersionBranch($: EngineInterface, root: string, version: VersionBranch): Promise<{ branch: string } | { error: string }> {
  let pattern: RegExp
  try {
    pattern = new RegExp(version.pattern)
  } catch {
    return { error: `claude.local.json の worktree.versionBranch.pattern（${version.pattern}）を正規表現として読めない。直してからやり直せ` }
  }
  const failed = { error: 'origin の版のブランチを問い合わせられなかった（git・gh の通信か認証の失敗）。時間を置いてやり直せ' }
  const heads = await git($, root, ['ls-remote', '--heads', 'origin'])
  if (!heads.ok) return failed
  const branches = heads.stdout.split('\n').map(line => line.split('refs/heads/')[1] ?? '')
  const candidates = sortVersionBranches(branches, pattern)
  if (candidates.length > 0 && !(await git($, root, ['fetch', '--quiet', 'origin', version.releaseBranch, ...candidates])).ok) return failed
  for (const branch of candidates) {
    const released = await isReleased($, root, branch, version.releaseBranch)
    if (released === undefined) return failed
    if (!released) return { branch }
  }
  return { error: `origin に ${version.releaseBranch} へリリースされていない版のブランチが無い。元ブランチをユーザーに聞け` }
}

/** `orca worktree create` に渡す `--repo`・`--name`・`--base-branch` を、本体の `claude.local.json` の worktree から組み立てる。 */
export async function worktreeArgs($: EngineInterface, cwd: string, label: string | undefined): Promise<WorktreeArgs> {
  const root = await mainRoot($, cwd)
  if (root === undefined) return { ok: false, message: 'git のリポジトリの中で実行しろ' }
  const { worktree, branchCleanup } = await localConfig($, cwd)
  if (worktree?.use === false) {
    return { ok: false, message: 'このリポジトリはワークツリーを使わない（claude.local.json の worktree.use が false）。本体でブランチを切れ' }
  }
  if (!worktree?.baseBranch || !worktree.name) {
    return { ok: false, message: `${root}/claude.local.json に worktree.baseBranch と worktree.name が無い。ユーザーに聞いて書き込め` }
  }
  const rule = pickLabelRule({ ...worktree, name: worktree.name, baseBranch: worktree.baseBranch }, label)
  let name = fillWorktreeName(rule.name, rule.label)
  let base = rule.baseBranch
  if (`${name}${base}`.includes('<版>')) {
    if (worktree.versionBranch === undefined) return { ok: false, message: `${root}/claude.local.json に worktree.versionBranch が無く、<版> を埋められない` }
    const version = await activeVersionBranch($, root, worktree.versionBranch)
    if ('error' in version) return { ok: false, message: version.error }
    name = name.replaceAll('<版>', version.branch)
    base = base.replaceAll('<版>', version.branch)
  }
  if (/<.*>/.test(name)) {
    return { ok: false, message: `claude.local.json の worktree.name（${rule.name}）を作業内容の名前だけで埋められない。<名前> だけを使う形に直せ` }
  }

  const exists = async (branch: string) =>
    (await git($, root, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])).ok ||
    (await git($, root, ['show-ref', '--verify', '--quiet', `refs/remotes/origin/${branch}`])).ok
  let candidate = name
  for (let suffix = 2; await exists(candidate); suffix++) candidate = `${name}-${suffix}`

  const patterns = branchCleanup?.deletePatterns ?? []
  if (patterns.length > 0 && !matchesDeletePatterns(patterns, candidate)) {
    return { ok: false, message: `${candidate} は claude.local.json の branchCleanup.deletePatterns（${patterns.join('・')}）のどれにも当たらず、マージ後もリモートに残る。どれかに当たる名前を渡し直せ` }
  }

  return { ok: true, args: ['--repo', `path:${root}`, '--name', candidate, '--base-branch', base], branch: candidate }
}

const ORCA_WORKTREE_CREATE = new RegExp(`${CMD_HEAD}orca${SP}+worktree${SP}+create(?=${SP}|$)`, 'gm')

/** 親を明示していない `orca worktree create` の `--repo` の値と、`--parent-worktree` を差し込む位置。クォートの外に1回だけ現れ、`--repo` を付けたときだけ返す。 */
export function unparentedCreate(command: string): { repo: string; at: number } | undefined {
  const raw = [...command.matchAll(ORCA_WORKTREE_CREATE)]
  const head = raw[0]
  if (raw.length !== 1 || head === undefined || [...stripQuoted(command).matchAll(ORCA_WORKTREE_CREATE)].length !== 1) return undefined
  const create = quotedCommandWords(stripQuoted(command, true)).find(ws => ws[0]?.split('/').at(-1) === 'orca' && ws[1] === 'worktree' && ws[2] === 'create')
  const args = create?.slice(3) ?? []
  if (args.some(w => w === '--no-parent' || w === '--parent-worktree' || w.startsWith('--parent-worktree='))) return undefined
  const i = args.findIndex(w => w === '--repo' || w.startsWith('--repo='))
  const repo = args[i] === '--repo' ? args[i + 1] : args[i]?.slice('--repo='.length)
  if (repo === undefined || repo === '') return undefined

  return { repo, at: head.index + head[0].length }
}

type OrcaRepo = { id?: string; path?: string; displayName?: string }

/** `--repo` の値（path:・id:・name:）が指すリポジトリの本体のチェックアウト。 */
async function selectedRepoRoot($: EngineInterface, cwd: string, selector: string): Promise<string | undefined> {
  const [kind = '', ...rest] = selector.split(':')
  const value = rest.join(':')
  if (kind === 'path') return mainRoot($, resolvePath(value, cwd))
  if (kind !== 'id' && kind !== 'name') return undefined
  const { ok, result } = await orcaJson($, ['repo', 'list'])
  const repos = ok ? ((result as { repos?: OrcaRepo[] } | undefined)?.repos ?? []) : []

  return repos.find(r => (kind === 'id' ? r.id : r.displayName) === value)?.path
}

/** cwd と別のリポジトリへの `orca worktree create` で親を明示していなければ、Orca が今のワークスペースを親にしないよう、そのリポジトリの本体を親にしたコマンドを返す。 */
export async function withRepoParent($: EngineInterface, command: string, cwd: string): Promise<string | undefined> {
  const create = unparentedCreate(command)
  if (create === undefined) return undefined
  const target = await selectedRepoRoot($, cwd, create.repo)
  if (target === undefined || target === (await mainRoot($, cwd))) return undefined

  return `${command.slice(0, create.at)} --parent-worktree ${shellQuote(`path:${target}`)}${command.slice(create.at)}`
}
