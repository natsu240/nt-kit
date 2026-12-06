import {
  clockTime,
  contextBar,
  dateTime,
  groupDigits,
  hitColor,
  type Item,
  jpDuration,
  roundTo,
  usageColor,
  windowLabel,
} from './format'
import { type PanelLink, type PanelLinkKind, panelLinks } from './panel-data'
import type { RateLimit } from './rate-limits'

export type Projected = RateLimit & { projected?: number }

export type Links = {
  appUrl?: string
  issue?: { number: string; url?: string; title?: string }
  pr?: { number: string; url?: string; title?: string }
}

export type BandInput = {
  now: number
  model: string
  version?: string
  latestVersion?: string
  effort?: string
  dir: string
  branch?: string
  context: { percent: number; tokens: number; window: number }
  cache?: { hitRatio: number; misses: number }
  fiveHour?: Projected
  sevenDay?: Projected
  links: Links
}

/** 帯に描く項目を、行のまとまりごとに組み立てる。空のまとまりは落とす。 */
export function buildBand(input: BandInput): Item[][] {
  return [
    [sessionItem(input), ...linkItems(input.links)],
    [contextItem(input), ...(input.cache ? [cacheItem(input.cache)] : [])],
    [input.fiveHour && fiveHourItem(input.fiveHour, input.now), input.sevenDay && sevenDayItem(input.sevenDay, input.now)].filter(
      (item): item is Item => item !== undefined,
    ),
  ].filter(items => items.length > 0)
}

function versionText(version?: string, latest?: string): string {
  if (!version) return ''
  if (!latest) return `  v${version}`
  return version === latest ? `  v${version} (latest)` : `  v${version} → ${latest}`
}

function sessionItem(input: BandInput): Item {
  const effort = input.effort ? `  ⚡${input.effort}` : ''
  const branch = input.branch ? `  🌿 ${input.branch}` : ''
  return [
    { text: `🤖 ${input.model}`, color: 'cyan' },
    { text: `${versionText(input.version, input.latestVersion)}${effort}  📁 ${input.dir}${branch}` },
  ]
}

const LINK_TEXT: Record<PanelLinkKind, (link: PanelLink) => string> = {
  app: () => '🌐 ローカル',
  issue: link => `📌 Issue ${link.label ?? ''}`,
  pr: link => `🔀 PR ${link.label ?? ''}`,
}

/** リンクは種類と番号だけを出し、クリックで開かせる。出す条件と順はパネルと同じ `panelLinks` に従う。 */
export function linkItems(links: Links): Item[] {
  return panelLinks(links).map(link => [{ text: LINK_TEXT[link.kind](link), ...(link.target ? { href: link.target } : {}) }])
}

function contextItem(input: BandInput): Item {
  const { percent, tokens, window } = input.context
  return [
    { text: contextBar(percent), color: usageColor(percent) },
    { text: `  ${roundTo(percent, 1).padStart(4)}% (${groupDigits(tokens)} / ${windowLabel(window)})` },
  ]
}

function cacheItem(cache: { hitRatio: number; misses: number }): Item {
  const percent = roundTo(cache.hitRatio * 100, 2)
  const item: Item = [{ text: `🗄️ セッション: ${percent.padStart(5)}%ヒット`, color: hitColor(Number(percent)) }]
  if (cache.misses > 0) item.push({ text: ` (ミス${cache.misses}回)` })
  return item
}

function limitText(label: string, limit: Projected): string {
  const projected = limit.projected === undefined ? '' : ` → ${String(limit.projected).padStart(2)}%`
  return `📊 ${label}: ${limit.percent.toFixed(0).padStart(2)}%${projected}`
}

function fiveHourItem(limit: Projected, now: number): Item {
  const reset = limit.resetsAt === undefined ? '' : `  ⏳ ${jpDuration(limit.resetsAt - now)} (${clockTime(limit.resetsAt)})`
  return [{ text: limitText('5h', limit) + reset }]
}

function sevenDayItem(limit: Projected, now: number): Item {
  const reset = limit.resetsAt === undefined ? '' : `  ⏳ ${jpDuration(limit.resetsAt - now)} (${dateTime(limit.resetsAt)})`
  return [{ text: limitText('7d', limit) + reset }]
}
