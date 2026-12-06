import { checkHeader, eachObject, escapeHtml, inline, isObject, type Json, need, oneOf, type Rendered, renderFoldable, renderHeader, renderStats, renderTableHead } from './page'

export const SECTION_KINDS = ['text', 'issues', 'bars', 'routes', 'proposals', 'compare', 'open'] as const
export type SectionKind = (typeof SECTION_KINDS)[number]

function strings(errors: string[], obj: Json, key: string, path: string, optional = false): void {
  if (need(errors, obj, key, 'array', path, optional) && (obj[key] as unknown[]).some(s => typeof s !== 'string')) errors.push(`${path}.${key}: 文字列の配列にしろ`)
}

/** 節の種類ごとに、items の要素が持つべきキー。 */
const ITEM_KEYS: Record<Exclude<SectionKind, 'text' | 'open'>, { required: string[]; optional: string[] }> = {
  issues: { required: ['title', 'body'], optional: [] },
  bars: { required: ['label'], optional: [] },
  routes: { required: ['from', 'to'], optional: ['fromNote', 'toNote'] },
  proposals: { required: ['title'], optional: [] },
  compare: { required: ['topic', 'a', 'b'], optional: [] },
}

/** text の段落は文字列か { title, body }。 */
function checkParagraphs(errors: string[], section: Json, path: string): void {
  if (!need(errors, section, 'items', 'array', path)) return
  for (const [i, item] of (section.items as unknown[]).entries()) {
    if (typeof item === 'string') continue
    const itemPath = `${path}.items[${i}]`
    if (!isObject(item)) {
      errors.push(`${itemPath}: 文字列か { title, body } にしろ`)
      continue
    }
    need(errors, item, 'title', 'string', itemPath)
    need(errors, item, 'body', 'string', itemPath)
  }
}

/** 節を確かめる。kinds は受け付ける kind の一覧。 */
export function checkSection(errors: string[], section: Json, path: string, kinds: readonly SectionKind[] = SECTION_KINDS): void {
  need(errors, section, 'title', 'string', path)
  need(errors, section, 'intro', 'string', path, true)
  need(errors, section, 'kicker', 'string', path, true)
  if (!need(errors, section, 'kind', 'string', path)) return
  oneOf(errors, section, 'kind', kinds, path)
  if (!kinds.includes(section.kind as SectionKind)) return
  const kind = section.kind as SectionKind
  if (kind === 'open') return strings(errors, section, 'items', path)
  if (kind === 'text') return checkParagraphs(errors, section, path)
  if (!(kind in ITEM_KEYS)) return
  const keys = ITEM_KEYS[kind]
  eachObject(errors, section, 'items', path, (item, itemPath) => {
    keys.required.forEach(key => need(errors, item, key, 'string', itemPath))
    keys.optional.forEach(key => need(errors, item, key, 'string', itemPath, true))
    if (kind === 'bars') {
      need(errors, item, 'value', 'number', itemPath)
      need(errors, item, 'hot', 'boolean', itemPath, true)
    }
    if (kind === 'proposals') strings(errors, item, 'points', itemPath)
    if (kind === 'compare') need(errors, item, 'same', 'boolean', itemPath)
  })
  if (kind === 'bars') {
    need(errors, section, 'unit', 'string', path)
    need(errors, section, 'chartTitle', 'string', path, true)
    need(errors, section, 'foot', 'string', path, true)
    strings(errors, section, 'findings', path, true)
  }
  if (kind === 'compare') strings(errors, section, 'columns', path)
  if (kind === 'compare' && Array.isArray(section.columns) && section.columns.length !== 2) errors.push(`${path}.columns: 比べる2つの名前を書け`)
}

export function checkArticle(data: Json): string[] {
  const errors: string[] = []
  checkHeader(errors, data)
  eachObject(
    errors,
    data,
    'conclusions',
    '$',
    (c, path) => {
      need(errors, c, 'title', 'string', path)
      need(errors, c, 'body', 'string', path, true)
    },
    true,
  )
  if (Array.isArray(data.conclusions) && data.conclusions.length > 3) errors.push('$.conclusions: 3件までにしろ')
  need(errors, data, 'note', 'string', '$', true)
  eachObject(errors, data, 'sections', '$', (section, path) => checkSection(errors, section, path))
  return errors
}

function renderItems(section: Json): string {
  const items = (section.items ?? []) as Json[]
  switch (section.kind as SectionKind) {
    case 'text':
      return (section.items as (string | Json)[]).map(renderParagraph).join('')
    case 'issues':
      return `<dl class="issues">${items.map(i => `<div class="issue"><dt>${inline(i.title)}</dt><dd>${inline(i.body)}</dd></div>`).join('')}</dl>`
    case 'bars':
      return renderBars(section, items)
    case 'routes':
      return `<div class="routes">${items
        .map(
          i =>
            `<div class="route"><div class="from"><div class="what">${inline(i.from)}</div>${i.fromNote ? `<div class="eg">${inline(i.fromNote)}</div>` : ''}</div><div class="arrow"><span>→</span></div><div class="to"><div class="where">${inline(i.to)}</div>${i.toNote ? `<div class="eg">${inline(i.toNote)}</div>` : ''}</div></div>`,
        )
        .join('')}</div>`
    case 'proposals':
      return `<div class="proposals">${items.map(i => `<div class="proposal"><h3>${inline(i.title)}</h3><ul>${(i.points as string[]).map(p => `<li>${inline(p)}</li>`).join('')}</ul></div>`).join('')}</div>`
    case 'compare':
      return renderCompare(section, items)
    case 'open':
      return `<ul class="open">${(section.items as string[]).map(t => `<li>${inline(t)}</li>`).join('')}</ul>`
  }
}

function renderParagraph(p: string | Json): string {
  if (typeof p === 'string') return `<p class="para">${inline(p)}</p>`
  return `<h3 class="para-title">${inline(p.title)}</h3><p class="para">${inline(p.body)}</p>`
}

function renderBars(section: Json, items: Json[]): string {
  const max = Math.max(1, ...items.map(i => Number(i.value)))
  const total = items.reduce((sum, i) => sum + Number(i.value), 0)
  const label = items.map(i => `${String(i.label)} ${String(i.value)}${String(section.unit)}`).join('、')
  const rows = items
    .map(
      i =>
        `<div class="bar-row${i.hot === true ? ' hot' : ''}" data-tip="${escapeHtml(`${String(i.label)}: ${String(i.value)} ${String(section.unit)}（${total === 0 ? 0 : ((Number(i.value) / total) * 100).toFixed(1)}%）`)}"><span class="bar-label">${inline(i.label)}</span><div class="bar-track"><div class="bar-fill" style="width:${(Number(i.value) / max) * 100}%"></div></div><span class="bar-value">${escapeHtml(i.value)}</span></div>`,
    )
    .join('')
  const findings = Array.isArray(section.findings) ? `<ul class="findings">${(section.findings as string[]).map(f => `<li>${inline(f)}</li>`).join('')}</ul>` : ''
  return `<div class="chart">${section.chartTitle ? `<div class="chart-title">${inline(section.chartTitle)}</div>` : ''}<div role="img" aria-label="${escapeHtml(label)}">${rows}</div>${section.foot ? `<div class="chart-foot">${inline(section.foot)}</div>` : ''}</div>${findings}`
}

function renderCompare(section: Json, items: Json[]): string {
  const [a, b] = section.columns as string[]
  const head = renderTableHead([
    { key: 'topic', label: '論点', width: 180 },
    { key: 'a', label: a },
    { key: 'b', label: b },
    { key: 'match', label: '比べると', width: 100 },
  ])
  const rows = items
    .map(i => `<tr><td class="topic">${inline(i.topic)}</td><td>${inline(i.a)}</td><td>${inline(i.b)}</td><td><span class="badge ${i.same === true ? 'same' : 'diff'}">${i.same === true ? '同じ' : '違う'}</span></td></tr>`)
    .join('')
  return `<div class="table-wrap"><table class="enhance" id="${escapeHtml(section.id)}-table">${head}<tbody>${rows}</tbody></table></div><p class="table-hint">見出しをクリックすると並べ替え、見出しの右端をドラッグすると列幅を変えられます。</p>`
}

/** 見出し・要約と中身を持つ1つの節。section.id は節と比較表の id に使う。 */
export function renderSection(section: Json, fold = false): string {
  const head = `${section.kicker ? `<span class="kicker">${escapeHtml(section.kicker)}</span>` : ''}<h2>${inline(section.title)}</h2>`
  const content = `${section.intro ? `<p class="intro">${inline(section.intro)}</p>` : ''}${renderItems(section)}`
  return renderFoldable(` id="${escapeHtml(section.id)}"${section.kind === 'text' ? ' class="prose"' : ''}`, head, content, fold)
}

function renderConclusions(data: Json): string {
  if (!Array.isArray(data.conclusions) || data.conclusions.length === 0) return ''
  const items = (data.conclusions as Json[]).map(c => `<li><div class="c-head">${inline(c.title)}</div>${c.body ? `<div class="c-body">${inline(c.body)}</div>` : ''}</li>`)
  return `<ol class="conclusions">${items.join('')}</ol>`
}

export function renderArticle(data: Json): Rendered {
  const sections = (data.sections as Json[]).map((s, i): Json => ({ ...s, id: `s${i + 1}` }))
  const toc = sections.map(s => `<li><a href="#${s.id}">${escapeHtml(s.title)}</a></li>`).join('')
  const body = sections.map(s => renderSection(s)).join('\n')
  const note = data.note ? `<p class="lead-sub">${inline(data.note)}</p>` : ''
  const html = `<div class="frame">
<nav class="toc" aria-label="目次"><div class="toc-label">目次</div><ol id="toc">${toc}</ol></nav>
<main>
${renderHeader(data)}
${renderConclusions(data)}${note}
${renderStats(data.stats)}
${body}
</main>
</div>
<div class="tip" id="tip"></div>`
  return { body: html, css: ['common.css', 'sections.css', 'article.css'], js: ['common.js', 'article.js'] }
}
