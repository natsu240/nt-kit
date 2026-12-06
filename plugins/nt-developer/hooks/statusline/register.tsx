import type { EngineInterface, ModelUsage, Register, SessionEndInput, SessionMeasureInput, TurnStepInput, TurnStepResult } from 'claude-code'
import { type BandInput, buildBand } from './band'
import { CACHE_TTL_MS, markSessionEnded, removeSessionFile, type SessionFile, writeSessionFile } from './export'
import { displayModel, type Item } from './format'
import { orcaChat } from './orca-chat'
import { buildPanelData } from './panel-data'
import { ensureIndexTemplate, RATE_LIMIT_INDEX } from '../otel/es'
import { issueOf } from '../shell/repo'
import { limitsOf, projectFiveHour, projectSevenDay, RATE_LIMIT_TEMPLATE, recordRateLimits } from './rate-limits'
import { basename, latestVersion, openIssue, openPr, repoInfo } from './repo'

type CacheTotals = { read: number; all: number; responses: number; misses: number }
type RecordMeta = { project: string; sessionId: string; model: string; version: string }

/** 応答1回ぶんのトークン内訳をセッションの合計に足す。2回目以降でキャッシュから1トークンも読めなかった応答をミスと数える。 */
export function addUsage(totals: CacheTotals, usage: ModelUsage): CacheTotals {
  const all = usage.input_tokens + usage.cache_creation_input_tokens + usage.cache_read_input_tokens
  return {
    read: totals.read + usage.cache_read_input_tokens,
    all: totals.all + all,
    responses: totals.responses + 1,
    misses: totals.misses + (totals.responses > 0 && usage.cache_read_input_tokens === 0 ? 1 : 0),
  }
}

let totals: CacheTotals = { read: 0, all: 0, responses: 0, misses: 0 }
let effort: string | undefined
let isDrawing = false
let drawn = ''
let band: Item[][] = []
let cacheExpiresAt: number | undefined
let startedAt: number | undefined
let limitsMeasuredAt: number | undefined
let recordMeta: RecordMeta | undefined

/** 帯に描く項目と、Orca のパネルへ書き出す中身を集める。 */
async function collect($: EngineInterface): Promise<{ home: string; items: Item[][]; file: SessionFile }> {
  const [model, cwd, version, sessionId, usage, nowMs, home, orcaWorkspaceId, terminalId, orcaSessionId] = await Promise.all([
    $.session.model(),
    $.session.cwd(),
    $.session.version(),
    $.session.id(),
    $.session.usage(),
    $.clock.now(),
    $.env.get('HOME'),
    $.env.get('ORCA_WORKSPACE_ID'),
    $.env.get('ORCA_TERMINAL_HANDLE'),
    $.env.get('ORCA_AGENT_SESSION_ID'),
  ])
  startedAt ??= nowMs
  const chat = !orcaWorkspaceId && orcaSessionId ? orcaChat($, orcaSessionId, cwd, nowMs) : undefined
  const workspaceId = orcaWorkspaceId ?? chat?.workspaceId
  const title = chat?.title
  const now = Math.floor(nowMs / 1000)
  const versionText = version.base ?? version.version
  const repo = await repoInfo($, cwd, nowMs)
  const branch = repo?.branch
  const issueNumber = repo?.root && branch ? (await issueOf($, repo.root, { branch }))?.toString() : undefined
  const issue = repo?.root && issueNumber ? openIssue($, repo.root, issueNumber, nowMs) : undefined
  const pr = repo?.root ? openPr($, repo.root, branch ?? 'none', undefined, nowMs) : undefined

  const { fiveHour, sevenDay } = limitsOf(usage.rateLimits)
  recordMeta = { project: basename(repo?.root ?? cwd), sessionId, model: displayModel(model), version: versionText }

  const input: BandInput = {
    now,
    model: displayModel(model),
    version: versionText,
    latestVersion: await latestVersion($, cwd, nowMs),
    effort,
    dir: basename(cwd),
    branch,
    context: { percent: usage.context.percent ?? 0, tokens: usage.context.tokens ?? 0, window: usage.context.window },
    ...(totals.all > 0 ? { cache: { hitRatio: totals.read / totals.all, misses: totals.misses } } : {}),
    ...(fiveHour ? { fiveHour: { ...fiveHour, projected: projectFiveHour(fiveHour, now) } } : {}),
    ...(sevenDay ? { sevenDay: { ...sevenDay, projected: await projectSevenDay($, sevenDay, now) } } : {}),
    links: {
      appUrl: repo?.appUrl,
      ...(issue && issueNumber ? { issue: { number: issueNumber, url: issue.url, title: issue.title } } : {}),
      ...(pr?.number ? { pr: { number: String(pr.number), url: pr.url, title: pr.title } } : {}),
    },
  }

  return {
    home: home ?? '',
    items: buildBand(input),
    file: {
      sessionId,
      cwd,
      ...(branch ? { branch } : {}),
      ...(workspaceId ? { workspaceId } : {}),
      ...(terminalId ? { terminalId } : {}),
      ...(orcaSessionId ? { orcaSessionId } : {}),
      ...(title ? { title } : {}),
      startedAt,
      updatedAt: nowMs,
      ...(cacheExpiresAt === undefined ? {} : { cacheExpiresAt }),
      ...(limitsMeasuredAt === undefined ? {} : { limitsMeasuredAt }),
      panel: buildPanelData(input),
    },
  }
}

/** 帯の項目を集め直し、変わったときだけ描き直させる。前の集め直しが終わっていなければ飛ばす。 */
async function refresh($: EngineInterface): Promise<void> {
  if (isDrawing) return
  isDrawing = true
  try {
    const { home, items, file } = await collect($)
    const text = JSON.stringify(items)
    if (text !== drawn) {
      drawn = text
      band = items
      $.ui.invalidate('ui.render')
    }

    if (home) await writeSessionFile($, home, file).catch(() => undefined)
  } finally {
    isDrawing = false
  }
}

/** 対話のセッションの開始時に、毎秒の更新と、利用枠の記録先が用意できるまでの毎分の確認を始める。 */
export function startStatusline($: EngineInterface): void {
  $.clock.after(0, () => void ensureIndexTemplate($, RATE_LIMIT_INDEX, RATE_LIMIT_TEMPLATE))
  $.clock.every(60_000, () => void ensureIndexTemplate($, RATE_LIMIT_INDEX, RATE_LIMIT_TEMPLATE))
  $.clock.every(1000, () => void refresh($))
}

/** メインのターンの1歩ごとに、キャッシュの読み込み量と effort を積む。 */
export function countUsage(e: TurnStepInput, result: TurnStepResult): void {
  if (e.agentId !== undefined || !result.usage) return
  totals = addUsage(totals, result.usage)
  if (typeof e.effort === 'string') effort = e.effort
}

/** メインのターンが終わった時刻から、プロンプトキャッシュが切れる時刻を決める。 */
export function markTurnEnd(nowMs: number): void {
  cacheExpiresAt = nowMs + CACHE_TTL_MS
}

/** Claude Code が利用枠を受け取った時刻を覚え、利用枠が動いたときだけ Elasticsearch に残す。帯を描いていないセッションは残さない。 */
export async function measureLimits($: EngineInterface, e: SessionMeasureInput): Promise<void> {
  const nowMs = await $.clock.now()
  limitsMeasuredAt = nowMs
  if (!recordMeta || !e.changed.includes('rateLimits')) return

  await recordRateLimits($, { now: Math.floor(nowMs / 1000), ...recordMeta, ...limitsOf(e.rateLimits) })
}

/** セッションを閉じたら、Orca のパネルへ書き出した中身に終わった時刻を付ける。/clear なら中身を消し、キャッシュの読み込み量も数え直す。 */
export async function resetOnEnd($: EngineInterface, e: SessionEndInput): Promise<void> {
  const [home, sessionId, nowMs] = await Promise.all([$.env.get('HOME'), $.session.id(), $.clock.now()])
  if (e.reason !== 'clear') {
    if (home) await markSessionEnded($, home, sessionId, nowMs)
    return
  }

  if (home) await removeSessionFile($, home, sessionId)
  totals = { read: 0, all: 0, responses: 0, misses: 0 }
  cacheExpiresAt = undefined
  startedAt = undefined
}

export const register: Register = on => {
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (band.length === 0 || e.props.hasSurvey) return next(e)
    const { Box, Text, Link } = $.ui.resolve(e)
    return (
      <Box flexDirection="column">
        <Text> </Text>
        <Text dimColor>{'─'.repeat(e.props.bodyColumns)}</Text>
        {band.map((items, i) => (
          <Box key={`group-${i}`} flexDirection="row" flexWrap="wrap" columnGap={3} paddingLeft={2}>
            {items.map((segments, j) => (
              <Box key={`item-${i}-${j}`}>
                {segments.map(s => (s.href ? <Link href={s.href} label={s.text} /> : <Text color={s.color}>{s.text}</Text>))}
              </Box>
            ))}
          </Box>
        ))}
      </Box>
    )
  })
}
