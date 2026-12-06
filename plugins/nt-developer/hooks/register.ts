import type { EngineInterface, Register, TurnStepResult } from 'claude-code'
import { register as afterMerge, startWorktreeFold } from './after-merge/register'
import { linkLocalFiles } from './after-merge/cleanup'
import { foldAfterTurn, foldAtNoticeTurn } from './after-merge/judge'
import { register as agentScripts } from './agent-scripts/register'
import { register as awsLogin } from './aws-login/register'
import { register as artifactExport, startArtifactExport } from './artifact-export/register'
import { register as artifactPreview, startArtifactPreview, stopPreview } from './artifact-preview/register'
import { closeLeftovers, register as browser, startBrowserTools } from './browser/register'
import { register as computer, startComputerTools } from './computer/register'
import { cancelledStep, isCancelledCall } from './deep-review/agents'
import { register as deepReview, rememberAnswer, startDeepReview } from './deep-review/register'
import { register as dockerCleanup } from './docker-cleanup/register'
import { register as engine } from './engine'
import { register as deployWatch, startDeployWatch } from './deploy-watch/register'
import { register as gripe, startGripe } from './gripe/register'
import { register as handoff, setPendingGoal, startHandoffTools } from './handoff/register'
import { register as guardAgent, remindPhantomAgentCall } from './guard-agent/register'
import { register as guardArtifact } from './guard-artifact/register'
import { register as guardBash } from './guard-bash/register'
import { register as guardScheduleWakeup } from './guard-schedule-wakeup/register'
import { register as guardSkill } from './guard-skill/register'
import { register as guardWeb } from './guard-web/register'
import { register as guardWrite } from './guard-write/register'
import { register as explorer, startExplorerTools } from './explorer/register'
import { register as docSearch, startInternalSearch } from './doc-search/register'
import { register as jstTime } from './jst-time/register'
import { register as orcaChatHint } from './orca-chat-hint/register'
import { register as judgmentGate } from './judgment-gate/register'
import { cleanUp } from './housekeeping/register'
import { installPanel } from './orca-panel/install'
import { register as otelQuery, startOtelQuery } from './otel/register'
import { register as permission } from './permission/register'
import { register as planTools, startPlanTools } from './plan-tools/register'
import { register as prTools, startPrTools } from './pr-tools/register'
import { recordModelSwitch } from './record/model-switch'
import { register as record } from './record/register'
import { register as redactSecrets } from './redact-secrets/register'
import { register as rulesCheck } from './rules-check/register'
import { checkSkillListing } from './skill-listing/register'
import { register as toolDescribe } from './tool-describe/register'
import { countUsage, markTurnEnd, measureLimits, register as statusline, resetOnEnd, startStatusline } from './statusline/register'
import { rememberAttended } from './shell/attended'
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
    if (isCancelledCall(e)) return denied($, e, 'deep-review', 'deep-review が中止された。作業をやめて終われ')
    if (!isModTool(e.tool)) return next(e)
    const started = await nowOrUndefined($)
    const result = await next(e)
    const ended = await nowOrUndefined($)
    if (started !== undefined && ended !== undefined) await logModTool($, e.tool, result, ended - started).catch(() => undefined)

    return result
  })

  engine(on, options)
  statusline(on, options)
  deepReview(on, options)
  record(on, options)
  redactSecrets(on, options)
  explorer(on, options)
  guardBash(on, options)
  rulesCheck(on, options)
  guardWrite(on, options)
  guardSkill(on, options)
  judgmentGate(on, options)
  docSearch(on, options)
  guardAgent(on, options)
  guardWeb(on, options)
  guardArtifact(on, options)
  guardScheduleWakeup(on, options)
  browser(on, options)
  computer(on, options)
  agentScripts(on, options)
  gripe(on, options)
  otelQuery(on, options)
  artifactPreview(on, options)
  afterMerge(on, options)
  planTools(on, options)
  handoff(on, options)
  prTools(on, options)
  deployWatch(on, options)
  artifactExport(on, options)
  awsLogin(on, options)
  dockerCleanup(on, options)
  orcaChatHint(on, options)
  jstTime(on, options)
  permission(on, options)
  toolDescribe(on, options)

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await startDeepReview($)
    await startBrowserTools($)
    await startComputerTools($)
    await startGripe($)
    await startOtelQuery($)
    await startArtifactPreview($)
    await startPlanTools($)
    await startHandoffTools($)
    await startPrTools($)
    await startDeployWatch($)
    await startWorktreeFold($)
    await startArtifactExport($)
    await startExplorerTools($)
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
    }

    return started
  })

  on('turn.step', async function* ($, e, next) {
    const cancelled = cancelledStep(e)
    if (cancelled) return cancelled
    const stream = next(e)
    for await (const chunk of stream) yield chunk

    const result: TurnStepResult = await stream.result
    countUsage(e, result)

    return result
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      await recordModelSwitch($).catch(() => undefined)
      await foldAtNoticeTurn($, e.text).catch(() => undefined)
    }

    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    rememberAnswer(e)
    const done = await next(e)
    await remindPhantomAgentCall($, e).catch(() => undefined)
    if (e.agentId !== undefined) await closeLeftovers($, e.agentId).catch(() => undefined)
    else {
      await $.clock.now().then(markTurnEnd).catch(() => undefined)
      await foldAfterTurn($).catch(() => undefined)
      if (!e.isAborted) await setPendingGoal($).catch(() => undefined)
    }

    return done
  })

  on('session.measure', async ($, e, next) => {
    await measureLimits($, e).catch(() => undefined)
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    await resetOnEnd($, e).catch(() => undefined)
    stopPreview()
    await closeLeftovers($, undefined).catch(() => undefined)
    return next(e)
  })
}
