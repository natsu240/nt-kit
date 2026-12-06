// Artifact の HTML には claude.ai のプレビュー枠のコードが混ざり、DOM パーサーに通すと枠まで構造として解釈するので、文字列走査で対象の <svg> だけを切り出す。

const RE_STYLE = /<style\b[^>]*>([\s\S]*?)<\/style>/gi
const RE_SCRIPT = /<script\b[^>]*>[\s\S]*?<\/script>/gi
const RE_STYLESHEET_LINK = /<link\b[^>]*\brel\s*=\s*["']stylesheet["'][^>]*>/gi
const RE_HREF_ATTR = /\bhref\s*=\s*["']([^"']+)["']/i
const RE_VIEWBOX_ATTR = /\bviewBox\s*=\s*["']([^"']+)["']/i
const RE_ID_ATTR = /(?<![\w-])id\s*=\s*["']([^"']+)["']/g
const RE_CLASS_ATTR = /\bclass\s*=\s*["']([^"']*)["']/g
const RE_TAG_NAME = /<([A-Za-z][\w:-]*)/g
const RE_ID_REFERENCE = /(?:xlink:)?href\s*=\s*["']#([^"']+)["']|url\(\s*["']?#([^)"']+)["']?\s*\)/g
const RE_HEADING = /<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]>/gi
const RE_FIGCAPTION = /<figcaption\b[^>]*>([\s\S]*?)<\/figcaption>/i
const RE_NAMED_ENTITY = /&([A-Za-z][A-Za-z0-9]*);/g
const RE_BARE_AMPERSAND = /&(?!#\d+;|#x[0-9A-Fa-f]+;|[A-Za-z][A-Za-z0-9]*;)/g

const XML_BUILTIN_ENTITIES = new Set(['amp', 'lt', 'gt', 'quot', 'apos'])
// XML では未定義の HTML の名前付き実体参照のうち、文章に出てくるもの。表に無いものはそのまま残り、XML の検査で落ちる。
const HTML_ENTITIES: Record<string, string> = {
  nbsp: ' ', ensp: ' ', emsp: ' ', thinsp: ' ', copy: '©', reg: '®', trade: '™', mdash: '—', ndash: '–', hellip: '…', middot: '·', bull: '•',
  times: '×', divide: '÷', deg: '°', plusmn: '±', yen: '¥', euro: '€', laquo: '«', raquo: '»', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
  larr: '←', rarr: '→', uarr: '↑', darr: '↓', harr: '↔', check: '✓', le: '≤', ge: '≥', ne: '≠', minus: '−', infin: '∞', sect: '§', para: '¶',
}
const DRAWABLE_TAGS = ['use', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'text', 'image', 'foreignObject']
// 中に規則を抱える at-rule。中身を再帰的に絞り、1件も残らなければ丸ごと落とす。ここに無い at-rule（@font-face 等）はそのまま残す。
const AT_RULES_RECURSE = new Set(['media', 'supports', 'layer', 'container', 'scope'])
// 単独の SVG では root 要素そのものが該当するので、常に「存在する」とみなすセレクタ。
const ALWAYS_PRESENT_SELECTORS = new Set(['*', ':root', 'svg'])
const FIGCAPTION_SEARCH_WINDOW = 3000

export type Figure = { html_index: number; heading: string | null; caption: string | null; index?: number; viewBox?: string; width?: number; height?: number; referenced_ids?: string[]; reason?: string }

/** 入れ子を数えながら tag の開始・終了位置を対で返す。入れ子の内側は結果に含めない。 */
export function findElements(markup: string, tag: string): [number, number][] {
  const open = new RegExp(`<${tag}\\b`, 'gi')
  const close = `</${tag}`.toLowerCase()
  const lowered = markup.toLowerCase()
  const spans: [number, number][] = []
  let position = 0
  for (;;) {
    open.lastIndex = position
    const opening = open.exec(markup)
    if (opening === null) return spans
    let cursor = opening.index
    let depth = 0
    for (;;) {
      open.lastIndex = cursor
      const nextOpen = open.exec(markup)
      const nextClose = lowered.indexOf(close, cursor)
      if (nextOpen !== null && (nextClose === -1 || nextOpen.index < nextClose)) {
        depth++
        cursor = nextOpen.index + nextOpen[0].length
        continue
      }
      if (nextClose === -1) return spans
      depth--
      cursor = markup.indexOf('>', nextClose)
      if (cursor === -1) return spans
      cursor++
      if (depth === 0) {
        spans.push([opening.index, cursor])
        break
      }
    }
    position = cursor
  }
}

/** id を持つ要素を、タグ名を問わず1件切り出す（symbol・marker・clipPath 等）。 */
function findElementById(markup: string, id: string): string | undefined {
  for (const m of markup.matchAll(RE_ID_ATTR)) {
    if (m[1] !== id) continue
    const tagStart = markup.lastIndexOf('<', m.index)
    if (tagStart === -1) continue
    const tag = /^<([A-Za-z][\w:-]*)/.exec(markup.slice(tagStart))?.[1]
    if (tag === undefined) continue
    const tagEnd = markup.indexOf('>', m.index + m[0].length)
    if (tagEnd === -1) continue
    if (markup[tagEnd - 1] === '/') return markup.slice(tagStart, tagEnd + 1)
    const first = findElements(markup.slice(tagStart), tag)[0]
    if (first !== undefined && first[0] === 0) return markup.slice(tagStart, tagStart + first[1])
  }
  return undefined
}

function unescapeHtml(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(RE_NAMED_ENTITY, (whole, name: string) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[name] ?? HTML_ENTITIES[name] ?? whole)
}

const stripTags = (markup: string) => unescapeHtml(markup.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim())
const openingTagOf = (markup: string) => markup.slice(0, markup.indexOf('>') + 1)
const bodyOf = (markup: string) => markup.slice(markup.indexOf('>') + 1, markup.lastIndexOf('<'))

function parseViewBox(markup: string): number[] | undefined {
  const m = RE_VIEWBOX_ATTR.exec(openingTagOf(markup))
  if (m === null) return undefined
  const numbers = (m[1] ?? '').trim().split(/[\s,]+/).map(Number)
  return numbers.length === 4 && numbers.every(n => !Number.isNaN(n)) ? numbers : undefined
}

/** 描画要素が symbol・defs の外に無い svg（アイコンのスプライト置き場）か。 */
function definitionsOnly(markup: string): boolean {
  if (!markup.toLowerCase().includes('<symbol')) return false
  let stripped = markup
  for (const tag of ['symbol', 'defs']) {
    for (const [start, end] of findElements(stripped, tag).reverse()) stripped = stripped.slice(0, start) + stripped.slice(end)
  }
  return !DRAWABLE_TAGS.some(tag => new RegExp(`<${tag}\\b`, 'i').test(stripped))
}

function nearestHeading(html: string, position: number): string | null {
  const last = [...html.slice(0, position).matchAll(RE_HEADING)].at(-1)
  return last === undefined ? null : stripTags(last[1] ?? '')
}

function nearestCaption(html: string, position: number): string | null {
  const m = RE_FIGCAPTION.exec(html.slice(position, position + FIGCAPTION_SEARCH_WINDOW))
  return m === null ? null : stripTags(m[1] ?? '')
}

const referencedIds = (markup: string) => new Set([...markup.matchAll(RE_ID_REFERENCE)].map(m => m[1] ?? m[2] ?? ''))
const definedIds = (markup: string) => new Set([...markup.matchAll(RE_ID_ATTR)].map(m => m[1] ?? ''))
const fmt = (n: number) => String(Number(n.toPrecision(6)))

/** 書き出せる図と、飛ばした svg（理由つき）。 */
export function collectSvgCandidates(html: string): { figures: Figure[]; skipped: Figure[] } {
  const figures: Figure[] = []
  const skipped: Figure[] = []
  findElements(html, 'svg').forEach(([start, end], htmlIndex) => {
    const markup = html.slice(start, end)
    const entry: Figure = { html_index: htmlIndex, heading: nearestHeading(html, start), caption: nearestCaption(html, end) }
    const viewBox = parseViewBox(markup)
    if (viewBox === undefined) return skipped.push({ ...entry, reason: 'viewBox が無い' })
    if (definitionsOnly(markup)) return skipped.push({ ...entry, reason: '定義置き場（描画要素が <symbol> の外に無い）' })
    figures.push({ ...entry, index: figures.length, viewBox: viewBox.map(fmt).join(' '), width: viewBox[2], height: viewBox[3], referenced_ids: [...referencedIds(markup)].sort() })
  })
  return { figures, skipped }
}

function skipCssString(css: string, start: number): number {
  const quote = css[start]
  let cursor = start + 1
  while (cursor < css.length) {
    if (css[cursor] === '\\') cursor += 2
    else if (css[cursor] === quote) return cursor + 1
    else cursor++
  }
  return cursor
}

/** トップレベルの規則を [prelude, body] に切る。body が undefined なら本文の無い宣言（@import 等）。 */
function splitCssBlocks(css: string): [string, string | undefined][] {
  const blocks: [string, string | undefined][] = []
  let preludeStart = 0
  let fragments: string[] = []
  let depth = 0
  let bodyStart = 0
  let cursor = 0
  while (cursor < css.length) {
    if (css.startsWith('/*', cursor)) {
      const end = css.indexOf('*/', cursor + 2)
      const commentEnd = end === -1 ? css.length : end + 2
      if (depth === 0) {
        fragments.push(css.slice(preludeStart, cursor))
        preludeStart = commentEnd
      }
      cursor = commentEnd
      continue
    }
    const c = css[cursor]
    if (c === '"' || c === "'") {
      cursor = skipCssString(css, cursor)
      continue
    }
    if (c === '{') {
      depth++
      if (depth === 1) bodyStart = cursor + 1
    } else if (c === '}') {
      depth--
      if (depth === 0) {
        fragments.push(css.slice(preludeStart, bodyStart - 1))
        blocks.push([fragments.join(''), css.slice(bodyStart, cursor)])
        fragments = []
        preludeStart = cursor + 1
      }
    } else if (c === ';' && depth === 0) {
      fragments.push(css.slice(preludeStart, cursor))
      const statement = fragments.join('').trim()
      if (statement !== '') blocks.push([statement, undefined])
      fragments = []
      preludeStart = cursor + 1
    }
    cursor++
  }
  return blocks
}

function selectorTokens(selector: string): Set<string> {
  const cleaned = selector.replace(/\[[^\]]*\]/g, '').replace(/:(?!root\b):?[A-Za-z-]+(?:\([^)]*\))?/g, '')
  const tokens = new Set<string>()
  for (const raw of cleaned.split(/[\s>+~]+/)) {
    const part = raw.trim()
    if (part === '') continue
    if (part.startsWith(':root')) {
      tokens.add(':root')
      continue
    }
    const element = /^[A-Za-z*][\w-]*/.exec(part)
    if (element !== null) tokens.add(element[0].toLowerCase())
    for (const m of part.matchAll(/[.#][\w-]+/g)) tokens.add(m[0])
  }
  return tokens
}

type Usage = { classes: Set<string>; ids: Set<string>; elements: Set<string> }

function tokenPresent(token: string, usage: Usage): boolean {
  if (ALWAYS_PRESENT_SELECTORS.has(token)) return true
  if (token.startsWith('.')) return usage.classes.has(token.slice(1))
  if (token.startsWith('#')) return usage.ids.has(token.slice(1))
  return usage.elements.has(token)
}

/** セレクタに出てくる要素名・クラス・id が、取り出した SVG の中で実際に使われているか。 */
function selectorApplies(selector: string, usage: Usage): boolean {
  return selector.split(',').some(alternative => {
    const tokens = selectorTokens(alternative)
    return tokens.size > 0 && [...tokens].every(t => tokenPresent(t, usage))
  })
}

function collectUsage(markup: string): Usage {
  return {
    classes: new Set([...markup.matchAll(RE_CLASS_ATTR)].flatMap(m => (m[1] ?? '').split(/\s+/).filter(Boolean))),
    ids: definedIds(markup),
    elements: new Set([...markup.matchAll(RE_TAG_NAME)].map(m => (m[1] ?? '').toLowerCase())),
  }
}

function filterCss(css: string, usage: Usage): string {
  const kept: string[] = []
  for (const [prelude, body] of splitCssBlocks(css)) {
    const selector = prelude.trim()
    if (selector === '') continue
    if (selector.startsWith('@')) {
      kept.push(...filterAtRule(selector, body, usage))
      continue
    }
    if (body !== undefined && selectorApplies(selector, usage)) kept.push(`${selector} {${body}}`)
  }
  return kept.join('\n')
}

function filterAtRule(selector: string, body: string | undefined, usage: Usage): string[] {
  if (body === undefined) return [`${selector};`]
  const atRule = (/^@([\w-]+)/.exec(selector)?.[1] ?? '').toLowerCase()
  if (!AT_RULES_RECURSE.has(atRule)) return [`${selector} {${body}}`]
  const inner = filterCss(body, usage)
  return inner === '' ? [] : [`${selector} {\n${inner}\n}`]
}

/** 外部スタイルシートの link は @import に変えて持ち込む（単独の SVG には link が付いてこない）。 */
function collectCss(html: string, usage: Usage): string {
  const imports = [...html.matchAll(RE_STYLESHEET_LINK)].flatMap(m => {
    const href = RE_HREF_ATTR.exec(m[0])?.[1]
    return href === undefined ? [] : [`@import url("${href}");`]
  })
  const rules = [...html.replace(RE_SCRIPT, '').matchAll(RE_STYLE)].map(m => filterCss(m[1] ?? '', usage)).filter(Boolean)
  return [...imports, ...rules].join('\n')
}

/** 描画本体から参照の連鎖を辿り、使われている id の定義だけを集める。svg 自身の defs も絞り込む。 */
function collectDefinitions(html: string, svg: string): { drawing: string; definitions: string[]; missing: string[] } {
  let drawing = svg
  const pools: string[] = []
  for (const [start, end] of findElements(svg, 'defs').reverse()) {
    pools.push(svg.slice(start, end))
    drawing = drawing.slice(0, start) + drawing.slice(end)
  }
  const body = bodyOf(drawing)
  const pool = pools.reverse().join('\n') + html.replace(svg, '')
  const seen = new Set<string>()
  const pending = referencedIds(body)
  const definitions: string[] = []
  const missing: string[] = []
  while (pending.size > 0) {
    const id = pending.values().next().value as string
    pending.delete(id)
    if (seen.has(id)) continue
    seen.add(id)
    const definition = findElementById(pool, id)
    if (definition === undefined) {
      missing.push(id)
      continue
    }
    definitions.push(definition)
    for (const ref of referencedIds(definition)) if (!seen.has(ref)) pending.add(ref)
  }
  return { drawing: body, definitions, missing: missing.sort() }
}

/** HTML の名前付き実体参照を数値文字参照へ、裸の & を &amp; へ置き換える。 */
export function toXmlEntities(markup: string): string {
  return markup.replace(RE_BARE_AMPERSAND, '&amp;').replace(RE_NAMED_ENTITY, (whole, name: string) => {
    if (XML_BUILTIN_ENTITIES.has(name)) return whole
    const character = HTML_ENTITIES[name]
    return character === undefined ? whole : [...character].map(c => `&#${c.codePointAt(0)};`).join('')
  })
}

function buildOpeningTag(svg: string, viewBox: number[]): string {
  let opening = openingTagOf(svg)
  if (!opening.includes('xmlns=')) opening = `${opening.slice(0, -1)} xmlns="http://www.w3.org/2000/svg">`
  if (svg.includes('xlink:') && !opening.includes('xmlns:xlink=')) opening = `${opening.slice(0, -1)} xmlns:xlink="http://www.w3.org/1999/xlink">`
  opening = opening.replace(/\s+(width|height)\s*=\s*["'][^"']*["']/g, '')
  return `${opening.slice(0, -1)} width="${fmt(viewBox[2] ?? 0)}" height="${fmt(viewBox[3] ?? 0)}">`
}

/** 図を1枚、CSS と参照先の定義を埋め込んだ単独の SVG にする。 */
export function buildStandaloneSvg(html: string, svg: string, background: string): { svg: string; report: Record<string, unknown> } {
  const viewBox = parseViewBox(svg) ?? [0, 0, 0, 0]
  const { drawing, definitions, missing } = collectDefinitions(html, svg)
  const css = collectCss(html, collectUsage(drawing + definitions.join('')))
  const injected: string[] = []
  if (css !== '' || definitions.length > 0) {
    injected.push('<defs>')
    if (css !== '') injected.push(`<style type="text/css"><![CDATA[\n${css}\n]]></style>`)
    injected.push(...definitions, '</defs>')
  }
  if (background !== '') injected.push(`<rect x="${fmt(viewBox[0] ?? 0)}" y="${fmt(viewBox[1] ?? 0)}" width="${fmt(viewBox[2] ?? 0)}" height="${fmt(viewBox[3] ?? 0)}" fill="${background}"/>`)
  const result = `${buildOpeningTag(svg, viewBox)}\n${injected.join('\n')}${drawing}</svg>`
  return { svg: toXmlEntities(result), report: { width: viewBox[2], height: viewBox[3], embedded_definitions: definitions.length, unresolved_ids: missing } }
}
