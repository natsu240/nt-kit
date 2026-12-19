import type { EngineInterface, Register, TurnStepResult } from 'claude-code'
import { register as afterMerge, startWorktreeFold } from './after-merge/register'
import { linkLocalFiles } from './after-merge/cleanup'
import { foldAfterTurn, foldAtNoticeTurn } from './after-merge/judge'
import { noticeTurnEnded, noticeTurnStarted, WAITING_REASON, waitingForNotice } from './after-merge/notice'
import { register as awsLogin } from './aws-login/register'
import { register as artifactExport, startArtifactExport } from './artifact-export/register'
import { register as artifactPreview, startArtifactPreview, stopPreview } from './artifact-preview/register'
import { closeLeftovers, register as browser, startBrowserTools } from './browser/register'
import { register as dockerCleanup } from './docker-cleanup/register'
import { downOnEnd, upOnStart } from './docker-cleanup/session'
import { register as engine } from './engine'
import { register as deployWatch, startDeployWatch } from './deploy-watch/register'
import { register as guardAgent } from './guard-agent/register'
import { register as guardArtifact } from './guard-artifact/register'
import { register as guardBash } from './guard-bash/register'
import { register as guardGoogle } from './guard-google/register'
import { register as guardWrite } from './guard-write/register'
import { register as docSearch, startInternalSearch } from './doc-search/register'
import { register as jstTime } from './jst-time/register'
import { register as orcaChatHint } from './orca-chat-hint/register'
import { cleanUp } from './housekeeping/register'
import { installPanel } from './orca-panel/install'
import { register as otelQuery, startOtelQuery } from './otel/register'
import { register as permission } from './permission/register'
import { register as prTools, startPrTools } from './pr-tools/register'
import { register as record } from './record/register'
import { register as redactSecrets } from './redact-secrets/register'
import { checkSkillListing } from './skill-listing/register'
import { register as toolDescribe } from './tool-describe/register'
import { register as worktree, startWorktreeStart } from './worktree-args/register'
import { countUsage, markTurnEnd, measureLimits, register as statusline, resetOnEnd, startStatusline } from './statusline/register'
import { rememberAttended } from './shell/attended'
import { takeHeld } from './shell/deliver'
import { startTurn } from './shell/turn'
import { foldCheckWorktrees } from './shell/check-worktree'
import { isAttended, toast } from './shell/chat-ui'
import { denied } from './otel/denials'
import { isModTool, logModTool, nowOrUndefined } from './otel/mod-tools'

/** ワークツリーに本体の個人用のファイルへのリンクを張り、張ったことを画面に出す。 */
async function showLinked($: EngineInterface, cwd: string): Promise<void> {
  const linked = await linkLocalFiles($, cwd).catch(() => undefined)
  if (linked !== undefined) void toast($, linked)
}

// hooks.json の modules は1つしか読まれず、同じ出来事を絞り込み無しで2回登録すると読み込めないので、ここでまとめる。
export const register: Register = (on, options) => {
  on('tool.call', async ($, e, next) => {
    if (e.agentId === undefined && waitingForNotice()) return denied($, e, 'after-merge', WAITING_REASON)
    if (!isModTool(e.tool)) return next(e)
    const started = await nowOrUndefined($)
    const result = await next(e)
    const ended = await nowOrUndefined($)
    if (started !== undefined && ended !== undefined) await logModTool($, e.tool, result, ended - started).catch(() => undefined)

    return result
  })

  on('prompt.submit', async ($, e, next) => {
    // スラッシュコマンドの起動は人の発言として数えない
    if (e.command === undefined && e.isMeta !== true) await startTurn($, e.text, e.origin)
    const held = takeHeld(e.origin)

    return next(held.length === 0 ? e : { ...e, context: [...(e.context ?? []), ...held] })
  }).catch(($, e, next) => next(e))

  engine(on, options)
  statusline(on, options)
  record(on, options)
  redactSecrets(on, options)
  guardBash(on, options)
  guardWrite(on, options)
  docSearch(on, options)
  guardAgent(on, options)
  guardArtifact(on, options)
  guardGoogle(on, options)
  browser(on, options)
  otelQuery(on, options)
  artifactPreview(on, options)
  afterMerge(on, options)
  prTools(on, options)
  deployWatch(on, options)
  artifactExport(on, options)
  awsLogin(on, options)
  dockerCleanup(on, options)
  orcaChatHint(on, options)
  jstTime(on, options)
  permission(on, options)
  toolDescribe(on, options)
  worktree(on, options)

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await startBrowserTools($)
    await startOtelQuery($)
    await startArtifactPreview($)
    await startPrTools($)
    await startDeployWatch($)
    await startWorktreeFold($)
    await startArtifactExport($)
    await startWorktreeStart($)
    const attended = await isAttended($, e.isInteractive)
    await startInternalSearch($, attended)
    await rememberAttended($, attended).catch(() => undefined)
    // 最初の session.start は最初の入力より前に待たれるので、裏で走らせる。
    if (attended) {
      startStatusline($)
      $.clock.after(0, () => void cleanUp($))
      $.clock.after(0, () => void showLinked($, e.cwd))
      $.clock.after(0, () => void checkSkillListing($).catch(() => undefined))
      $.clock.after(0, () => void installPanel($).catch(() => undefined))
      $.clock.after(0, () => void upOnStart($, e.cwd).catch(() => undefined))
    }

    return started
  })

  on('turn.step', async function* ($, e, next) {
    const stream = next(e)
    for await (const chunk of stream) yield chunk

    const result: TurnStepResult = await stream.result
    countUsage(e, result)

    return result
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      noticeTurnStarted(e.text)
      await foldAtNoticeTurn($, e.text).catch(() => undefined)
    }

    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    if (e.agentId !== undefined) await closeLeftovers($, e.agentId).catch(() => undefined)
    else {
      await $.clock.now().then(markTurnEnd).catch(() => undefined)
      noticeTurnEnded($)
      await foldCheckWorktrees($).catch(() => undefined)
      await foldAfterTurn($).catch(() => undefined)
    }

    return done
  })

  on('session.measure', async ($, e, next) => {
    await measureLimits($, e).catch(() => undefined)
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    // Orca が会話を閉じるとプロセスはすぐ終わるので、down は他の片付けを待たずに先に走らせる。
    const down = e.reason === 'clear' ? undefined : downOnEnd($).catch(() => undefined)
    await resetOnEnd($, e).catch(() => undefined)
    stopPreview()
    await closeLeftovers($, undefined).catch(() => undefined)
    await down
    return next(e)
  })
}
