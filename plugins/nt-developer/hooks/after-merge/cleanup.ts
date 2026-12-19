import type { EngineInterface } from 'claude-code'
import { hasLocalChanges, liveWorktreePaths, removeWorktree } from '../shell/orca'
import { gh, git, pause, run } from '../shell/process'
import { branchIssue, issueOf, mainRoot, worktreeRoot } from '../shell/repo'
import { type StoppedProcess, stoppedNote } from '../shell/worktree-processes'
import { worktrees } from './sync'

type IssueRef = { number: number; ref: string[] }

async function repoName($: EngineInterface, cwd: string): Promise<string> {
  return (await gh($, cwd, ['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner'], 30_000)).stdout.trim()
}

async function defaultBranchOf($: EngineInterface, repo: string): Promise<string> {
  return (await run($, ['gh', 'repo', 'view', repo, '--json', 'defaultBranchRef', '-q', '.defaultBranchRef.name'], { timeoutMs: 30_000 })).stdout.trim()
}

/** 開いている Issue を閉じ、閉じた・閉じられなかった番号を知らせる文にする。 */
async function closeOpenIssues($: EngineInterface, pr: number, issues: readonly IssueRef[]): Promise<string | undefined> {
  const closed: string[] = []
  const failed: string[] = []
  for (const issue of issues) {
    const issueState = (await run($, ['gh', 'issue', 'view', ...issue.ref, '--json', 'state', '-q', '.state'], { timeoutMs: 30_000 })).stdout.trim()
    if (issueState !== 'OPEN') continue
    if ((await run($, ['gh', 'issue', 'close', ...issue.ref], { timeoutMs: 30_000 })).ok) closed.push(`#${issue.number}`)
    else failed.push(`#${issue.number}`)
  }
  const lines: string[] = []
  if (closed.length > 0) lines.push(`✅ マージした PR #${pr} の Issue のうち、開いたままのものを閉じました: ${closed.join(' ')}`)
  if (failed.length > 0) lines.push(`⚠️ マージした PR #${pr} の Issue を閉じられませんでした。手動で閉じてください: ${failed.join(' ')}`)
  return lines.length === 0 ? undefined : lines.join('\n')
}

/** マージする前に、PR の head のブランチの Issue を引く。マージでブランチが消えると git 設定 `branch.<名前>.issue` も消える。 */
export async function prHeadIssue($: EngineInterface, cwd: string, pr: number): Promise<number | undefined> {
  const head = (await gh($, cwd, ['pr', 'view', String(pr), '--json', 'headRefName', '-q', '.headRefName'], 30_000)).stdout.trim()
  return head === '' ? undefined : issueOf($, cwd, { branch: head })
}

/** マージした PR がデフォルトブランチ宛てなら、紐付いた Issue と head のブランチの Issue（マージ前に引いた headIssue、無ければ今引けるもの）のうち開いているものを閉じる。repoArg が別のリポジトリなら、ブランチの Issue はブランチ名 `issue-<番号>` からだけ引く。知らせる文を返す。 */
export async function closeLinkedIssues($: EngineInterface, cwd: string, pr: number, repoArg: string | undefined, headIssue?: number): Promise<string | undefined> {
  const repo = repoArg ?? (await repoName($, cwd))
  if (repo === '') return undefined
  // GitHub はマージから数秒遅れて自分で Issue を閉じることがあるので、その分を待ってから状態を見る。
  await pause($, 5)
  const view = await run($, ['gh', 'pr', 'view', String(pr), '-R', repo, '--json', 'state,baseRefName,headRefName,closingIssuesReferences'], { timeoutMs: 30_000 })
  if (!view.ok) return undefined
  const { state, baseRefName, headRefName = '', closingIssuesReferences = [] } = JSON.parse(view.stdout) as {
    state: string
    baseRefName: string
    headRefName?: string
    closingIssuesReferences?: { number: number; url: string }[]
  }
  if (state !== 'MERGED') return undefined
  const defaultBranch = await defaultBranchOf($, repo)
  if (defaultBranch === '' || baseRefName !== defaultBranch) return undefined
  const issues: IssueRef[] = closingIssuesReferences.map(i => ({ number: i.number, ref: [i.url] }))
  const own = headIssue ?? (repoArg === undefined ? await issueOf($, cwd, { branch: headRefName }) : branchIssue(headRefName))
  if (own !== undefined && !issues.some(i => i.number === own)) issues.push({ number: own, ref: [String(own), '-R', repo] })
  return closeOpenIssues($, pr, issues)
}

/** branch の PR がデフォルトブランチにマージ済みなら、開いている同じリポジトリの Issue（own）を閉じる。知らせる文を返す。 */
async function closeBranchIssue($: EngineInterface, repo: string, branch: string, own: number): Promise<string | undefined> {
  const defaultBranch = await defaultBranchOf($, repo)
  if (defaultBranch === '') return undefined
  const merged = await run($, ['gh', 'pr', 'list', '-R', repo, '--head', branch, '--base', defaultBranch, '--state', 'merged', '--json', 'number', '-q', '.[0].number'], { timeoutMs: 30_000 })
  const pr = Number(merged.stdout.trim())
  if (!merged.ok || !Number.isInteger(pr) || pr <= 0) return undefined
  return closeOpenIssues($, pr, [{ number: own, ref: [String(own), '-R', repo] }])
}

const FETCH_TIMEOUT_MS = 15_000

/** 上流も origin の同名ブランチも無く、どのリモートにも無いコミットを持たず、どのワークツリーにもチェックアウトされていないローカルブランチ。 */
async function localOnlyBranches($: EngineInterface, main: string, checkedOut: ReadonlySet<string>): Promise<string[]> {
  const refs = (await git($, main, ['for-each-ref', '--format=%(refname:short)%09%(upstream)', 'refs/heads'])).stdout
  const candidates = refs
    .split('\n')
    .map(l => l.split('\t'))
    .filter(([branch = '', upstream = '']) => branch !== '' && upstream === '' && !checkedOut.has(branch))
    .map(([branch = '']) => branch)
  const result: string[] = []
  for (const branch of candidates) {
    if ((await git($, main, ['show-ref', '--verify', '--quiet', `refs/remotes/origin/${branch}`])).ok) continue
    const unpushed = (await git($, main, ['rev-list', '--count', `refs/heads/${branch}`, '--not', '--remotes'])).stdout.trim()
    if (unpushed === '0') result.push(branch)
  }
  return result
}

/**
 * git fetch・pull の後に、リモートで消えたブランチ（gone）のワークツリーとローカルのブランチを畳み、一度も push していない用済みのブランチを消す。畳んだブランチに Issue があり、その PR がマージ済みなら、開いている Issue を閉じる。知らせる文を返す。
 *
 * 今のワークツリー・未コミットの変更があるもの・別の会話が端末を開いているもの・リモートに無いコミットが残るものは畳まない。push していないブランチはワークツリーごとは畳まず、どのワークツリーにも無いものだけを消す（作ったばかりで会話をまだ起動していないワークツリーも同じ形をしている）。
 */
export async function pruneStaleBranches($: EngineInterface, cwd: string): Promise<string | undefined> {
  const current = await worktreeRoot($, cwd)
  const main = await mainRoot($, cwd)
  if (current === undefined || main === undefined) return undefined
  // 直前のコマンドが prune を伴わないと gone が立たないので、判定の前に最新化する。
  if ((await git($, main, ['remote'])).stdout.split('\n').includes('origin')) {
    await run($, ['git', '-C', main, 'fetch', '--prune', '--quiet', 'origin'], { timeoutMs: FETCH_TIMEOUT_MS })
  }
  const gone = (await git($, main, ['branch', '-vv'])).stdout
    .split('\n')
    .filter(l => l.includes(': gone]'))
    .map(l => l.replace(/^[*+ ] /, '').split(/\s+/)[0] ?? '')
    .filter(b => b !== '')
  await git($, main, ['worktree', 'prune'])
  const list = await worktrees($, main)
  const localOnly = await localOnlyBranches($, main, new Set(list.flatMap(w => (w.branch === undefined ? [] : [w.branch]))))
  if (gone.length === 0 && localOnly.length === 0) return undefined

  const live = gone.length === 0 ? new Set<string>() : await liveWorktreePaths($)
  // ブランチを消すと git 設定 branch.<名前>.issue も消えるので、畳む前に引いておく。
  const issueByBranch = new Map<string, number>()
  for (const branch of gone) {
    const issue = await issueOf($, main, { branch })
    if (issue !== undefined) issueByBranch.set(branch, issue)
  }
  const report = { removed: [] as string[], dirty: [] as string[], busy: [] as string[], current: [] as string[], unpushed: [] as string[], deleted: [] as string[], skipped: [] as string[], localDeleted: [] as string[], localSkipped: [] as string[], halted: [] as StoppedProcess[] }
  for (const branch of gone) {
    const path = list.find(w => w.branch === branch)?.path
    if (path !== undefined && path === current) {
      report.current.push(path)
      continue
    }
    // どのリモートにも無いコミットが残っているブランチは、畳むと作業が消える。
    const unpushed = (await git($, main, ['rev-list', '--count', `refs/heads/${branch}`, '--not', '--remotes'])).stdout.trim()
    if (unpushed !== '' && unpushed !== '0') {
      report.unpushed.push(path ?? branch)
      continue
    }
    if (path !== undefined) {
      const { removed, stopped } = await removeWorktree($, path, main, live)
      report.halted.push(...stopped)
      if (removed) report.removed.push(path)
      else if (await hasLocalChanges($, path)) {
        report.dirty.push(path)
        continue
      } else if (live.has((await run($, ['pwd', '-P'], { cwd: path })).stdout.trim())) {
        report.busy.push(path)
        continue
      }
    }
    // orca worktree rm はワークツリーと一緒にブランチも消す。
    if (!(await git($, main, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])).ok || (await git($, main, ['branch', '-d', branch])).ok) report.deleted.push(branch)
    else report.skipped.push(branch)
  }
  for (const branch of localOnly) {
    if ((await git($, main, ['branch', '-d', branch])).ok) report.localDeleted.push(branch)
    else report.localSkipped.push(branch)
  }
  const issueBranches = report.deleted.flatMap(b => {
    const issue = issueByBranch.get(b)
    return issue === undefined ? [] : [{ branch: b, issue }]
  })
  const repo = issueBranches.length === 0 ? '' : await repoName($, main)
  const closedIssues: string[] = []
  for (const { branch, issue } of repo === '' ? [] : issueBranches) {
    const note = await closeBranchIssue($, repo, branch, issue)
    if (note !== undefined) closedIssues.push(note)
  }
  const lines = [
    [report.removed, 'リモートで削除済みのブランチの作業ツリーを畳みました'],
    [report.dirty, '未コミットの変更が残っているため畳まなかった作業ツリー'],
    [report.busy, '別の会話が端末を開いているため畳まなかった作業ツリー'],
    [report.current, '作業中のセッションがいるため畳まなかった作業ツリー'],
    [report.unpushed, 'リモートに無いコミットが残っているため畳まなかった作業ツリー・ブランチ'],
    [report.deleted, 'リモートで削除済みのローカルブランチを削除しました'],
    [report.skipped, 'リモートでは削除済みですが git branch -d で削除できなかったブランチ（手動確認してください）'],
    [report.localDeleted, '一度も push されず、リモートに無いコミットも無いローカルブランチを削除しました'],
    [report.localSkipped, '一度も push されていませんが git branch -d で削除できなかったブランチ（手動確認してください）'],
  ] as const
  const text = [...lines.filter(([items]) => items.length > 0).map(([items, label]) => `${label}: ${items.join(' ')}`), ...(report.halted.length === 0 ? [] : [stoppedNote(report.halted)]), ...closedIssues]
  return text.length === 0 ? undefined : text.join('\n')
}

/** ワークツリーに、本体の git 管理外の CLAUDE.local.md と .claude/rules/local-*.md へのシンボリックリンクを張る。知らせる文を返す。 */
export async function linkLocalFiles($: EngineInterface, cwd: string): Promise<string | undefined> {
  const top = await worktreeRoot($, cwd)
  const main = await mainRoot($, cwd)
  if (top === undefined || main === undefined) return undefined
  // git がシンボリックリンクを挟んだ別表記の同じ場所を返すことがあるので、実体で比べる。
  const real = async (p: string) => (await run($, ['pwd', '-P'], { cwd: p })).stdout.trim()
  if ((await real(top)) === (await real(main))) return undefined
  const rules = await $.fs.list(`${main}/.claude/rules`).catch(() => [])
  const targets = [
    ...((await $.fs.exists(`${main}/CLAUDE.local.md`)) ? ['CLAUDE.local.md'] : []),
    ...rules.filter(r => /^local-.*\.md$/.test(r.name) && r.kind === 'file').map(r => `.claude/rules/${r.name}`),
  ]
  const linked: string[] = []
  const notIgnored: string[] = []
  for (const rel of targets) {
    const link = `${top}/${rel}`
    if ((await $.fs.stat(link).catch(() => undefined)) !== undefined || (await run($, ['test', '-L', link])).ok) continue
    // 無視されないリンクが未追跡のまま残ると、gone のブランチのワークツリーを畳めなくなる。
    if (!(await git($, top, ['check-ignore', '-q', rel])).ok) {
      notIgnored.push(rel)
      continue
    }
    await run($, ['mkdir', '-p', link.slice(0, link.lastIndexOf('/'))])
    if ((await run($, ['ln', '-s', `${main}/${rel}`, link])).ok) linked.push(rel)
  }
  const message = [
    linked.length > 0 ? `ワークツリーに本体の ${linked.join(' ')} へのリンクを張りました。` : '',
    notIgnored.length > 0
      ? `${notIgnored.join(' ')} は git に無視されず未追跡として残るため、リンクを張りませんでした。~/.config/git/ignore に **/CLAUDE.local.md と **/.claude/rules/local-*.md を足すと、次の会話から張られます。`
      : '',
  ].join('')
  return message === '' ? undefined : message
}
