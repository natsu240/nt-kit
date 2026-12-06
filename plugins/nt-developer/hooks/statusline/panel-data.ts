import type { BandInput, Links, Projected } from './band'

/** パネルのボタンの種類。行き先は URL。 */
export type PanelLinkKind = 'app' | 'issue' | 'pr'

export type PanelLink = { kind: PanelLinkKind; target?: string; label?: string; title?: string }

/** 利用枠1つぶん。時刻は epoch ミリ秒。 */
export type PanelLimit = { percent: number; projected?: number; resetsAt?: number }

/** Orca のパネルが描く、セッション1つぶんの中身。 */
export type PanelData = {
  version?: string
  latestVersion?: string
  context: { percent: number; tokens: number; window: number }
  cache?: { hitRatio: number; misses: number }
  fiveHour?: PanelLimit
  sevenDay?: PanelLimit
  links: PanelLink[]
}

/** 帯と同じ入力から、パネル向けの数値・時刻・リンクを組み立てる。 */
export function buildPanelData(input: BandInput): PanelData {
  return {
    ...(input.version ? { version: input.version } : {}),
    ...(input.latestVersion ? { latestVersion: input.latestVersion } : {}),
    context: input.context,
    ...(input.cache ? { cache: input.cache } : {}),
    ...(input.fiveHour ? { fiveHour: panelLimit(input.fiveHour) } : {}),
    ...(input.sevenDay ? { sevenDay: panelLimit(input.sevenDay) } : {}),
    links: panelLinks(input.links),
  }
}

function panelLimit(limit: Projected): PanelLimit {
  return {
    percent: limit.percent,
    ...(limit.projected === undefined ? {} : { projected: limit.projected }),
    ...(limit.resetsAt === undefined ? {} : { resetsAt: limit.resetsAt * 1000 }),
  }
}

/** 出すリンクを決めて並べる。ターミナルの帯もこの結果から作る。 */
export function panelLinks(links: Links): PanelLink[] {
  const result: PanelLink[] = []
  if (links.appUrl && /^https?:\/\//.test(links.appUrl)) result.push({ kind: 'app', target: links.appUrl })
  if (links.issue?.title) result.push({ kind: 'issue', label: `#${links.issue.number}`, title: links.issue.title, ...(links.issue.url ? { target: links.issue.url } : {}) })
  if (links.pr?.title) result.push({ kind: 'pr', label: `#${links.pr.number}`, title: links.pr.title, ...(links.pr.url ? { target: links.pr.url } : {}) })

  return result
}
