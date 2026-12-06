import type { EngineInterface, Register, ToolCallResult } from 'claude-code'
import { issueToGripe } from '../gripe/register'
import { backupCommandDenial, projectsCommandDenial } from '../guard-write/rules'
import { failedGuard } from '../shell/guard'
import { hasRead } from '../shell/records'
import { skillGateDenial } from '../shell/skill-gate'
import { stripQuoted } from '../shell/strip'
import { awsProfileDenial } from './aws'
import { desktopDenial, trimComputerResult } from './desktop'
import { orcaBrowserDenial, recordOrcaResult } from './browser-rules'
import { blockedPattern, hardDenial, partialReadDenial } from './risky'
import { backgroundPollingDenial, cdDenial, inlineShellDeleteDenial, variableDeletePathDenial } from './simple'
import { planBashDenial } from '../plan-gate/rules'
import { pendingDenial } from '../rules-check/run'
import { type Fix, reportFixes } from '../shell/fixes'
import { ghBodyFilePaths, isGhBodyPostCommand } from '../shell/patterns'
import { addPeriods } from '../shell/period'
import { appendToDescription, isIssueCloseWithComment, isUnreadableIssueComment, mentionsSomeone, parseIssueComment, parseIssueView } from '../shell/issue-comment'
import { myLogin } from '../shell/pr-author'
import { run } from '../shell/process'
import { resolvePath } from '../shell/repo'
import {
  branchCreateInMainDenial,
  branchOpDenial,
  dbRecreateDenial,
  freshBaseDenial,
  gitAddBeforeCommitDenial,
  gitSkillDenial,
  gitWorktreeAddDenial,
  mergeAuthorDenial,
  orcaAgentDenial,
  orcaCreateDenial,
  prStateBeforePushDenial,
  rebaseDropDenial,
  secretStagingDenial,
  switchInMainDenial,
  type BashCall as RuleCall,
} from './git-rules'
import { attachPathDenial, coauthorDenial, crossRepoMentionDenial, mergePromiseDenial, privateLinkDenial, prBodyRuleDenial, reviewerDraftDenial, reviewPreconditionDenial } from './pr-rules'
import { GIT_MV_FORCE_FIX, rewriteBashCommand } from './rewrite'
import { agentBrowserDenial, browserCommand, isOtelElasticsearchRequest } from './skill-commands'
import { denied } from '../otel/denials'

export type BashCall = { command: string; run_in_background?: boolean; agentId?: string; skillApplied?: boolean }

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
    backupCommandDenial(stripped) ??
    dbRecreateDenial(command, stripped) ??
    gitWorktreeAddDenial(stripped) ??
    orcaCreateDenial(stripped) ??
    desktopDenial(command)
  if (sync !== undefined) return sync
  const blocked = blockedPattern(command, stripped)
  if (blocked !== undefined) return blocked
  const cwd = await $.session.cwd()
  const homeDir = await home($)
  const projects = projectsCommandDenial(stripQuoted(command, true).replace(/["']/g, ''), homeDir)
  if (projects !== undefined) return projects
  const partial = await partialReadDenial(stripped, {
    home: homeDir,
    sizeOf: async path => {
      const stat = await $.fs.stat(path.startsWith('/') ? path : `${cwd}/${path}`).catch(() => undefined)
      return stat?.kind === 'file' ? stat.size : undefined
    },
    wasRead: path => hasRead($, e.agentId, path.startsWith('/') ? path : `${cwd}/${path}`),
  })
  if (partial !== undefined) return partial
  if (isOtelElasticsearchRequest(command)) {
    const otel = await skillGateDenial($, e.agentId, 'otelAnalysis', 'Elasticsearch への集計コマンド')
    if (otel !== undefined) return otel
  }
  const shape = backgroundPollingDenial(command, e.run_in_background) ?? cdDenial(command)
  if (shape !== undefined) return shape
  const browser = await browserDenial($, e)
  if (browser !== undefined) return browser
  return ruleDenial($, { command, stripped, cwd, ...(e.agentId === undefined ? {} : { agentId: e.agentId }), ...(e.skillApplied === true ? { skillApplied: true } : {}) })
}

/** git・gh・PR の本文の拒否を順に当てる。 */
async function ruleDenial($: EngineInterface, call: RuleCall): Promise<string | undefined> {
  return (
    (await secretStagingDenial($, call)) ??
    (await orcaAgentDenial($, call)) ??
    (await branchOpDenial($, call)) ??
    (await mergeAuthorDenial($, call)) ??
    (await freshBaseDenial($, call)) ??
    (await branchCreateInMainDenial($, call)) ??
    (await switchInMainDenial($, call)) ??
    (await gitSkillDenial($, call)) ??
    (await gitAddBeforeCommitDenial($, call)) ??
    (await prStateBeforePushDenial($, call)) ??
    (await rebaseDropDenial($, call)) ??
    (await reviewerDraftDenial($, call)) ??
    (await reviewPreconditionDenial($, call)) ??
    (await mergePromiseDenial($, call)) ??
    (await crossRepoMentionDenial($, call)) ??
    (await privateLinkDenial($, call)) ??
    (await prBodyRuleDenial($, call)) ??
    (await attachPathDenial($, call)) ??
    (await coauthorDenial($, call)) ??
    (await planBashDenial($, call)) ??
    (await pendingDenial($, call))
  )
}

/** agent-browser は常に、orca のブラウザ操作は browser-operation か artifact が未起動か、タブ・待ち方・繰り返しの規則に反すれば止める（無人実行の定期ジョブは対話前提の手順に従えないので通す）。 */
async function browserDenial($: EngineInterface, e: BashCall): Promise<string | undefined> {
  const browser = browserCommand(e.command)
  if (browser === undefined) return undefined
  if (browser.kind === 'always') return agentBrowserDenial(browser.target)
  if (await $.env.get('NT_UNATTENDED')) return undefined
  return (await skillGateDenial($, e.agentId, 'browserOperation', browser.target, ['artifact'])) ?? orcaBrowserDenial($, e.agentId, e.command)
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
  // -R を付けると plan-gate が計画の書き込みと見なさないので、リポジトリは GH_REPO で渡す。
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

/** git mv の -f を外して失敗したら、外したことと次にやることを Claude に知らせる（成功時は reportFixes が知らせる）。 */
function withGitMvForceNote(fixes: readonly Fix[], result: ToolCallResult): ToolCallResult {
  if (result.isError !== true || !fixes.some(f => f.what === GIT_MV_FORCE_FIX)) return result
  const note = '上書きで未追跡のファイルが消えないよう、git mv の -f を外して実行した。移動先が既にあって失敗したなら、移動先を消すか別の名前にするかをユーザーに確かめろ。-f を付け直すな。'
  return { ...result, context: [...(result.context ?? []), note] }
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
    const rewritten = rewriteBashCommand(e.command)
    const { command } = rewritten
    const call = { ...e, command }
    const gripe = await issueToGripe($, command)
    if (gripe !== undefined) return gripe
    const reason = await bashDenial($, call)
    if (reason !== undefined) return denied($, e, 'guard-bash', reason)
    const moved = await commentToDescription($, call)
    if (moved !== undefined) return moved
    const fixes = [...rewritten.fixes, ...(await bodyFilePeriods($, command))]
    const result = await next(call)
    await recordOrcaResult($, e.agentId, command, result).catch(() => undefined)
    return withGitMvForceNote(fixes, await reportFixes($, 'Bash', fixes, await trimComputerResult($, command, result)))
  }).catch(($, e, next) => (next.called ? next(e) : { deny: failedGuard('Bash', next.error) }))

  // Co-Authored-By を、コミットと PR に書かせる文から外す。
  on('attribution.text', { kind: 'commit' }, () => ({ text: '' }))
  on('attribution.text', { kind: 'pr' }, () => ({ text: '' }))
}
