import type { EngineInterface } from 'claude-code'
import { gh, git } from './process'
import { type LocalConfig, localConfig, mainRoot, matchesDeletePatterns, recordBranchIssue } from './repo'

export type WorktreeArgs = { ok: true; args: string[] } | { ok: false; message: string }

/** ワークツリーを作るときの手順の案内。 */
export const WORKTREE_CREATE_GUIDE =
  'mcp__nt-developer__worktree_args ツールに Issue の番号か label を渡して出た引数に --agent claude --prompt "<引き継ぎ内容>" を足して orca worktree create を実行しろ。issue は本体の claude.local.json の worktree.name の <番号> を埋め、--issue で Orca のカードを Issue に紐づける。worktree.name に <番号> が無ければ、Issue の無い作業は label だけで作れる（<番号> があればツールが Issue を作れと返す）'

type Worktree = NonNullable<LocalConfig['worktree']>
type VersionBranch = NonNullable<Worktree['versionBranch']>

/** worktree.name の `<番号>`・`<名前>` を埋める。label が `<名前>` より前の部分で始まっていれば、二重にならないよう削ってから差し込む。 */
export function fillWorktreeName(template: string, opts: { issue?: number; label?: string }): string {
  let name = template
  if (opts.issue !== undefined) name = name.replaceAll('<番号>', String(opts.issue))
  if (opts.label === undefined) return name
  const prefix = name.split('<名前>')[0] ?? ''
  const label = prefix !== '' && opts.label.startsWith(prefix) ? opts.label.slice(prefix.length) : opts.label
  return name.replaceAll('<名前>', label)
}

/** 引数を空白区切りの1行にする。空白を含む引数はシングルクォートで囲み、Bash に貼っても parseArgs でも同じ配列に戻る。 */
export function formatArgs(args: readonly string[]): string {
  return args.map(a => (/\s/.test(a) ? `'${a.replaceAll("'", `'\\''`)}'` : a)).join(' ')
}

/** formatArgs の1行を引数の配列に戻す。 */
export function parseArgs(line: string): string[] {
  return [...line.matchAll(/'((?:[^']|'\\'')*)'|(\S+)/g)].map(m => (m[1] === undefined ? (m[2] ?? '') : m[1].replaceAll(`'\\''`, "'")))
}

export type WorktreeArgsInput = { issue?: number; label?: string }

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

/** `orca worktree create` に渡す `--repo`・`--name`・`--base-branch`・`--issue` を、本体の `claude.local.json` の worktree から組み立てる。作るブランチの git 設定 `branch.<名前>.issue` に issue を書き、issue が無ければ消す。 */
export async function worktreeArgs($: EngineInterface, cwd: string, opts: WorktreeArgsInput): Promise<WorktreeArgs> {
  const root = await mainRoot($, cwd)
  if (root === undefined) return { ok: false, message: 'git のリポジトリの中で実行しろ' }
  const { worktree, branchCleanup } = await localConfig($, cwd)
  if (worktree?.use === false) {
    return { ok: false, message: 'このリポジトリはワークツリーを使わない（claude.local.json の worktree.use が false）。本体でブランチを切れ' }
  }
  if (!worktree?.baseBranch || !worktree.name) {
    return { ok: false, message: `${root}/claude.local.json に worktree.baseBranch と worktree.name が無い。ユーザーに聞いて書き込め` }
  }
  const rule = pickLabelRule({ ...worktree, name: worktree.name, baseBranch: worktree.baseBranch }, opts.label)
  let name = fillWorktreeName(rule.name, { ...opts, ...(rule.label === undefined ? {} : { label: rule.label }) })
  let base = rule.baseBranch
  if (`${name}${base}`.includes('<版>')) {
    if (worktree.versionBranch === undefined) return { ok: false, message: `${root}/claude.local.json に worktree.versionBranch が無く、<版> を埋められない` }
    const version = await activeVersionBranch($, root, worktree.versionBranch)
    if ('error' in version) return { ok: false, message: version.error }
    name = name.replaceAll('<版>', version.branch)
    base = base.replaceAll('<版>', version.branch)
  }
  if (/<.*>/.test(name)) {
    const hint = name.includes('<番号>') ? 'issue を渡せ。Issue がまだ無ければ gh issue create で作ってその番号を渡せ' : 'issue か label を渡せ'
    return { ok: false, message: `worktree.name の ${rule.name} を埋めきれない。${hint}` }
  }

  const exists = async (branch: string) =>
    (await git($, root, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])).ok ||
    (await git($, root, ['show-ref', '--verify', '--quiet', `refs/remotes/origin/${branch}`])).ok
  let candidate = name
  for (let suffix = 2; await exists(candidate); suffix++) candidate = `${name}-${suffix}`

  const patterns = branchCleanup?.deletePatterns ?? []
  if (patterns.length > 0 && !matchesDeletePatterns(patterns, candidate)) {
    return { ok: false, message: `${candidate} は claude.local.json の branchCleanup.deletePatterns（${patterns.join('・')}）のどれにも当たらず、マージ後もリモートに残る。どれかに当たる名前になるよう label か issue を渡し直せ` }
  }

  const args = ['--repo', `path:${root}`, '--name', candidate, '--base-branch', base]
  if (opts.issue !== undefined) args.push('--issue', String(opts.issue))
  await recordBranchIssue($, root, candidate, opts.issue)
  return { ok: true, args }
}
