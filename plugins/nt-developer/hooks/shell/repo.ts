import type { EngineInterface } from 'claude-code'
import { gh, git, run } from './process'

/** `..`・`.` と重なった `/` を畳んだ絶対パス。 */
export function normalizePath(path: string): string {
  const parts: string[] = []
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return `/${parts.join('/')}`
}

export function resolvePath(path: string, base: string): string {
  return normalizePath(path.startsWith('/') ? path : `${base}/${path}`)
}

export const dirname = (path: string) => path.slice(0, path.lastIndexOf('/')) || '/'
export const basename = (path: string) => path.slice(path.lastIndexOf('/') + 1)

export async function isDirectory($: EngineInterface, path: string): Promise<boolean> {
  return (await $.fs.stat(path).catch(() => undefined))?.kind === 'dir'
}

/** 実在する一番近い親のフォルダ。 */
export async function nearestExistingDir($: EngineInterface, path: string): Promise<string> {
  let dir = dirname(path)
  while (dir !== '/' && !(await isDirectory($, dir))) dir = dirname(dir)
  return dir
}

/** git の共通フォルダ（`.git`）の絶対パス。ワークツリーでも本体と同じ値になる。git 管理外なら undefined。 */
export async function gitCommonDir($: EngineInterface, dir: string): Promise<string | undefined> {
  const r = await git($, dir, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  return r.ok ? r.stdout.trim() || undefined : undefined
}

/** 本体のチェックアウトの絶対パス。 */
export async function mainRoot($: EngineInterface, dir: string): Promise<string | undefined> {
  const common = await gitCommonDir($, dir)
  return common === undefined ? undefined : dirname(common)
}

export async function worktreeRoot($: EngineInterface, dir: string): Promise<string | undefined> {
  const r = await git($, dir, ['rev-parse', '--path-format=absolute', '--show-toplevel'])
  return r.ok ? r.stdout.trim() || undefined : undefined
}

/** 本体のチェックアウトか。ワークツリーの `--git-dir` は `.git/worktrees/<名前>` を指し、共通フォルダと一致しない。 */
export async function isMainCheckout($: EngineInterface, dir: string): Promise<boolean> {
  const common = await gitCommonDir($, dir)
  if (common === undefined) return false
  const r = await git($, dir, ['rev-parse', '--path-format=absolute', '--git-dir'])
  return r.ok && r.stdout.trim() === common
}

/** 本体の `claude.local.json` の worktree.enforce が true のリポジトリなら、本体のフォルダ名。 */
export async function enforcedRepoName($: EngineInterface, dir: string): Promise<string | undefined> {
  const root = await mainRoot($, dir)
  if (root === undefined || (await localConfig($, dir)).worktree?.enforce !== true) return undefined
  return basename(root)
}

export async function currentBranch($: EngineInterface, dir: string): Promise<string | undefined> {
  const r = await git($, dir, ['symbolic-ref', '--short', 'HEAD'])
  return r.ok ? r.stdout.trim() || undefined : undefined
}

/** シンボリックリンクを辿った実体のパス。まだ無い部分は、実在する一番近い親の実体の下に付け直す。 */
export async function realPath($: EngineInterface, path: string): Promise<string> {
  const dir = (await isDirectory($, path)) ? path : await nearestExistingDir($, path)
  const r = await run($, ['pwd', '-P'], { cwd: dir })
  const base = r.ok && r.stdout.trim() !== '' ? r.stdout.trim() : dir
  return `${base}${path.slice(dir.length)}`
}

/** git の無視対象か。シンボリックリンクを挟むと check-ignore が範囲外で落ちるので、実体のフォルダから聞く。 */
export async function isIgnored($: EngineInterface, path: string): Promise<boolean> {
  const target = await realPath($, path)
  return (await git($, await nearestExistingDir($, target), ['check-ignore', '-q', '--', target])).ok
}

/** origin の `owner/repo`。 */
export async function originOwnerRepo($: EngineInterface, dir: string): Promise<string | undefined> {
  const url = (await git($, dir, ['remote', 'get-url', 'origin'])).stdout.trim()
  return /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/.exec(url)?.[1]
}

/** 本体のチェックアウト直下の `claude.local.json`。無い・壊れていれば空。 */
export async function localConfig($: EngineInterface, dir: string): Promise<LocalConfig> {
  const root = await mainRoot($, dir)
  if (root === undefined) return {}
  const text = await $.fs.read(`${root}/claude.local.json`).catch(() => undefined)
  if (text === undefined) return {}
  try {
    return JSON.parse(text) as LocalConfig
  } catch {
    return {}
  }
}

/** `origin/develop`・`refs/remotes/origin/develop` の形の値をブランチ名にする。 */
export function branchNameOf(ref: string): string {
  return ref.trim().replace(/^refs\/(remotes|heads)\//, '').replace(/^origin\//, '')
}

/**
 * branch（省くと dir の今のブランチ）の元ブランチ名。git 設定 `branch.<名前>.base`、本体の `claude.local.json` の worktree.baseBranch の順に引き、どちらも無ければ undefined。
 *
 * `branch.<名前>.base` は Orca がワークツリーを作るときに書く。origin に無いブランチ（コミットやタグを元にしたとき）は使わない。
 */
export async function worktreeBaseBranch($: EngineInterface, dir: string, branch?: string): Promise<string | undefined> {
  branch ??= await currentBranch($, dir)
  if (branch !== undefined) {
    const recorded = branchNameOf((await git($, dir, ['config', '--get', `branch.${branch}.base`])).stdout)
    if (recorded !== '' && (await git($, dir, ['show-ref', '--verify', '--quiet', `refs/remotes/origin/${recorded}`])).ok) return recorded
  }
  const name = branchNameOf((await localConfig($, dir)).worktree?.baseBranch ?? '')
  return name === '' ? undefined : name
}

/** ログイン画面の URL・入力欄の CSS セレクタと入れる値・送信ボタンの CSS セレクタ。 */
export type LoginForm = { url?: string; fields?: Record<string, string>; submit?: string }

export type LocalConfig = {
  skipConfirm?: { sessionSplit?: boolean }
  worktree?: {
    use?: boolean
    enforce?: boolean
    baseBranch?: string
    name?: string
    labelRules?: { prefix?: string; name: string; baseBranch: string }[]
    versionBranch?: { pattern: string; releaseBranch: string }
  }
  deploy?: unknown
  aws?: { profiles?: Record<string, string> } & Record<string, unknown>
  commentGuard?: { excludePaths?: string[]; extraPatterns?: string[] }
  browser?: {
    viewport?: { width?: number; height?: number }
    login?: { form?: LoginForm; command?: string[] } & Record<string, unknown>
  } & Record<string, unknown>
  branchCleanup?: { deletePatterns?: string[] }
  merge?: { admin?: boolean }
  pr?: { noReviewer?: boolean; confirmBody?: boolean }
}

/** `claude.local.json` の `browser` を、会話に出せる JSON の文章にする。`login.form.fields` は入力する値（パスワード等）なので除く。無ければ空文字。 */
export function browserRulesText(browser: LocalConfig['browser']): string {
  if (!browser) return ''
  const copy = JSON.parse(JSON.stringify(browser)) as NonNullable<LocalConfig['browser']>
  delete copy.login?.form?.fields
  return JSON.stringify(copy, null, 2)
}

/** branch が `branchCleanup.deletePatterns` のどれかに当たるか。正規表現として読めない型は飛ばす。 */
export function matchesDeletePatterns(patterns: readonly string[], branch: string): boolean {
  return patterns.some(p => {
    try {
      return new RegExp(p).test(branch)
    } catch {
      return false
    }
  })
}

/** ブランチ名が `issue-<番号>` ならその番号。 */
export function branchIssue(branch: string): number | undefined {
  const n = /^issue-([0-9]+)$/.exec(branch)?.[1]
  return n === undefined ? undefined : Number(n)
}

/** git 設定 `branch.<名前>.issue` に branch の Issue の番号を書き、issue が無ければ消す。ブランチがまだ無くても書け、ブランチを消すと git が一緒に消す。 */
export async function recordBranchIssue($: EngineInterface, dir: string, branch: string, issue: number | undefined): Promise<void> {
  await git($, dir, issue === undefined ? ['config', '--unset', `branch.${branch}.issue`] : ['config', `branch.${branch}.issue`, String(issue)])
}

/**
 * branch（省くと dir の今のブランチ）の Issue の番号。ブランチ名 `issue-<番号>`、git 設定 `branch.<名前>.issue` の順に引き、pr が true ならブランチの開いている PR の Development 欄の Issue も引く。
 */
export async function issueOf($: EngineInterface, dir: string, opts: { branch?: string; pr?: boolean } = {}): Promise<number | undefined> {
  const branch = opts.branch ?? (await currentBranch($, dir))
  if (branch === undefined) return undefined

  const named = branchIssue(branch)
  if (named !== undefined) return named
  const recorded = Number((await git($, dir, ['config', '--get', `branch.${branch}.issue`])).stdout.trim())
  if (Number.isInteger(recorded) && recorded > 0) return recorded
  if (opts.pr !== true) return undefined

  const r = await gh($, dir, ['pr', 'list', '--head', branch, '--state', 'open', '--json', 'closingIssuesReferences', '-q', '.[0].closingIssuesReferences[0].number'], 30_000)
  const linked = Number(r.stdout.trim())
  return r.ok && Number.isInteger(linked) && linked > 0 ? linked : undefined
}

export type PlanRef = { kind: 'issue'; number: number; root: string }

/** dir の作業の計画の Issue。ブランチ名・git 設定の Issue、（pr が false でなければ）ブランチの PR の Issue の順に引く。 */
export async function findPlan($: EngineInterface, dir: string, opts: { pr?: boolean } = {}): Promise<PlanRef | undefined> {
  const root = await worktreeRoot($, dir)
  if (root === undefined) return undefined

  const branch = await currentBranch($, dir)
  const issue = branch === undefined ? undefined : await issueOf($, dir, { branch, pr: opts.pr !== false })

  return issue === undefined ? undefined : { kind: 'issue', number: issue, root }
}

export async function readPlan($: EngineInterface, plan: PlanRef): Promise<string | undefined> {
  const r = await gh($, plan.root, ['issue', 'view', String(plan.number), '--json', 'body', '--jq', '.body'], 30_000)

  return r.ok ? r.stdout : undefined
}

/** dir の作業の計画の本文。特定できなければ undefined。PR の Development 欄の Issue は計画を書いていないことがあるので引かない。 */
export async function lookupPlanBody($: EngineInterface, dir: string): Promise<string | undefined> {
  const plan = await findPlan($, dir, { pr: false })

  return plan === undefined ? undefined : readPlan($, plan)
}
