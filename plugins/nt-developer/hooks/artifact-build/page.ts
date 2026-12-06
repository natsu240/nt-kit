export type Json = Record<string, unknown>

type Kind = 'string' | 'number' | 'text' | 'boolean' | 'array' | 'object'

/** 型ごとの組み立ての結果。body は `<body>` の中身、css・js は assets のファイル名。 */
export type Rendered = { body: string; css: string[]; js: string[]; extraHead?: string }

export function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function matches(value: unknown, kind: Kind): boolean {
  if (kind === 'array') return Array.isArray(value)
  if (kind === 'object') return isObject(value)
  if (kind === 'text') return typeof value === 'string' || typeof value === 'number'
  return typeof value === kind
}

const KIND_LABELS: Record<Kind, string> = {
  string: '文字列',
  number: '数値',
  text: '文字列か数値',
  boolean: 'true / false',
  array: '配列',
  object: 'オブジェクト',
}

/** obj[key] が kind に合うか確かめ、合わなければ errors に積む。optional なら無いのは許す。 */
export function need(errors: string[], obj: Json, key: string, kind: Kind, path: string, optional = false): boolean {
  const value = obj[key]
  if (value === undefined) {
    if (!optional) errors.push(`${path}.${key}: 必須（${KIND_LABELS[kind]}）`)
    return false
  }
  if (matches(value, kind)) return true
  errors.push(`${path}.${key}: ${KIND_LABELS[kind]}にしろ`)
  return false
}

/** obj[key] が配列なら、オブジェクトの要素ごとに check を当てる。オブジェクトでない要素は errors に積む。 */
export function eachObject(errors: string[], obj: Json, key: string, path: string, check: (item: Json, itemPath: string) => void, optional = false): void {
  if (!need(errors, obj, key, 'array', path, optional)) return
  ;(obj[key] as unknown[]).forEach((item, index) => {
    const itemPath = `${path}.${key}[${index}]`
    if (isObject(item)) check(item, itemPath)
    else errors.push(`${itemPath}: オブジェクトにしろ`)
  })
}

export function oneOf(errors: string[], obj: Json, key: string, values: readonly string[], path: string): void {
  const value = obj[key]
  if (value !== undefined && !values.includes(String(value))) errors.push(`${path}.${key}: ${values.join(' / ')} のどれかにしろ`)
}

export function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] ?? c)
}

/** 文章の中の `コード`・**強調**・[文字](URL) だけを HTML にし、残りはエスケープする。 */
export function inline(value: unknown): string {
  return escapeHtml(value)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2">$1</a>')
}

/** ページ冒頭の共通の項目（title・meta・lead・sources・stats）を確かめる。 */
export function checkHeader(errors: string[], data: Json): void {
  need(errors, data, 'title', 'string', '$')
  need(errors, data, 'meta', 'string', '$', true)
  need(errors, data, 'lead', 'string', '$', true)
  if (need(errors, data, 'sources', 'array', '$', true) && (data.sources as unknown[]).some(s => typeof s !== 'string')) errors.push('$.sources: 文字列の配列にしろ')
  eachObject(
    errors,
    data,
    'stats',
    '$',
    (stat, path) => {
      need(errors, stat, 'value', 'text', path)
      need(errors, stat, 'label', 'string', path)
      need(errors, stat, 'unit', 'string', path, true)
      need(errors, stat, 'hot', 'boolean', path, true)
    },
    true,
  )
  if (Array.isArray(data.stats) && (data.stats.length < 2 || data.stats.length > 4)) errors.push('$.stats: 2〜4件にしろ')
}

export function renderStats(stats: unknown): string {
  if (!Array.isArray(stats) || stats.length === 0) return ''
  const items = (stats as Json[]).map(
    s => `<div class="stat${s.hot === true ? ' hot' : ''}"><div class="n">${escapeHtml(s.value)}${s.unit ? `<small>${escapeHtml(s.unit)}</small>` : ''}</div><div class="l">${inline(s.label)}</div></div>`,
  )
  return `<div class="stats" style="--stat-count: ${stats.length}">${items.join('')}</div>`
}

export function renderHeader(data: Json): string {
  const meta = data.meta ? `<div class="meta">${escapeHtml(data.meta)}</div>` : ''
  const lead = data.lead ? `<p class="lead">${inline(data.lead)}</p>` : ''
  const sources = Array.isArray(data.sources) && data.sources.length > 0 ? `<div class="sources">${['出典', ...(data.sources as string[])].map(s => `<span>${inline(s)}</span>`).join('')}</div>` : ''
  return `<header>${meta}<h1>${escapeHtml(data.title)}</h1>${lead}${sources}</header>`
}

/** 見出しと中身を1つの節にする。fold なら見出しを押すと開く閉じたトグルにする。attrs は `<section>` に付ける属性。 */
export function renderFoldable(attrs: string, head: string, content: string, fold: boolean): string {
  if (fold) return `<section${attrs}><details class="fold"><summary>${head}</summary>${content}</details></section>`
  return `<section${attrs}>${head}${content}</section>`
}

/** 表の見出し行。列幅のドラッグと並べ替えは common.js が付ける。 */
export function renderTableHead(columns: { key: string; label: unknown; width?: unknown }[]): string {
  const cells = columns.map(c => `<th data-key="${escapeHtml(c.key)}"${typeof c.width === 'number' ? ` style="width:${c.width}px"` : ''}>${escapeHtml(c.label)}</th>`)
  return `<thead><tr>${cells.join('')}</tr></thead>`
}

const DATA_SCRIPT = /<script type="application\/json" id="artifact-data"[^>]*>([\s\S]*?)<\/script>/
const VOTES_SCRIPT = /<script type="application\/json" id="artifact-votes"[^>]*>([\s\S]*?)<\/script>/

/** JSON を `<script>` の中に置ける形にする。`</script>` で閉じられないよう `<` を逃がす。 */
export function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c')
}

const FONTS =
  '<link data-page rel="preconnect" href="https://fonts.googleapis.com">\n<link data-page rel="preconnect" href="https://fonts.gstatic.com" crossorigin>\n<link data-page rel="stylesheet" href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@500;600&family=IBM+Plex+Sans+JP:wght@400;500;600;700&display=swap">'

/** 組み立てた部品を1枚の HTML にする。data-page の付いた要素は、ページが自分を保存し直すときの元になる。 */
export function assemble(data: Json, rendered: Rendered, assets: Record<string, string>): string {
  const css = rendered.css.map(name => assets[name] ?? '').join('\n')
  const js = rendered.js.map(name => assets[name] ?? '').join('\n')
  const votes = data.vote === undefined ? '' : `\n<script type="application/json" id="artifact-votes" data-page>${scriptJson(data.votes ?? {})}</script>`
  const { votes: _, ...withoutVotes } = data
  return [
    '<meta charset="utf-8">',
    `<title data-page>${escapeHtml(data.title)}</title>`,
    FONTS,
    `<style data-page>\n${css}\n</style>`,
    rendered.extraHead ?? '',
    `<div class="page" lang="ja" data-page>\n${rendered.body}\n</div>`,
    `<script type="application/json" id="artifact-data" data-page>${scriptJson(withoutVotes)}</script>${votes}`,
    js === '' ? '' : `<script data-page>\n${js}\n</script>`,
  ]
    .filter(part => part !== '')
    .join('\n')
}

/** 組み立てた HTML に埋めた JSON を取り出す。投票の結果があれば votes として戻す。 */
export function extractData(html: string): Json | undefined {
  const data = DATA_SCRIPT.exec(html)?.[1]
  if (data === undefined) return undefined
  const parsed: unknown = JSON.parse(data)
  if (!isObject(parsed)) return undefined
  const votes = VOTES_SCRIPT.exec(html)?.[1]
  return votes === undefined ? parsed : { ...parsed, votes: JSON.parse(votes) as unknown }
}
