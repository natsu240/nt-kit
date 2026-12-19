import type { EngineInterface, Register, ToolCallResult } from 'claude-code'
import { projectsCommandDenial } from '../guard-write/rules'
import { effectiveCwd } from '../shell/effective-cwd'
import { failedGuard } from '../shell/guard'
import { stripQuoted } from '../shell/strip'
import { awsProfileDenial } from './aws'
import { desktopDenial, trimComputerResult } from './desktop'
import { orcaBrowserDenial, recordOrcaResult } from './browser-rules'
import { blockedPattern, hardDenial } from './risky'
import { inlineShellDeleteDenial, variableDeletePathDenial } from './simple'
import { placeBashDenial } from './place'
import { orcaGmailDraftDenial } from './gmail'
import { pgrepWaitDenial } from './pgrep'
import { type Fix, reportFixes } from '../shell/fixes'
import { ghBodyFilePaths, isGhBodyPostCommand } from '../shell/patterns'
import { addPeriods } from '../shell/period'
import { appendToDescription, isIssueCloseWithComment, isUnreadableIssueComment, mentionsSomeone, parseIssueComment, parseIssueView } from '../shell/issue-comment'
import { myLogin } from '../shell/pr-author'
import { ownerRepoOf, parsePrCreate, type PrCreateCommand } from '../shell/pr-create-command'
import { gh, run } from '../shell/process'
import { originOwnerRepo, resolvePath, worktreeRoot } from '../shell/repo'
import { checkWorktreeName, persistentLaunchDenial, rememberCheckWorktrees } from '../shell/check-worktree'
import type { CreateInput } from '../pr-tools/create'
import {
  branchCreateInMainDenial,
  branchOpDenial,
  dbRecreateDenial,
  gitWorktreeAddDenial,
  mergeAuthorDenial,
  secretStagingDenial,
  switchInMainDenial,
  type BashCall as RuleCall,
} from './git-rules'
import { attachPathDenial, coauthorDenial, crossRepoMentionDenial, mergePromiseDenial, privateLinkDenial, prBodyRuleDenial, prSectionsDenial, reviewPreconditionDenial, unrequestedReviewerDenial } from './pr-rules'
import { CHECK_WORKTREE_FIX, type CheckLaunch, GIT_MV_FORCE_FIX, rewriteBashCommand } from './rewrite'
import { agentBrowserDenial, browserCommand } from './skill-commands'
import { denied } from '../otel/denials'

export type BashCall = { command: string; run_in_background?: boolean; agentId?: string; skillApplied?: boolean; rerequest?: true }

async function home($: EngineInterface): Promise<string> {
  return (await $.env.get('HOME')) ?? ''
}

/** 実行前に止める理由を1つ返す。複数当たるときは先に調べたものを返す。mod のツールが gh 等を実行する前にも、同じ意味のコマンド文字列で呼ぶ。 */
export async function bashDenial($: EngineInterface, e: BashCall): Promise<string | undefined> {
  const { command } = e
  const stripped = stripQuoted(command)
  const sync =
    awsProfileDenial(command) ??
    variableDeletePathDenial(command) ??
    inlineShellDeleteDenial(command, stripped) ??
    hardDenial(stripped) ??
    dbRecreateDenial(command, stripped) ??
    gitWorktreeAddDenial(stripped) ??
    pgrepWaitDenial(command) ??
    orcaGmailDraftDenial(stripped) ??
    desktopDenial(command)
  if (sync !== undefined) return sync
  const blocked = blockedPattern(stripped)
  if (blocked !== undefined) return blocked
  // `cd X && gh pr merge N` のように、検査はコマンドの中の cd 先で行う。
  const cwd = await effectiveCwd($, command, await $.session.cwd())
  const homeDir = await home($)
  const projects = projectsCommandDenial(stripQuoted(command, true).replace(/["']/g, ''), homeDir)
  if (projects !== undefined) return projects
  const browser = await browserDenial($, e)
  if (browser !== undefined) return browser
  const launch = await persistentLaunchDenial($, command, cwd)
  if (launch !== undefined) return launch
  return ruleDenial($, { command, stripped, cwd, ...(e.agentId === undefined ? {} : { agentId: e.agentId }), ...(e.skillApplied === true ? { skillApplied: true } : {}), ...(e.rerequest === true ? { rerequest: true as const } : {}) })
}

/** git・gh・PR の本文の拒否を順に当てる。 */
async function ruleDenial($: EngineInterface, call: RuleCall): Promise<string | undefined> {
  return (
    (await secretStagingDenial($, call)) ??
    (await branchOpDenial($, call)) ??
    (await mergeAuthorDenial($, call)) ??
    (await branchCreateInMainDenial($, call)) ??
    (await switchInMainDenial($, call)) ??
    (await unrequestedReviewerDenial($, call)) ??
    (await reviewPreconditionDenial($, call)) ??
    (await mergePromiseDenial($, call)) ??
    (await prSectionsDenial($, call)) ??
    (await crossRepoMentionDenial($, call)) ??
    (await privateLinkDenial($, call)) ??
    (await prBodyRuleDenial($, call)) ??
    (await attachPathDenial($, call)) ??
    (await coauthorDenial($, call)) ??
    (await placeBashDenial($, call.command))
  )
}

/** agent-browser は常に、orca のブラウザ操作は自分のタブの外を触るなら止める。 */
async function browserDenial($: EngineInterface, e: BashCall): Promise<string | undefined> {
  const browser = browserCommand(e.command)
  if (browser === undefined) return undefined
  if (browser.kind === 'always') return agentBrowserDenial(browser.target)
  if (await $.env.get('NT_UNATTENDED')) return undefined
  return orcaBrowserDenial($, e.agentId, e.command)
}

const UNREADABLE_COMMENT = `🚫 Issue へのコメントは Slack 等へ通知が流れるので、自分の Issue へのメンションの無いコメントは mod が description への追記に差し替える。この形では本文を読めない。本文をファイルに書き、ほかのコマンドとつながず \`gh issue comment <番号> --body-file <パス>\` で打ち直せ。相手に知らせて返事が要るなら、本文で @ メンションしろ。`

const CLOSE_COMMENT = `🚫 Issue を閉じるときに頼まれていないコメントを付けるな。--comment / -c を外して打ち直せ。ユーザーがコメントも頼んだなら、本文をファイルに書いて \`gh issue comment <番号> --body-file <パス>\` を単独で打ってから閉じろ。`

/** 自分が書いた Issue へのメンションの無いコメントは投稿せず、description の末尾に足す。Issue のコメントはリポジトリの通知を購読している Slack 等へ流れる。PR・他人の Issue・読めない Issue は undefined を返して元のコマンドに任せる。`gh issue close` に付けたコメントは Issue の作者を問わず止める。 */
async function commentToDescription($: EngineInterface, e: BashCall & { tool: string }):Promise<ToolCallResult | undefined> {
  if (isIssueCloseWithComment(stripQuoted(e.command))) return denied($, e, 'guard-bash', CLOSE_COMMENT)
  if (isUnreadableIssueComment(e.command)) return denied($, e, 'guard-bash', UNREADABLE_COMMENT)
  const comment = parseIssueComment(e.command)
  if (comment === undefined) return undefined
  const cwd = await $.session.cwd()
  const file = comment.bodyFile === undefined ? undefined : await $.fs.read(resolvePath(comment.bodyFile, cwd)).catch(() => undefined)
  const body = comment.body ?? (typeof file === 'string' && comment.bodyFile !== undefined ? addPeriods(comment.bodyFile, file).text : undefined)
  if (body === undefined || body.trim() === '' || mentionsSomeone(body)) return undefined
  const init = { cwd, ...(comment.repo === undefined ? {} : { env: { GH_REPO: comment.repo } }) }
  const view = await run($, ['gh', 'issue', 'view', comment.target, '--json', 'body,url,author'], init)
  const issue = view.ok ? parseIssueView(view.stdout) : undefined
  if (issue === undefined || issue.url.includes('/pull/') || issue.author !== (await myLogin($, cwd))) return undefined
  const edit = ['gh', 'issue', 'edit', comment.target, '--body-file', '-', ...comment.attach.flatMap(a => ['--attach', a])]
  const reason = await bashDenial($, { ...e, command: edit.join(' ') })
  if (reason !== undefined) return denied($, e, 'guard-bash', reason)
  const written = await run($, edit, { ...init, stdin: appendToDescription(issue.body, body, new Date()) })
  const note = written.ok
    ? `Issue のコメントは Slack 等へ通知が流れるので、投稿せず description の末尾に「## 追記」として足した: ${issue.url}\n人に知らせて返事が要るなら、相手を @ でメンションした本文でコメントし直せ。`
    : `description への追記に失敗した（コメントも投稿していない）: ${written.stderr.trim()}`
  const result = { stdout: note, stderr: '', interrupted: false }
  return written.ok ? { result } : { result, isError: true }
}

const PR_CREATE_TOOL = 'mcp__nt-developer__pr_create'

const unsupportedPrCreate = (why: string) => `🚫 PR の作成は ${PR_CREATE_TOOL} に一本化していて、Bash の gh pr create は mod が ${PR_CREATE_TOOL} に置き換えて実行する。この形は置き換えられない（${why}）。${PR_CREATE_TOOL} を直接呼べ。`

/** gh pr create の本文。--body-file のファイルが読めなければ undefined。 */
async function prCreateBody($: EngineInterface, parsed: PrCreateCommand, cwd: string): Promise<string | undefined> {
  if (parsed.bodyFile === undefined) return parsed.body
  const text = await $.fs.read(resolvePath(parsed.bodyFile, cwd)).catch(() => undefined)

  return typeof text === 'string' ? text : undefined
}

/** gh pr create の引数を pr_create の入力にする。写せなければ理由を返す。 */
async function prCreateInput($: EngineInterface, parsed: PrCreateCommand, cwd: string): Promise<CreateInput | { unsupported: string }> {
  if (parsed.repo !== undefined && ownerRepoOf(parsed.repo).toLowerCase() !== (await originOwnerRepo($, cwd))?.toLowerCase()) return { unsupported: `-R ${parsed.repo} が今のリポジトリと違う` }
  const me = await myLogin($, cwd)
  const others = parsed.assignees.filter(a => a !== '@me' && a.toLowerCase() !== me.toLowerCase())
  if (others.length > 0) return { unsupported: `担当者は自分だけにする。${others.join(', ')} は作った後に gh pr edit --add-assignee で足せ` }
  if (parsed.title === undefined) return { unsupported: '--title が無い' }
  const body = await prCreateBody($, parsed, cwd)
  if (body === undefined) return { unsupported: parsed.bodyFile === undefined ? '--body も --body-file も無い' : `${parsed.bodyFile} を読めない` }
  const base = parsed.base ?? (await gh($, cwd, ['repo', 'view', '--json', 'defaultBranchRef', '-q', '.defaultBranchRef.name'], 30_000)).stdout.trim()
  if (base === '') return { unsupported: '--base が無く、既定のブランチも引けない' }

  return {
    title: parsed.title,
    body,
    base,
    ...(parsed.head === undefined ? {} : { head: parsed.head }),
    ...(parsed.draft ? { draft: true } : {}),
    ...(parsed.reviewers.length === 0 ? {} : { reviewers: parsed.reviewers }),
    ...(parsed.labels.length === 0 ? {} : { labels: parsed.labels }),
    ...(parsed.attach.length === 0 ? {} : { attach: parsed.attach }),
  }
}

/** pr_create の結果の文。 */
function toolText(result: ToolCallResult): string {
  const value = result.result as unknown
  if (typeof value === 'string') return value
  const text = (result as { text?: unknown }).text

  return typeof text === 'string' ? text : JSON.stringify(value)
}

/**
 * Bash の gh pr create を実行せず、pr_create を呼んでその結果を Bash の結果として返す。PR の作成経路を pr_create に一本化し、Issue の紐付け・CI 待ちを通すため。
 *
 * `$.tool.call` で呼ぶので、ほかのプラグイン・リポジトリの mod が pr_create に掛けた hook も通る。結果の gitOperation.pr は、Bash の結果から作った PR を読む mod のために付ける。
 */
async function prCreateToTool($: EngineInterface, e: BashCall & { tool: string }): Promise<ToolCallResult | undefined> {
  const parsed = parsePrCreate(e.command)
  if (parsed === undefined) return undefined
  if ('unsupported' in parsed) return denied($, e, 'guard-bash', unsupportedPrCreate(parsed.unsupported))
  const input = await prCreateInput($, parsed, await $.session.cwd())
  if ('unsupported' in input) return denied($, e, 'guard-bash', unsupportedPrCreate(input.unsupported))

  const called = await $.tool.call({ tool: PR_CREATE_TOOL, ...input, ...(e.agentId === undefined ? {} : { agentId: e.agentId }) })
  if (called.deny !== undefined) return denied($, e, 'guard-bash', called.deny)
  const text = toolText(called)
  const url = /https?:\/\/\S+\/pull\/([0-9]+)/.exec(text)
  const stdout = `gh pr create は実行せず、${PR_CREATE_TOOL} に置き換えて実行した。次からは ${PR_CREATE_TOOL} を直接呼べ。\n${text}`
  if (url === null) return { result: { stdout, stderr: '', interrupted: false }, isError: true }

  return { result: { stdout, stderr: '', interrupted: false, gitOperation: { pr: { number: Number(url[1]), url: url[0], action: 'created' } } } }
}

/** git mv の -f を外して失敗したら、外したことと次にやることを Claude に知らせる（成功時は reportFixes が知らせる）。 */
function withGitMvForceNote(fixes: readonly Fix[], result: ToolCallResult): ToolCallResult {
  if (result.isError !== true || !fixes.some(f => f.what === GIT_MV_FORCE_FIX)) return result
  const note = '上書きで未追跡のファイルが消えないよう、git mv の -f を外して実行した。移動先が既にあって失敗したなら、移動先を消すか別の名前にするかをユーザーに確かめろ。-f を付け直すな。'
  return { ...result, context: [...(result.context ?? []), note] }
}

/** claude -p を使い捨てのワークツリーのチャットでの起動に変えて実行したら、結果の読み方と消えることを Claude に知らせる。 */
function withCheckWorktreeNote(fixes: readonly Fix[], result: ToolCallResult): ToolCallResult {
  if (result.deny !== undefined || result.isError === true || !fixes.some(f => f.what === CHECK_WORKTREE_FIX)) return result
  const note =
    'claude -p は、使い捨てのワークツリーを作ってそこの Orca のチャットで起動した。結果は出力の result.launch.outcome.handle を `orca agent read <handle>` に渡して、同じターンのうちに読め（state が working ならまだ返事の途中）。ターンが終われば、このワークツリーはチャットごと消える。'

  return { ...result, context: [...(result.context ?? []), note] }
}

/** claude -p の書き換えに使う、名前を控えながら出す使い捨てのワークツリーの名前と、親にする今のワークツリー。claude の無いコマンドでは git を呼ばない。 */
async function checkLaunch($: EngineInterface, command: string, names: string[]): Promise<CheckLaunch> {
  const name = () => {
    const n = checkWorktreeName()
    names.push(n)

    return n
  }
  if (!/(^|[^A-Za-z0-9_-])claude[ \t]/.test(command)) return { name }

  return { name, parent: await worktreeRoot($, await $.session.cwd()) }
}

/** PR・Issue の本文かコメントを書く gh の --body-file のファイルの箇条書きに句点を足して書き戻す。 */
async function bodyFilePeriods($: EngineInterface, command: string): Promise<Fix[]> {
  if (!isGhBodyPostCommand(stripQuoted(command))) return []
  const cwd = await $.session.cwd()
  const fixes: Fix[] = []
  for (const path of ghBodyFilePaths(command)) {
    const file = resolvePath(path, cwd)
    const text = await $.fs.read(file).catch(() => undefined)
    if (typeof text !== 'string') continue
    const fixed = addPeriods(path, text)
    if (fixed.fixes.length === 0) continue
    await $.fs.write(file, fixed.text)
    fixes.push(...fixed.fixes)
  }
  return fixes
}

export const register: Register = on => {
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const checks: string[] = []
    const rewritten = rewriteBashCommand(e.command, await checkLaunch($, e.command, checks))
    const { command } = rewritten
    const call = { ...e, command }
    const created = await prCreateToTool($, call)
    if (created !== undefined) return created
    const reason = await bashDenial($, call)
    if (reason !== undefined) return denied($, e, 'guard-bash', reason)
    const moved = await commentToDescription($, call)
    if (moved !== undefined) return moved
    const fixes = [...rewritten.fixes, ...(await bodyFilePeriods($, command))]
    const result = await next(call)
    await recordOrcaResult($, e.agentId, command, result).catch(() => undefined)
    if (checks.length > 0) await rememberCheckWorktrees($, checks).catch(() => undefined)
    return withCheckWorktreeNote(fixes, withGitMvForceNote(fixes, await reportFixes($, 'Bash', fixes, await trimComputerResult($, command, result))))
  }).catch(($, e, next) => (next.called ? next(e) : { deny: failedGuard('Bash', next.error) }))

  // Co-Authored-By を、コミットと PR に書かせる文から外す。
  on('attribution.text', { kind: 'commit' }, () => ({ text: '' }))
  on('attribution.text', { kind: 'pr' }, () => ({ text: '' }))
}
