import { checkSection, renderSection, SECTION_KINDS } from './article'
import { GROUP_ICONS, type IconSet } from './icons'
import { type Box, DIRECTIONS, fitViewBox, ICON_TEXT, labelSpot, layoutFigure, routeEdges, SIDES, ZONE_LABEL_X } from './layout'
import { checkHeader, eachObject, escapeHtml, inline, isObject, type Json, need, oneOf, type Rendered, renderFoldable, renderHeader, renderStats, renderTableHead } from './page'

const ZONE_KINDS = ['account', 'cloud', 'region', 'vpc', 'public', 'private', 'az', 'other', 'group', 'cluster', 'panel', 'panel-accent'] as const
const NODE_TONES = ['plain', 'accent', 'warn', 'danger', 'soft', 'ghost'] as const
const EDGE_TONES = ['accent', 'plain', 'ext', 'warn', 'danger'] as const
const LABEL_TONES = ['plain', 'muted', 'faint', 'accent', 'warn', 'danger'] as const
const MARKS = { ok: '✓', warn: '!', todo: '?', ng: '✗' } as const
const MARK_LEGEND = { ok: 'そのまま', warn: '気をつける', todo: '未確認', ng: 'できない' } as const
/** 図と並べて置ける節の kind。bars はツールチップの JS を読み込まないので外す。 */
const DIAGRAM_SECTION_KINDS = SECTION_KINDS.filter(kind => kind !== 'bars')
const ZONE_BOX_KEYS = ['x', 'y', 'w', 'h'] as const
const NODE_POSITION_KEYS = ['x', 'y'] as const

type ZoneKind = (typeof ZONE_KINDS)[number]
type EdgeTone = (typeof EDGE_TONES)[number]

/** 図を描いた幅の何倍まで広げるか。これを超えると図の中の文字が本文より大きくなる。 */
const MAX_SCALE = 1.1

function checkNumbers(errors: string[], obj: Json, keys: readonly string[], path: string, optional = false): void {
  keys.forEach(key => need(errors, obj, key, 'number', path, optional))
}

function checkIdList(errors: string[], obj: Json, path: string): string[] {
  if (!need(errors, obj, 'nodes', 'array', path)) return []
  const list = obj.nodes as unknown[]
  if (list.length === 0) errors.push(`${path}.nodes: 1つ以上の id を書け`)
  if (!list.every(id => typeof id === 'string')) errors.push(`${path}.nodes: id の文字列の配列にしろ`)
  return list.filter((id): id is string => typeof id === 'string')
}

/** nodes を書いた囲みは mod が大きさを決めるので x・y・w・h を受け付けず、書かない囲みはそれが要る。 */
function checkZoneBox(errors: string[], zone: Json, path: string): string[] {
  if (zone.nodes === undefined) {
    checkNumbers(errors, zone, ZONE_BOX_KEYS, path)
    return []
  }
  for (const key of ZONE_BOX_KEYS) if (zone[key] !== undefined) errors.push(`${path}.${key}: nodes を書いた囲みには書くな（中身から決まる）`)
  return checkIdList(errors, zone, path)
}

/** 層に入れた箱の id。2つの層に入れた箱は errors に積む。 */
function layerMembers(errors: string[], figure: Json, path: string): Set<string> {
  const members = new Set<string>()
  eachObject(
    errors,
    figure,
    'layers',
    path,
    (layer, p) => {
      need(errors, layer, 'label', 'string', p)
      for (const id of checkIdList(errors, layer, p)) {
        if (members.has(id)) errors.push(`${p}.nodes: "${id}" は別の層にも入っている`)
        members.add(id)
      }
    },
    true,
  )
  return members
}

function checkNode(errors: string[], node: Json, path: string, layered: boolean): void {
  if (layered) {
    for (const key of NODE_POSITION_KEYS) if (node[key] !== undefined) errors.push(`${path}.${key}: 層に入れた箱には書くな（mod が並べる）`)
  } else {
    checkNumbers(errors, node, NODE_POSITION_KEYS, path)
  }
  checkNumbers(errors, node, ['w', 'h', 'iconSize'], path, true)
  need(errors, node, 'label', 'string', path)
  need(errors, node, 'sub', 'string', path, true)
  need(errors, node, 'icon', 'string', path, true)
  oneOf(errors, node, 'tone', NODE_TONES, path)
}

function checkEdge(errors: string[], edge: Json, path: string, ids: Set<string>): void {
  for (const end of ['from', 'to']) {
    if (need(errors, edge, end, 'string', path) && !ids.has(String(edge[end]))) errors.push(`${path}.${end}: nodes・zones・layers のどれにも無い id "${String(edge[end])}"`)
  }
  need(errors, edge, 'label', 'string', path, true)
  oneOf(errors, edge, 'tone', EDGE_TONES, path)
  need(errors, edge, 'dashed', 'boolean', path, true)
  oneOf(errors, edge, 'fromSide', SIDES, path)
  oneOf(errors, edge, 'toSide', SIDES, path)
  if (!need(errors, edge, 'via', 'array', path, true)) return
  if (!(edge.via as unknown[]).every(v => Array.isArray(v) && v.length === 2 && v.every(n => typeof n === 'number'))) errors.push(`${path}.via: [x, y] の配列にしろ`)
  if (edge.fromSide !== undefined || edge.toSide !== undefined) errors.push(`${path}: via と fromSide・toSide は一緒に書くな`)
}

function checkFigure(errors: string[], figure: Json, path: string): void {
  const before = errors.length
  need(errors, figure, 'title', 'string', path)
  need(errors, figure, 'note', 'string', path, true)
  need(errors, figure, 'caption', 'string', path, true)
  need(errors, figure, 'fold', 'boolean', path, true)
  checkNumbers(errors, figure, ['width', 'height'], path, true)
  if ((figure.width === undefined) !== (figure.height === undefined)) errors.push(`${path}: width と height は両方書くか両方省け`)
  oneOf(errors, figure, 'direction', DIRECTIONS, path)
  if (figure.layers !== undefined && figure.width !== undefined) errors.push(`${path}: layers を使う図には width・height を書くな（層を囲む囲みが図の外に出る）`)
  const ids = new Set<string>()
  const addId = (obj: Json, p: string, optional: boolean) => {
    if (!need(errors, obj, 'id', 'string', p, optional)) return
    if (ids.has(String(obj.id))) errors.push(`${p}.id: "${String(obj.id)}" が重複している`)
    ids.add(String(obj.id))
  }
  const zoneMembers: [string, string[]][] = []
  eachObject(
    errors,
    figure,
    'zones',
    path,
    (zone, p) => {
      addId(zone, p, true)
      zoneMembers.push([p, checkZoneBox(errors, zone, p)])
      need(errors, zone, 'kind', 'string', p)
      oneOf(errors, zone, 'kind', ZONE_KINDS, p)
      need(errors, zone, 'label', 'string', p, true)
    },
    true,
  )
  const layered = layerMembers(errors, figure, path)
  if (Array.isArray(figure.layers)) (figure.layers as unknown[]).forEach((layer, i) => isObject(layer) && addId(layer, `${path}.layers[${i}]`, true))
  const nodeIds = new Set<string>()
  eachObject(errors, figure, 'nodes', path, (node, p) => {
    addId(node, p, false)
    nodeIds.add(String(node.id))
    checkNode(errors, node, p, layered.has(String(node.id)))
  })
  for (const id of layered) if (!nodeIds.has(id)) errors.push(`${path}.layers: nodes に無い id "${id}"`)
  for (const [p, members] of zoneMembers) {
    for (const id of members) {
      if (!ids.has(id)) errors.push(`${p}.nodes: nodes・zones・layers のどれにも無い id "${id}"`)
      if (layered.has(id)) errors.push(`${p}.nodes: 層に入れた箱 "${id}" は書けない（層の枠と重なる）。層ごと囲むなら層の id を書け`)
    }
  }
  eachObject(errors, figure, 'edges', path, (edge, p) => checkEdge(errors, edge, p, ids), true)
  eachObject(
    errors,
    figure,
    'labels',
    path,
    (label, p) => {
      checkNumbers(errors, label, ['x', 'y'], p)
      checkNumbers(errors, label, ['size'], p, true)
      need(errors, label, 'text', 'string', p)
      oneOf(errors, label, 'tone', LABEL_TONES, p)
      oneOf(errors, label, 'anchor', ['start', 'middle', 'end'], p)
    },
    true,
  )
  eachObject(errors, figure, 'lines', path, (line, p) => checkNumbers(errors, line, ['x1', 'y1', 'x2', 'y2'], p), true)
  if (errors.length > before) return
  const layout = layoutFigure(figure)
  errors.push(...layout.errors.map(e => `${path}.${e}`))
  ;((figure.edges ?? []) as Json[]).forEach((edge, i) => {
    const from = layout.ends.get(String(edge.from)) as Box
    const to = layout.ends.get(String(edge.to)) as Box
    if (contains(from, to) || contains(to, from)) errors.push(`${path}.edges[${i}]: 囲みとその中にあるものは矢印で結べない`)
  })
}

export function checkDiagram(data: Json): string[] {
  const errors: string[] = []
  checkHeader(errors, data)
  eachObject(
    errors,
    data,
    'sections',
    '$',
    (section, path) => {
      checkSection(errors, section, path, DIAGRAM_SECTION_KINDS)
      need(errors, section, 'fold', 'boolean', path, true)
    },
    true,
  )
  eachObject(errors, data, 'figures', '$', (figure, path) => checkFigure(errors, figure, path))
  if (need(errors, data, 'cards', 'object', '$', true)) {
    const cards = data.cards as Json
    need(errors, cards, 'title', 'string', '$.cards', true)
    eachObject(errors, cards, 'items', '$.cards', (item, p) => {
      need(errors, item, 'mark', 'string', p)
      oneOf(errors, item, 'mark', Object.keys(MARKS), p)
      need(errors, item, 'title', 'string', p)
      need(errors, item, 'body', 'string', p, true)
    })
    need(errors, cards, 'legend', 'object', '$.cards', true)
  }
  if (need(errors, data, 'table', 'object', '$', true)) {
    const table = data.table as Json
    need(errors, table, 'caption', 'string', '$.table', true)
    need(errors, table, 'columns', 'array', '$.table')
    if (need(errors, table, 'rows', 'array', '$.table') && !(table.rows as unknown[]).every(r => Array.isArray(r))) errors.push('$.table.rows: 文字列の配列の配列にしろ')
  }
  eachObject(
    errors,
    data,
    'facts',
    '$',
    (fact, p) => {
      need(errors, fact, 'title', 'string', p)
      need(errors, fact, 'body', 'string', p)
    },
    true,
  )
  need(errors, data, 'footer', 'array', '$', true)
  need(errors, data, 'sectionsBelow', 'boolean', '$', true)
  return errors
}

/** 構成図が使う公式アイコンの名前（箱の icon と AWS のグループの囲み）。 */
export function iconNames(data: Json): string[] {
  const names: string[] = []
  for (const figure of (data.figures ?? []) as Json[]) {
    for (const node of (figure.nodes ?? []) as Json[]) if (typeof node.icon === 'string') names.push(node.icon)
    for (const zone of (figure.zones ?? []) as Json[]) {
      const group = GROUP_ICONS[zone.kind as keyof typeof GROUP_ICONS]
      if (group !== undefined) names.push(group)
    }
  }
  return names
}

function contains(outer: Box, inner: Box): boolean {
  return inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.w <= outer.x + outer.w && inner.y + inner.h <= outer.y + outer.h
}

function overlaps(a: Box, b: Box): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
}

/** 枠線がアイコンと名前の範囲をまたぐ囲みに、その範囲を抜く mask を作る。またがなければ undefined。 */
function zoneMask(id: string, box: Box, iconAreas: Box[], viewBox: number[]): { def: string; attr: string } | undefined {
  const cuts = iconAreas.filter(area => overlaps(area, box) && !contains(box, area))
  if (cuts.length === 0) return undefined
  const [vx, vy, vw, vh] = viewBox
  const holes = cuts.map(c => `<rect x="${c.x}" y="${c.y}" width="${c.w}" height="${c.h}"/>`).join('')
  return { def: `<mask id="${id}"><rect x="${vx}" y="${vy}" width="${vw}" height="${vh}" fill="#fff"/>${holes}</mask>`, attr: ` mask="url(#${id})"` }
}

function renderZone(zone: Json, box: Box, icons: IconSet, mask = ''): string {
  const { x, y, w, h } = box
  const kind = zone.kind as ZoneKind
  const label = zone.label === undefined ? '' : escapeHtml(zone.label)
  const group = GROUP_ICONS[kind as keyof typeof GROUP_ICONS]
  if (group !== undefined) {
    const icon = `<use href="#${icons.ids.get(group) ?? ''}" x="${x}" y="${y}" width="32" height="32"/>`
    return `<rect class="zone zone-${kind}" x="${x}" y="${y}" width="${w}" height="${h}"${mask}/>${icon}${label ? `<text class="t-zone lz-${kind}" x="${x + ZONE_LABEL_X.icon}" y="${y + 21}">${label}</text>` : ''}`
  }
  if (kind === 'panel' || kind === 'panel-accent') {
    return `<rect class="${kind}" x="${x}" y="${y}" width="${w}" height="${h}" rx="8"${mask}/>${label ? `<text class="t-zone" x="${x + w / 2}" y="${y - 10}" text-anchor="middle">${label}</text>` : ''}`
  }
  const rx = kind === 'az' ? 8 : 10
  return `<rect class="zone zone-${kind}" x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}"${mask}/>${label ? `<text class="t-zone lz-muted" x="${x + ZONE_LABEL_X.plain}" y="${y + 22}">${label}</text>` : ''}`
}

function renderNode(node: Json, box: Box, icons: IconSet): string {
  const cx = box.x + box.w / 2
  const sub = node.sub === undefined ? '' : escapeHtml(node.sub)
  if (typeof node.icon === 'string') {
    const icon = `<use href="#${icons.ids.get(node.icon) ?? ''}" x="${box.x}" y="${box.y}" width="${box.w}" height="${box.h}"/>`
    const label = `<text class="t-title t-halo" x="${cx}" y="${box.y + box.h + ICON_TEXT.label}" text-anchor="middle">${escapeHtml(node.label)}</text>`
    return `${icon}${label}${sub ? `<text class="t-sub t-halo" x="${cx}" y="${box.y + box.h + ICON_TEXT.sub}" text-anchor="middle">${sub}</text>` : ''}`
  }
  const tone = typeof node.tone === 'string' ? node.tone : 'plain'
  const cy = box.y + box.h / 2
  const rect = `<rect class="node node-${tone}" x="${box.x}" y="${box.y}" width="${box.w}" height="${box.h}" rx="6"/>`
  const title = `t-title${tone === 'ghost' ? ' tone-faint' : ''}`
  if (!sub) return `${rect}<text class="${title}" x="${cx}" y="${cy + 5}" text-anchor="middle">${escapeHtml(node.label)}</text>`
  return `${rect}<text class="${title}" x="${cx}" y="${cy - 3}" text-anchor="middle">${escapeHtml(node.label)}</text><text class="t-sub" x="${cx}" y="${cy + 15}" text-anchor="middle">${sub}</text>`
}

const dataId = (obj: Json) => (typeof obj.id === 'string' ? ` data-id="${escapeHtml(obj.id)}"` : '')

function renderFigure(figure: Json, index: number, icons: IconSet): string {
  const prefix = `f${index + 1}`
  const layout = layoutFigure(figure)
  const paths = routeEdges(figure, layout.ends)
  const edges = ((figure.edges ?? []) as Json[]).map((edge, i) => {
    const points = paths[i] ?? []
    const tone = (typeof edge.tone === 'string' ? edge.tone : 'accent') as EdgeTone
    const d = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x},${p.y}`).join(' ')
    const path = `<path data-edge="${i}" class="flow flow-${tone}${edge.dashed === true ? ' dashed' : ''}" d="${d}" marker-end="url(#${prefix}-${tone})"/>`
    if (edge.label === undefined) return { path, label: '' }
    const spot = labelSpot(points)
    return { path, label: `<text class="t-lab" x="${spot.x}" y="${spot.y}" text-anchor="${spot.anchor}">${escapeHtml(edge.label)}</text>` }
  })
  const markers = EDGE_TONES.map(
    tone => `<marker id="${prefix}-${tone}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" class="mk-${tone}"/></marker>`,
  ).join('')
  const lines = ((figure.lines ?? []) as Json[]).map(l => `<line class="divider" x1="${Number(l.x1)}" y1="${Number(l.y1)}" x2="${Number(l.x2)}" y2="${Number(l.y2)}"/>`).join('')
  const labels = ((figure.labels ?? []) as Json[])
    .map(
      l =>
        `<text class="t-free${typeof l.tone === 'string' && l.tone !== 'plain' ? ` tone-${l.tone}` : ''}" x="${Number(l.x)}" y="${Number(l.y)}" text-anchor="${typeof l.anchor === 'string' ? l.anchor : 'start'}"${typeof l.size === 'number' ? ` font-size="${l.size}"` : ''}>${escapeHtml(l.text)}</text>`,
    )
    .join('')
  const viewBox = figure.width === undefined ? fitViewBox(figure, layout, paths) : [0, 0, Number(figure.width), Number(figure.height)]
  const iconAreas = ((figure.nodes ?? []) as Json[])
    .map(n => layout.nodes.get(String(n.id)) as Box)
    .filter(box => box.foot !== undefined)
    .map(box => ({ x: box.x, y: box.y, w: box.w, h: box.h + (box.foot ?? 0) }))
  const masks: string[] = []
  const masked = (id: string, box: Box) => {
    const mask = zoneMask(id, box, iconAreas, viewBox)
    if (mask === undefined) return ''
    masks.push(mask.def)
    return mask.attr
  }
  const zones = ((figure.zones ?? []) as Json[])
    .map((z, i) => `<g data-zone="${i}"${dataId(z)}>${renderZone(z, layout.zones[i] as Box, icons, masked(`${prefix}-zone${i}`, layout.zones[i] as Box))}</g>`)
    .join('')
  const layers = ((figure.layers ?? []) as Json[])
    .map((l, i) => `<g data-layer="${i}"${dataId(l)}>${renderZone({ kind: 'group', label: l.label }, layout.layers[i] as Box, icons, masked(`${prefix}-layer${i}`, layout.layers[i] as Box))}</g>`)
    .join('')
  const nodes = ((figure.nodes ?? []) as Json[])
    .map((n, i) => {
      const box = layout.nodes.get(String(n.id)) as Box
      return `<g data-node="${i}" data-x="${box.x}" data-y="${box.y}" data-w="${box.w}" data-h="${box.h}"${box.foot === undefined ? '' : ` data-foot="${box.foot}"`}>${renderNode(n, box, icons)}</g>`
    })
    .join('')
  const width = viewBox[2] ?? 0
  const aria = [figure.title, figure.caption].filter(Boolean).map(String).join('。')
  const svg = `<svg data-figure="${index}" viewBox="${viewBox.join(' ')}" style="min-width: ${Math.min(width, 1000)}px; max-width: ${Math.round(width * MAX_SCALE)}px" role="img" aria-label="${escapeHtml(aria)}"><defs>${markers}${masks.join('')}</defs>${zones}${layers}${lines}${nodes}${edges.map(e => e.path).join('')}${edges.map(e => e.label).join('')}${labels}</svg>`
  const title = `<h2>${inline(figure.title)}</h2>`
  const content = `${figure.note ? `<p class="intro">${inline(figure.note)}</p>` : ''}<div class="panel"><figure><div class="fig-scroll">${svg}</div>${figure.caption ? `<figcaption>${inline(figure.caption)}</figcaption>` : ''}</figure></div>`
  return renderFoldable('', title, content, figure.fold === true)
}

function renderCards(cards: unknown): string {
  if (!isObject(cards)) return ''
  const items = (cards.items as Json[]).map(
    i => `<div class="tile ${String(i.mark)}"><span class="mark">${MARKS[i.mark as keyof typeof MARKS]}</span><div class="t">${inline(i.title)}</div>${i.body ? `<div class="r">${inline(i.body)}</div>` : ''}</div>`,
  )
  const used = [...new Set((cards.items as Json[]).map(i => i.mark as keyof typeof MARKS))]
  const legendText = (isObject(cards.legend) ? cards.legend : {}) as Partial<Record<keyof typeof MARKS, string>>
  const legend = used.map(m => `<span class="lg-${m}">${MARKS[m]} ${escapeHtml(legendText[m] ?? MARK_LEGEND[m])}</span>`).join('')
  return `<section>${cards.title ? `<h2>${inline(cards.title)}</h2>` : ''}<div class="tiles">${items.join('')}</div><div class="legend">${legend}</div></section>`
}

function renderBottomTable(table: unknown): string {
  if (!isObject(table)) return ''
  const columns = (table.columns as unknown[]).map((label, i) => ({ key: `c${i}`, label }))
  const rows = (table.rows as unknown[][]).map(r => `<tr>${r.map(c => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')
  return `<section><div class="table-wrap"><table class="enhance" id="bottom-table">${table.caption ? `<caption>${inline(table.caption)}</caption>` : ''}${renderTableHead(columns)}<tbody>${rows}</tbody></table></div></section>`
}

function renderFacts(facts: unknown): string {
  if (!Array.isArray(facts) || facts.length === 0) return ''
  return `<section><div class="facts">${(facts as Json[]).map(f => `<div class="fact"><h3>${inline(f.title)}</h3><p>${inline(f.body)}</p></div>`).join('')}</div></section>`
}

export function renderDiagram(data: Json, icons: IconSet): Rendered {
  const sections = ((data.sections ?? []) as Json[]).map((s, i) => renderSection({ ...s, id: `s${i + 1}` }, s.fold === true)).join('\n')
  const figures = (data.figures as Json[]).map((f, i) => renderFigure(f, i, icons)).join('\n')
  const footer = Array.isArray(data.footer) && data.footer.length > 0 ? `<footer>${(data.footer as unknown[]).map(f => `<div>${inline(f)}</div>`).join('')}</footer>` : ''
  const body = [renderHeader(data), renderStats(data.stats), ...(data.sectionsBelow === true ? [figures, sections] : [sections, figures]), renderCards(data.cards), renderBottomTable(data.table), renderFacts(data.facts), footer].filter(Boolean).join('\n')
  return { body, css: data.sections === undefined ? ['common.css', 'diagram.css'] : ['common.css', 'sections.css', 'diagram.css'], js: ['common.js'], extraHead: icons.symbols }
}
