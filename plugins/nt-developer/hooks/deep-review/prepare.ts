import type { EngineInterface } from 'claude-code'
import type { NkDeveloperSpecs } from '../../types'
import { throwIfCancelled } from './agents'
import { isBotLogin, isDocsOrLockOnly } from './findings'
import { collectReviewSkills, trimBulkDataDiffs } from './inputs'
import { abortedRun, appendRun, loadRecord, recordPath, stateDir, type ReviewRecord } from './record'
import { loadRepoConfig, type RepoConfig } from './repo-config'
import { isFrontendFile } from '../shell/frontend-files'
import { gh, git, run } from '../shell/process'
import { rulesSkills } from '../shell/rules-skills'
import { worktreeBaseBranch } from '../shell/repo'
import { collectHistory } from './history'
import { collectOpenPrs } from './open-prs'
import { searchForReview } from '../doc-search/run'

/** 見られない仕様を飛ばしたときの警告の先頭。 */
export const SKIPPED_SPEC_WARNING = '見られない仕様を飛ばした'

export type ReviewRequest = {
  target: string
  baseBranch: string
  unattended: boolean
}

export type Prepared = {
  projectRoot: string
  mainRoot: string
  repo: string
  runDir: string
  stateDir: string
  recordPath: string
  record: ReviewRecord
  target: string
  prNumber: string
  isOwnChange: boolean
  /** 他人の PR の作成者について窓口の author が返した注記。 */
  authorNote: string
  baseBranch: string
  head: string
  diffFrom: string
  isIncremental: boolean
  isLight: boolean
  lightReason: string
  changedFiles: string[]
  diffPath: string
  rulesPath: string
  prContextPath: string
  planPath: string
  personalRuleFiles: string[]
  qualityAxesPath: string
  repoConfig: RepoConfig
  libraries: string[]
  specs: NkDeveloperSpecs['files']
  searchOnlySpecUrls: string[]
  docFiles: string[]
  /** 過去の計画の検索結果と関連 PR の一覧。軽いレビューでは空。 */
  historyPath: string
  historyPrPaths: string[]
  /** 変更ファイルが重なるオープン PR の一覧と PR ごとのファイル。重なる PR が無い・軽いレビューでは空。 */
  openPrsPath: string
  openPrPaths: string[]
  /** 資料の横断検索の結果。軽いレビューでは空。 */
  docSearchPath: string
}

export type PrepareOutcome =
  | { kind: 'ready'; prepared: Prepared; warnings: string[] }
  | { kind: 'abort'; reason: string }
  | { kind: 'choose-base'; candidates: string[] }

type PrInfo = {
  number: number
  title: string
  body: string
  headRefName: string
  baseRefName: string
  headRefOid: string
  author: { login: string }
}

export function parseJson<T>(text: string): T | undefined {
  try {
    return JSON.parse(text) as T
  } catch {
    return undefined
  }
}

/** 差分のファイル見出しから、変更後のパス（削除は変更前のパス）を並べる。 */
export function changedFilesOf(diff: string): string[] {
  const files = new Set<string>()
  let removed = ''
  for (const line of diff.split('\n')) {
    if (line.startsWith('--- a/')) removed = line.slice(6)
    else if (line.startsWith('+++ b/')) files.add(line.slice(6))
    else if (line === '+++ /dev/null' && removed) files.add(removed)
  }

  return [...files]
}

export async function resolveRoots($: EngineInterface): Promise<{ projectRoot: string; mainRoot: string } | undefined> {
  const cwd = await $.session.root()
  const top = await git($, cwd, ['rev-parse', '--show-toplevel'])
  const common = await git($, cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  if (!top.ok || !common.ok) return undefined

  return { projectRoot: top.stdout.trim(), mainRoot: common.stdout.trim().replace(/\/\.git\/?$/, '') }
}

async function defaultBranch($: EngineInterface, root: string): Promise<string> {
  const head = await git($, root, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])
  if (head.ok) return head.stdout.trim().replace(/^origin\//, '')
  for (const b of ['main', 'master', 'develop']) {
    if ((await git($, root, ['show-ref', '--verify', '--quiet', `refs/heads/${b}`])).ok) return b
  }

  return 'main'
}

async function baseCandidates($: EngineInterface, root: string, fallback: string): Promise<string[]> {
  const remotes = await git($, root, ['branch', '-r', '--format=%(refname:short)'])
  const integration = remotes.stdout
    .split('\n')
    .map(b => b.replace(/^origin\//, ''))
    .filter(b => /^(develop|staging|release\/.+)$/.test(b) && b !== fallback)

  return integration.length > 0 ? [fallback, ...integration] : []
}

async function isAncestor($: EngineInterface, root: string, commit: string, head: string): Promise<boolean> {
  return commit !== '' && (await git($, root, ['merge-base', '--is-ancestor', commit, head])).ok
}

/** 比較元を origin から取り直す。手元の変更では、コミットの ID を直接渡すことも許す。 */
async function resolveCompareRef($: EngineInterface, root: string, baseBranch: string, allowCommit: boolean): Promise<{ ok: true; ref: string } | { ok: false; error: string }> {
  if (allowCommit && /^[0-9a-f]{7,40}$/.test(baseBranch) && (await git($, root, ['rev-parse', '--verify', '--quiet', `${baseBranch}^{commit}`])).ok) return { ok: true, ref: baseBranch }
  const fetched = await git($, root, ['fetch', 'origin', baseBranch])
  if (fetched.ok) return { ok: true, ref: `origin/${baseBranch}` }

  return { ok: false, error: `origin/${baseBranch} を fetch できなかった: ${fetched.stderr.trim()}` }
}

/** 前回レビューしたコミットの後に base を取り込んだか（取り込んだ差分には他人の変更が混ざる）。 */
async function baseMergedSince($: EngineInterface, root: string, last: string, baseRef: string): Promise<boolean> {
  const before = (await git($, root, ['merge-base', last, baseRef])).stdout.trim()
  const now = (await git($, root, ['merge-base', 'HEAD', baseRef])).stdout.trim()

  return before !== now
}

/** 手元の変更（まだ add していない新規ファイルを含む）を比較元と比べた差分を取る。実インデックスは触らない。 */
async function localDiff($: EngineInterface, root: string, runDir: string, from: string): Promise<{ ok: boolean; text: string; error: string }> {
  const indexPath = (await git($, root, ['rev-parse', '--path-format=absolute', '--git-path', 'index'])).stdout.trim()
  const tmpIndex = `${runDir}/tmp-index`
  const copied = await run($, ['cp', indexPath, tmpIndex])
  if (!copied.ok) return { ok: false, text: '', error: `インデックスを複製できなかった: ${copied.stderr}` }
  const env = { GIT_INDEX_FILE: tmpIndex }
  await run($, ['git', '-C', root, 'add', '-N', '.'], { env })
  const diff = await run($, ['git', '-C', root, 'diff', from], { env, timeoutMs: 300_000 })
  await run($, ['rm', '-f', tmpIndex])

  return { ok: diff.ok, text: diff.stdout, error: diff.stderr }
}

/** PR のときは base ブランチの最新から、それ以外は手元から、ルール類のファイルを読む。 */
async function readRuleFile($: EngineInterface, root: string, baseRef: string, rel: string): Promise<string | undefined> {
  if (baseRef) {
    const r = await git($, root, ['show', `${baseRef}:${rel}`])
    return r.ok ? r.stdout : undefined
  }

  const path = `${root}/${rel}`
  return (await $.fs.exists(path)) ? $.fs.read(path) : undefined
}

/** 変更したファイルに効く指示ファイル・`.claude/rules/`・rules skill を1つの本文にまとめる。baseRef があればその版で読む。 */
export async function collectRules($: EngineInterface, root: string, baseRef: string, changedFiles: string[]): Promise<string> {
  const candidates = new Set(['AGENTS.md', 'CLAUDE.md', '.claude/CLAUDE.md'])
  for (const f of changedFiles) {
    const parts = f.split('/').slice(0, -1)
    for (let i = 1; i <= parts.length; i++) {
      const dir = parts.slice(0, i).join('/')
      candidates.add(`${dir}/AGENTS.md`)
      candidates.add(`${dir}/CLAUDE.md`)
    }
  }

  const ruleDir = baseRef
    ? (await git($, root, ['ls-tree', '--name-only', `${baseRef}`, '.claude/rules/'])).stdout.split('\n')
    : (await $.fs.exists(`${root}/.claude/rules`))
      ? (await $.fs.list(`${root}/.claude/rules`)).map(e => `.claude/rules/${e.name}`)
      : []
  for (const rel of ruleDir) {
    if (/\.md$/.test(rel) && !/\/local-[^/]*$/.test(rel)) candidates.add(rel)
  }

  const parts: string[] = []
  for (const rel of candidates) {
    const text = await readRuleFile($, root, baseRef, rel)
    if (text !== undefined) parts.push(`### ${rel}\n\n${text}`)
  }

  const skills = await collectReviewSkills($, root, baseRef)
  if (skills.trim()) parts.push(skills)

  return parts.join('\n\n')
}

export function qualityAxesPathOf(pluginRoot: string): string {
  return `${pluginRoot}/references/quality-axes.md`
}

/** 渡す個人ルールを選ぶ。判断軸は誰の変更にも渡し、書き方の規則（code-style 系 skill）は自分の変更にだけ渡す。baseline はリポジトリに rules skill が無いときだけ渡す。 */
export function personalRulePaths(pluginRoot: string, o: { isOwnChange: boolean; hasRulesSkill: boolean; hasCdk: boolean; changedFiles: string[] }): string[] {
  const files = [qualityAxesPathOf(pluginRoot)]
  if (!o.isOwnChange) return files
  files.push(`${pluginRoot}/skills/code-style/SKILL.md`)
  if (!o.hasRulesSkill) files.push(`${pluginRoot}/skills/code-style-baseline/SKILL.md`)
  if (o.changedFiles.some(isFrontendFile)) files.push(`${pluginRoot}/skills/code-style-frontend/SKILL.md`)
  if (o.changedFiles.some(f => /^\.github\/workflows\//.test(f))) files.push(`${pluginRoot}/skills/code-style-cicd/SKILL.md`)
  if (o.hasCdk) files.push(`${pluginRoot}/skills/code-style-cdk/SKILL.md`)

  return files
}

export async function personalRules($: EngineInterface, root: string, baseRef: string, pluginRoot: string, changedFiles: string[], isOwnChange: boolean): Promise<string[]> {
  const files = personalRulePaths(pluginRoot, {
    isOwnChange,
    hasRulesSkill: (await rulesSkills($, root, baseRef)).length > 0,
    hasCdk: await $.fs.exists(`${root}/cdk.json`),
    changedFiles,
  })

  const existing: string[] = []
  for (const f of files) if (await $.fs.exists(f)) existing.push(f)

  return existing
}

type ComposerLock = { packages?: { name: string; version: string; autoload?: { 'psr-4'?: Record<string, unknown> } }[] }
type NpmLock = { packages?: Record<string, { version?: string }> }

/** 差分の use / import / require に出てくるライブラリを、ロックファイルの版と一緒に並べる。 */
export function librariesInDiff(diff: string, composerLock: ComposerLock | undefined, npmLock: NpmLock | undefined): string[] {
  const added = diff
    .split('\n')
    .filter(l => l.startsWith('+') && !l.startsWith('+++'))
    .join('\n')
  const found = new Set<string>()
  for (const pkg of [...(composerLock?.packages ?? [])]) {
    const namespaces = Object.keys(pkg.autoload?.['psr-4'] ?? {})
    if (namespaces.some(ns => ns && added.includes(`use ${ns}`))) found.add(`${pkg.name} ${pkg.version}（composer）`)
  }

  const npmPackages = npmLock?.packages ?? {}
  for (const m of added.matchAll(/(?:from\s+|require\(\s*|import\(\s*|import\s+)['"]([^'"./][^'"]*)['"]/g)) {
    const spec = m[1] ?? ''
    const name = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : (spec.split('/')[0] ?? '')
    const version = npmPackages[`node_modules/${name}`]?.version
    if (version) found.add(`${name} ${version}（npm）`)
  }

  return [...found].sort()
}

async function readJsonFile<T>($: EngineInterface, path: string): Promise<T | undefined> {
  if (!(await $.fs.exists(path))) return undefined
  return parseJson<T>(await $.fs.read(path))
}

async function prContextText($: EngineInterface, root: string, repo: string, pr: PrInfo): Promise<string> {
  const review = await gh($, root, ['api', '--paginate', `repos/${repo}/pulls/${pr.number}/comments`, '--jq', '.[] | "- \\(.user.login)（\\(.path):\\(.line // .original_line // "-")）: \\(.body)"'])
  const conversation = await gh($, root, ['api', '--paginate', `repos/${repo}/issues/${pr.number}/comments`, '--jq', '.[] | "- \\(.user.login): \\(.body)"'])

  return [
    `### PR タイトル\n${pr.title}`,
    `### PR 本文\n${pr.body}`,
    `### head ブランチ\n${pr.headRefName}`,
    `### マージ先のブランチ\n${pr.baseRefName}`,
    `### 差分行へのコメント\n${review.stdout.trim() || '(なし)'}`,
    `### 会話コメント\n${conversation.stdout.trim() || '(なし)'}`,
  ].join('\n\n')
}

async function docFiles($: EngineInterface, root: string): Promise<string[]> {
  const r = await git($, root, ['ls-files', '--', 'docs/*.md', 'docs/**/*.md'])
  return r.stdout.split('\n').filter(Boolean).slice(0, 300)
}

/** 実行ごとのファイルを置く場所。1日より古いフォルダは次の deep-review の準備で消える。 */
export const cacheRootOf = (home: string): string => `${home}/.claude/cache/deep-review`

async function cleanupOldRuns($: EngineInterface, cacheRoot: string, now: number): Promise<void> {
  if (!(await $.fs.exists(cacheRoot))) return
  for (const e of await $.fs.list(cacheRoot)) {
    const stat = await $.fs.stat(`${cacheRoot}/${e.name}`)
    if (stat.kind === 'dir' && now - stat.mtimeMs > 86_400_000) await run($, ['rm', '-rf', `${cacheRoot}/${e.name}`])
  }
}

/** レビュアーを起動する前の準備をすべてやる。足りないものがあればここで中止する。signal が止まったら ReviewCancelled を投げる。 */
export async function prepare($: EngineInterface, request: ReviewRequest, signal?: AbortSignal): Promise<PrepareOutcome> {
  const warnings: string[] = []
  const pluginRoot = $.plugin.root
  const home = (await $.env.get('HOME')) ?? ''
  const roots = await resolveRoots($)
  if (!roots) return { kind: 'abort', reason: '作業フォルダが git リポジトリではない' }
  const { projectRoot, mainRoot } = roots

  const repoView = await gh($, projectRoot, ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'])
  if (!repoView.ok) return { kind: 'abort', reason: `gh repo view に失敗した: ${repoView.stderr.trim()}` }
  const repo = repoView.stdout.trim()

  const now = await $.clock.now()
  const cacheRoot = cacheRootOf(home)
  await cleanupOldRuns($, cacheRoot, now)
  const runDir = `${cacheRoot}/${new Date(now).toISOString().replace(/[:.]/g, '-')}`
  await $.fs.write(`${runDir}/.keep`, '')

  const target = request.target.trim()
  let pr: PrInfo | undefined
  let planText = ''
  if (/^\d+$/.test(target)) {
    const prView = await gh($, projectRoot, ['pr', 'view', target, '--json', 'number,title,body,headRefName,baseRefName,headRefOid,author'])
    if (prView.ok) {
      pr = parseJson<PrInfo>(prView.stdout)
    } else {
      const issue = await gh($, projectRoot, ['issue', 'view', target, '--json', 'title,body'])
      if (!issue.ok) return { kind: 'abort', reason: `#${target} は PR としても Issue としても見つからなかった` }
      const parsed = parseJson<{ title: string; body: string }>(issue.stdout)
      planText = `# ${parsed?.title ?? ''}\n\n${parsed?.body ?? ''}`
    }
  } else if (target.endsWith('.md')) {
    const path = target.startsWith('/') ? target : `${projectRoot}/${target}`
    if (!(await $.fs.exists(path))) return { kind: 'abort', reason: `計画書が見つからない: ${path}` }
    planText = await $.fs.read(path)
  } else if (target !== '') {
    return { kind: 'abort', reason: `「${target}」は使えない。PR 番号・Issue 番号・計画書（.md）のパスを渡すか、省略して手元の変更を base と比べろ` }
  }

  const head = (await git($, projectRoot, ['rev-parse', 'HEAD'])).stdout.trim()
  const branch = (await git($, projectRoot, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim()
  const key = pr ? `pr-${pr.number}` : `branch-${branch}`
  const dir = stateDir(home, repo)
  const path = recordPath(dir, key)
  const record = await loadRecord($, path, repo, key)
  const abort = async (reason: string): Promise<PrepareOutcome> => {
    await appendRun($, path, repo, key, abortedRun(now, target, head, request.unattended, reason), '')
    return { kind: 'abort', reason }
  }

  let baseBranch = request.baseBranch
  let isOwnChange = true
  let authorNote = ''
  if (pr) {
    if (pr.headRefOid !== head) {
      return abort(`手元のコミット（${head}）が PR の最新コミット（${pr.headRefOid}）と違う。PR のブランチ ${pr.headRefName} を最新に合わせてから再実行しろ`)
    }

    baseBranch = pr.baseRefName
    const me = await run($, ['gh', 'api', 'user', '--jq', '.login'])
    isOwnChange = me.stdout.trim() === pr.author.login
    if (!isOwnChange) authorNote = (await $.nkDeveloper.author({ login: pr.author.login })).note
  } else if (!baseBranch) {
    baseBranch = (await worktreeBaseBranch($, projectRoot)) ?? ''
  }

  if (!pr && !baseBranch) {
    const fallback = await defaultBranch($, projectRoot)
    const candidates = await baseCandidates($, projectRoot, fallback)
    if (candidates.length > 0) return { kind: 'choose-base', candidates }
    baseBranch = fallback
  }

  const compareRef = await resolveCompareRef($, projectRoot, baseBranch, !pr)
  if (!compareRef.ok) return abort(compareRef.error)

  const isIncremental = (await isAncestor($, projectRoot, record.last_reviewed_commit, head)) && !(await baseMergedSince($, projectRoot, record.last_reviewed_commit, compareRef.ref))
  let diffFrom: string
  let rawDiff: string
  if (pr && !isIncremental) {
    diffFrom = `PR #${pr.number} の base（${baseBranch}）`
    const d = await gh($, projectRoot, ['pr', 'diff', String(pr.number)], 300_000)
    if (!d.ok) return abort(`gh pr diff に失敗した: ${d.stderr.trim()}`)
    rawDiff = d.stdout
  } else if (pr) {
    diffFrom = `前回レビューしたコミット ${record.last_reviewed_commit.slice(0, 12)}`
    const d = await git($, projectRoot, ['diff', record.last_reviewed_commit, head])
    rawDiff = d.stdout
  } else {
    const from = isIncremental ? record.last_reviewed_commit : (await git($, projectRoot, ['merge-base', compareRef.ref, 'HEAD'])).stdout.trim()
    diffFrom = isIncremental ? `前回レビューしたコミット ${from.slice(0, 12)}` : `${compareRef.ref} との分岐点`
    const d = await localDiff($, projectRoot, runDir, from)
    if (!d.ok) return abort(`差分を取得できなかった: ${d.error.trim()}`)
    rawDiff = d.text
  }

  if (rawDiff.trim() === '') {
    return abort(isIncremental ? `${diffFrom}から変更が無い` : `${diffFrom}との差分が空だった`)
  }

  const diff = trimBulkDataDiffs(rawDiff)
  const changedFiles = changedFilesOf(diff)
  const diffPath = `${runDir}/diff.txt`
  await $.fs.write(diffPath, diff)

  const botLogin = pr && isBotLogin(pr.author.login)
  const isLight = Boolean(botLogin) || isDocsOrLockOnly(changedFiles)
  const lightReason = botLogin ? `bot（${pr?.author.login}）の PR` : isLight ? '変更がドキュメントとロックファイルだけ' : ''

  const baseRef = pr ? `origin/${baseBranch}` : ''
  const rulesPath = `${runDir}/rules.md`
  await $.fs.write(rulesPath, (await collectRules($, projectRoot, baseRef, changedFiles)) || '(なし)')

  let prContextPath = ''
  if (pr) {
    prContextPath = `${runDir}/pr.md`
    await $.fs.write(prContextPath, await prContextText($, projectRoot, repo, pr))
  }

  let planPath = ''
  if (planText) {
    planPath = `${runDir}/plan.md`
    await $.fs.write(planPath, planText)
  }

  const repoConfig = await loadRepoConfig($, projectRoot, mainRoot)
  const libraries = librariesInDiff(
    diff,
    await readJsonFile<ComposerLock>($, `${projectRoot}/composer.lock`),
    await readJsonFile<NpmLock>($, `${projectRoot}/package-lock.json`),
  )

  let specs: NkDeveloperSpecs['files'] = []
  let searchOnlySpecUrls: string[] = []
  let history = { listPath: '', prBodyPaths: [] as string[] }
  let openPrs = { listPath: '', prPaths: [] as string[] }
  let docSearchPath = ''
  if (!isLight) {
    const sourceText = [repoConfig.specSources, prContextPath ? await $.fs.read(prContextPath) : '', planText].join('\n')
    const fetchedSpecs = await $.nkDeveloper.specs({ text: sourceText, runDir }, { signal })
    throwIfCancelled(signal)
    if (fetchedSpecs.failures.length > 0) {
      return abort(`仕様を取得できなかった:\n${fetchedSpecs.failures.map(f => `- ${f.url}: ${f.reason}`).join('\n')}`)
    }

    for (const s of fetchedSpecs.skipped) warnings.push(`${SKIPPED_SPEC_WARNING}（ページが無いか権限が無い）: ${s.url}: ${s.reason.slice(0, 200)}`)
    specs = fetchedSpecs.files
    searchOnlySpecUrls = fetchedSpecs.searchOnly
    const searched = await searchForReview($, [pr ? `${pr.title}\n${pr.body}` : branch, planText].join('\n'), signal)
    throwIfCancelled(signal)
    if ('abort' in searched) return abort(searched.abort)

    docSearchPath = `${runDir}/doc-search.md`
    await $.fs.write(docSearchPath, searched.text)
    const historyText = [pr ? `${pr.title}\n${pr.body}\n${pr.headRefName}` : branch, planText].join('\n')
    history = await collectHistory($, projectRoot, repo, compareRef.ref, runDir, historyText, changedFiles, pr ? String(pr.number) : '')
    const collected = await collectOpenPrs($, projectRoot, runDir, changedFiles, pr ? String(pr.number) : '', pr ? pr.headRefName : branch)
    if (collected.error) warnings.push(collected.error)
    openPrs = collected
  }

  return {
    kind: 'ready',
    warnings,
    prepared: {
      projectRoot,
      mainRoot,
      repo,
      runDir,
      stateDir: dir,
      recordPath: path,
      record,
      target,
      prNumber: pr ? String(pr.number) : '',
      isOwnChange,
      authorNote,
      baseBranch,
      head,
      diffFrom,
      isIncremental,
      isLight,
      lightReason,
      changedFiles,
      diffPath,
      rulesPath,
      prContextPath,
      planPath,
      personalRuleFiles: [...(await personalRules($, projectRoot, baseRef, pluginRoot, changedFiles, isOwnChange)), ...repoConfig.reviewRuleFiles],
      qualityAxesPath: qualityAxesPathOf(pluginRoot),
      repoConfig,
      libraries,
      specs,
      searchOnlySpecUrls,
      docFiles: await docFiles($, projectRoot),
      historyPath: history.listPath,
      historyPrPaths: history.prBodyPaths,
      openPrsPath: openPrs.listPath,
      openPrPaths: openPrs.prPaths,
      docSearchPath,
    },
  }
}
