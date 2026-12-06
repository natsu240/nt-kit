import { GROUP_ICONS } from './icons'
import { isObject, type Json } from './page'

export const SIDES = ['top', 'bottom', 'left', 'right'] as const
export const DIRECTIONS = ['down', 'right'] as const

export type Side = (typeof SIDES)[number]
export type Point = { x: number; y: number }
/** foot はアイコンの下に描く名前の高さ。下の縁から出入りする矢印はその下端を使う。 */
export type Box = { x: number; y: number; w: number; h: number; foot?: number }
export type Layout = {
  /** 箱の id から、描く位置。 */
  nodes: Map<string, Box>
  /** figure.zones と同じ並び。 */
  zones: Box[]
  /** figure.layers と同じ並びの、層の枠。 */
  layers: Box[]
  /** 矢印の端に指定できる id（箱・id を付けた囲みと層）から、その矩形。 */
  ends: Map<string, Box>
  errors: string[]
}

export const ICON_SIZE = 56
/** アイコンの下に描く名前・sub のベースラインと、sub の有無別の文字の下端。いずれもアイコンの下端からの距離。 */
export const ICON_TEXT = { label: 22, sub: 39, foot: { label: 32, sub: 48 } } as const
const BOX_W = 160
const BOX_H = 56
/** 矢尻の先端と箱の縁の隙間。 */
const ARROW_GAP = 4
/** 箱どうしが縦か横に重なっているとみなす最小の幅。これより狭いと直線で結べないので L 字にする。 */
const MIN_OVERLAP = 8
/** 同じ辺どうし・背中合わせの辺を結ぶ線が箱の外へ回り込む長さ。 */
const DETOUR = 24
/** 同じ辺に並ぶ線の出入り口どうしの最小の間隔。直線にそろえるときにこれより近づくならそろえない。 */
const PORT_GAP = 16
/** Z 字・U 字の中ほどの区間が他の線と同じ線上に重なるとき、ずらす間隔。 */
const LANE_GAP = 8
/** 中身から合わせる囲みの余白。上は名前（AWS のグループはアイコンも）の高さを取る。 */
const ZONE_PAD = { side: 24, top: { icon: 48, label: 40, none: 24 } } as const
/** 囲みの名前を描き始める、枠の左端からの距離。AWS のグループはアイコンの右から書く。 */
export const ZONE_LABEL_X = { icon: 42, plain: 14 } as const
/** 層の枠は名前付きの group の囲みとして描くので、余白は囲みと同じにする。 */
const LAYER = { top: ZONE_PAD.top.label, side: ZONE_PAD.side, bottom: ZONE_PAD.side, gap: 32, nodeGap: 40 } as const
/** width・height を省いた図の、中身の外周に足す余白。 */
const FIGURE_MARGIN = 24
/** 図の中の文字の大きさ（diagram.css と合わせる）。 */
const FONT = { title: 13.5, label: 11.5, zone: 12.5, free: 13 } as const

const objects = (figure: Json, key: string) => (Array.isArray(figure[key]) ? (figure[key] as unknown[]).filter(isObject) : [])
const center = (box: Box): Point => ({ x: box.x + box.w / 2, y: box.y + box.h / 2 })
const isVertical = (side: Side) => side === 'top' || side === 'bottom'

/** 文字の幅の見積もり。全角は1文字が文字の大きさ、半角はその6割とみなす。 */
export function textWidth(text: string, size: number): number {
  return [...text].reduce((sum, c) => sum + ((c.codePointAt(0) ?? 0) > 0xff ? size : size * 0.6), 0)
}

export function nodeBox(node: Json, at: Point = { x: Number(node.x), y: Number(node.y) }): Box {
  if (typeof node.icon === 'string') {
    const size = typeof node.iconSize === 'number' ? node.iconSize : ICON_SIZE
    return { ...at, w: size, h: size, foot: node.sub === undefined ? ICON_TEXT.foot.label : ICON_TEXT.foot.sub }
  }
  return { ...at, w: typeof node.w === 'number' ? node.w : BOX_W, h: typeof node.h === 'number' ? node.h : BOX_H }
}

/** 箱が占める範囲。アイコンは下の名前を含み、名前がアイコンより広ければその幅に広げる。 */
function extentOf(node: Json, box: Box): Box {
  if (box.foot === undefined) return box
  const w = Math.max(box.w, textWidth(String(node.label), FONT.title), textWidth(String(node.sub ?? ''), FONT.label))
  return { x: box.x + (box.w - w) / 2, y: box.y, w, h: box.h + box.foot }
}

function union(boxes: Box[]): Box | undefined {
  if (boxes.length === 0) return undefined
  const left = Math.min(...boxes.map(b => b.x))
  const top = Math.min(...boxes.map(b => b.y))
  return { x: left, y: top, w: Math.max(...boxes.map(b => b.x + b.w)) - left, h: Math.max(...boxes.map(b => b.y + b.h)) - top }
}

/** 層を原点から積み、層の中の箱を中央寄せで並べる。down は層を縦に積んで箱を横に、right は層を横に並べて箱を縦に置く。 */
function layoutLayers(figure: Json, nodesById: Map<string, Json>, margins: Margins): { frames: Box[]; placed: Map<string, Box> } {
  const down = figure.direction !== 'right'
  const layers = objects(figure, 'layers')
  const items = layers.map(layer =>
    (layer.nodes as string[]).map(id => {
      const node = nodesById.get(id) as Json
      const box = nodeBox(node, { x: 0, y: 0 })
      const extent = extentOf(node, box)
      return { id, box, along: down ? extent.w : extent.h, across: down ? extent.h : extent.w }
    }),
  )
  const lengths = items.map(list => list.reduce((sum, i) => sum + i.along, 0) + LAYER.nodeGap * (list.length - 1))
  const labelWidths = layers.map(layer => textWidth(String(layer.label), FONT.zone) + LAYER.side * 2)
  const thicknesses = items.map(list => Math.max(...list.map(i => i.across)))
  const frames: Box[] = []
  const placed = new Map<string, Box>()
  if (down) {
    const frameW = Math.max(...lengths.map(l => l + LAYER.side * 2), ...labelWidths)
    let y = margins.before[0] ?? 0
    items.forEach((list, i) => {
      const frame = { x: 0, y, w: frameW, h: LAYER.top + (thicknesses[i] ?? 0) + LAYER.bottom }
      let x = (frameW - (lengths[i] ?? 0)) / 2
      for (const item of list) {
        placed.set(item.id, { ...item.box, x: Math.round(x + (item.along - item.box.w) / 2), y: Math.round(frame.y + LAYER.top + ((thicknesses[i] ?? 0) - item.across) / 2) })
        x += item.along + LAYER.nodeGap
      }
      frames.push(frame)
      y += frame.h + (margins.after[i] ?? 0) + LAYER.gap + (margins.before[i + 1] ?? 0)
    })
    return { frames, placed }
  }
  const innerH = Math.max(...lengths)
  let x = margins.before[0] ?? 0
  items.forEach((list, i) => {
    const frame = { x, y: 0, w: Math.max((thicknesses[i] ?? 0) + LAYER.side * 2, labelWidths[i] ?? 0), h: LAYER.top + innerH + LAYER.bottom }
    let y = LAYER.top + (innerH - (lengths[i] ?? 0)) / 2
    for (const item of list) {
      placed.set(item.id, { ...item.box, x: Math.round(frame.x + (frame.w - item.box.w) / 2), y: Math.round(y) })
      y += item.along + LAYER.nodeGap
    }
    frames.push(frame)
    x += frame.w + (margins.after[i] ?? 0) + LAYER.gap + (margins.before[i + 1] ?? 0)
  })
  return { frames, placed }
}

type Margins = { before: number[]; after: number[] }

/** 層を囲む囲みの余白の分だけ、各層の前後に空ける幅。囲む層が飛び飛びなら errors に積む。 */
function layerMargins(figure: Json, errors: string[]): Margins {
  const layers = objects(figure, 'layers')
  const zones = objects(figure, 'zones')
  const layerIndex = new Map(layers.flatMap((l, i) => (typeof l.id === 'string' ? [[l.id, i] as const] : [])))
  const zoneIndex = new Map(zones.flatMap((z, i) => (typeof z.id === 'string' ? [[z.id, i] as const] : [])))
  const covered = (i: number, seen: Set<number>): number[] => {
    const zone = zones[i] as Json
    if (!Array.isArray(zone.nodes) || seen.has(i)) return []
    return (zone.nodes as string[]).flatMap(id => {
      const layer = layerIndex.get(id)
      if (layer !== undefined) return [layer]
      const inner = zoneIndex.get(id)
      return inner === undefined ? [] : covered(inner, new Set([...seen, i]))
    })
  }
  const down = figure.direction !== 'right'
  const margins: Margins = { before: layers.map(() => 0), after: layers.map(() => 0) }
  zones.forEach((zone, i) => {
    const indices = [...new Set(covered(i, new Set()))].sort((a, b) => a - b)
    const first = indices[0]
    const last = indices.at(-1)
    if (first === undefined || last === undefined) return
    if (last - first + 1 !== indices.length) errors.push(`zones[${i}].nodes: 囲む層が飛び飛びになっている（間の層の枠と重なる）`)
    margins.before[first] = (margins.before[first] ?? 0) + (down ? zoneTopPad(zone) : ZONE_PAD.side)
    margins.after[last] = (margins.after[last] ?? 0) + ZONE_PAD.side
  })
  return margins
}

/** 囲みの名前が枠に収まる最小の幅。 */
function zoneLabelWidth(zone: Json): number {
  if (zone.label === undefined) return 0
  const text = textWidth(String(zone.label), FONT.zone)
  if (zone.kind === 'panel' || zone.kind === 'panel-accent') return text
  return (String(zone.kind) in GROUP_ICONS ? ZONE_LABEL_X.icon : ZONE_LABEL_X.plain) + text + ZONE_LABEL_X.plain
}

function zoneTopPad(zone: Json): number {
  if (String(zone.kind) in GROUP_ICONS) return ZONE_PAD.top.icon
  if (zone.label === undefined || zone.kind === 'panel' || zone.kind === 'panel-accent') return ZONE_PAD.top.none
  return ZONE_PAD.top.label
}

/** nodes を書いた囲みを、中身の外周に余白を足した大きさにする。囲みの中の囲みから先に合わせる。 */
function fitZones(figure: Json, extents: Map<string, Box>, errors: string[]): Box[] {
  const zones = objects(figure, 'zones')
  const indexById = new Map(zones.flatMap((z, i) => (typeof z.id === 'string' ? [[z.id, i] as const] : [])))
  const fitted: (Box | undefined)[] = []
  const visiting = new Set<number>()
  const fit = (i: number): Box => {
    const done = fitted[i]
    if (done !== undefined) return done
    const zone = zones[i] as Json
    if (!Array.isArray(zone.nodes)) return (fitted[i] = { x: Number(zone.x), y: Number(zone.y), w: Number(zone.w), h: Number(zone.h) })
    if (visiting.has(i)) {
      errors.push(`zones[${i}].nodes: 囲みどうしが互いを中身にしている`)
      return (fitted[i] = { x: 0, y: 0, w: 0, h: 0 })
    }
    visiting.add(i)
    const members = (zone.nodes as string[]).flatMap(id => {
      const index = indexById.get(id)
      const box = index === undefined ? extents.get(id) : fit(index)
      return box === undefined ? [] : [box]
    })
    visiting.delete(i)
    const inner = union(members) ?? { x: 0, y: 0, w: 0, h: 0 }
    const top = zoneTopPad(zone)
    return (fitted[i] = { x: inner.x - ZONE_PAD.side, y: inner.y - top, w: Math.max(inner.w + ZONE_PAD.side * 2, zoneLabelWidth(zone)), h: inner.h + top + ZONE_PAD.side })
  }
  return zones.map((_, i) => fit(i))
}

/** 中身から大きさを決めた枠（nodes を書いた囲みと層）が、箱の範囲を中に収めずに重なれば errors に積む。 */
function checkFrameCrossings(figure: Json, zones: Box[], layers: Box[], extents: Map<string, Box>, errors: string[]): void {
  const frames = [
    ...objects(figure, 'zones').flatMap((zone, i) => (Array.isArray(zone.nodes) ? [[`zones[${i}]`, zones[i] as Box] as const] : [])),
    ...layers.map((frame, i) => [`layers[${i}]`, frame] as const),
  ]
  for (const [path, frame] of frames) {
    for (const node of objects(figure, 'nodes')) {
      const extent = extents.get(String(node.id)) as Box
      const crosses = extent.x < frame.x + frame.w && frame.x < extent.x + extent.w && extent.y < frame.y + frame.h && frame.y < extent.y + extent.h
      const inside = extent.x >= frame.x && extent.y >= frame.y && extent.x + extent.w <= frame.x + frame.w && extent.y + extent.h <= frame.y + frame.h
      if (crosses && !inside) errors.push(`${path}: 枠が中に入れていない箱 "${String(node.id)}" にかかる。箱を枠の外へ動かすか、中身に入れろ`)
    }
  }
}

/** 箱・囲み・層の位置を決める。figure は型の検査を通っている前提。 */
export function layoutFigure(figure: Json): Layout {
  const errors: string[] = []
  const nodeList = objects(figure, 'nodes')
  const nodesById = new Map(nodeList.map(n => [String(n.id), n]))
  const { frames, placed } = layoutLayers(figure, nodesById, layerMargins(figure, errors))
  const nodes = new Map(nodeList.map(n => [String(n.id), placed.get(String(n.id)) ?? nodeBox(n)]))
  const layerIds = objects(figure, 'layers').flatMap((l, i) => (typeof l.id === 'string' ? [[l.id, frames[i] as Box] as const] : []))
  const extents = new Map([...nodeList.map(n => [String(n.id), extentOf(n, nodes.get(String(n.id)) as Box)] as const), ...layerIds])
  const zones = fitZones(figure, extents, errors)
  checkFrameCrossings(figure, zones, frames, extents, errors)
  const zoneIds = objects(figure, 'zones').flatMap((z, i) => (typeof z.id === 'string' ? [[z.id, zones[i] as Box] as const] : []))
  return { nodes, zones, layers: frames, ends: new Map([...zoneIds, ...layerIds, ...nodes]), errors }
}

/** 下の縁から y へ向かう線が出入りする高さ。名前の下端と y の間に矢尻の隙間が無ければ箱の下端にする。 */
function bottomEdge(box: Box, y: number): number {
  const below = box.y + box.h + (box.foot ?? 0)
  return y > below + ARROW_GAP ? below : box.y + box.h
}

/** 箱から点 toward へ向かうときに線が出る縁の点。toward が箱の幅・高さの範囲にあればまっすぐ縦・横に出る。 */
function exitPoint(box: Box, toward: Point): Point {
  const cx = box.x + box.w / 2
  const cy = box.y + box.h / 2
  if (toward.x >= box.x && toward.x <= box.x + box.w) return { x: toward.x, y: toward.y < cy ? box.y : bottomEdge(box, toward.y) }
  const sideX = toward.x < cx ? box.x : box.x + box.w
  if (toward.y >= box.y && toward.y <= box.y + box.h) return { x: sideX, y: toward.y }
  if (Math.abs(toward.x - cx) / box.w > Math.abs(toward.y - cy) / box.h) return { x: sideX, y: cy }
  return { x: cx, y: toward.y < cy ? box.y : bottomEdge(box, toward.y) }
}

/** 終点を矢尻の隙間ぶん手前に寄せる。 */
function pullBack(points: Point[]): Point[] {
  const end = points.at(-1)
  const before = points.at(-2)
  if (end === undefined || before === undefined) return points
  const dx = Math.sign(end.x - before.x)
  const dy = Math.sign(end.y - before.y)
  return [...points.slice(0, -1), { x: end.x - dx * ARROW_GAP, y: end.y - dy * ARROW_GAP }]
}

/** 2つの箱を結ぶ経路。via があればそれを通り、無ければ縦・横の直線か、横に出て縦に入る L 字にする。 */
export function route(from: Box, to: Box, via: Point[]): Point[] {
  if (via.length > 0) return pullBack([exitPoint(from, via[0] as Point), ...via, exitPoint(to, via.at(-1) as Point)])
  const [start, , end] = defaultEnds(from, to)
  return pullBack(connect(start.point, start.side, end.point, end.side))
}

type End = { side: Side; point: Point }

/** 辺を指定しない線の両端。縦か横に重なる箱は重なりの中ほどを結び、それ以外は横に出て縦に入る。 */
function defaultEnds(from: Box, to: Box): [End, Box, End, Box] {
  const left = Math.max(from.x, to.x)
  const right = Math.min(from.x + from.w, to.x + to.w)
  if (right - left >= MIN_OVERLAP) {
    const x = (left + right) / 2
    if (to.y > from.y) return [{ side: 'bottom', point: { x, y: bottomEdge(from, to.y) } }, from, { side: 'top', point: { x, y: to.y } }, to]
    return [{ side: 'top', point: { x, y: from.y } }, from, { side: 'bottom', point: { x, y: bottomEdge(to, from.y) } }, to]
  }
  const top = Math.max(from.y, to.y)
  const bottom = Math.min(from.y + from.h, to.y + to.h)
  if (bottom - top >= MIN_OVERLAP) {
    const y = (top + bottom) / 2
    if (to.x > from.x) return [{ side: 'right', point: { x: from.x + from.w, y } }, from, { side: 'left', point: { x: to.x, y } }, to]
    return [{ side: 'left', point: { x: from.x, y } }, from, { side: 'right', point: { x: to.x + to.w, y } }, to]
  }
  const corner = { x: to.x + to.w / 2, y: from.y + from.h / 2 }
  const start = exitPoint(from, corner)
  const end = exitPoint(to, corner)
  return [{ side: sideOf(from, start), point: start }, from, { side: sideOf(to, end), point: end }, to]
}

/** exitPoint が返した縁の点が、箱のどの辺にあるか。 */
function sideOf(box: Box, point: Point): Side {
  if (point.x === box.x) return 'left'
  if (point.x === box.x + box.w) return 'right'
  return point.y === box.y ? 'top' : 'bottom'
}

/** other の方を向いた辺。 */
function facingSide(box: Box, other: Box): Side {
  const a = center(box)
  const b = center(other)
  if (Math.abs(b.x - a.x) / box.w > Math.abs(b.y - a.y) / box.h) return b.x < a.x ? 'left' : 'right'
  return b.y < a.y ? 'top' : 'bottom'
}

/** 辺の中点。下の辺は other が十分下にあれば名前の下端にする。 */
function sidePoint(box: Box, side: Side, other: Box): Point {
  const c = center(box)
  if (side === 'top') return { x: c.x, y: box.y }
  if (side === 'bottom') return { x: c.x, y: bottomEdge(box, other.y) }
  return { x: side === 'left' ? box.x : box.x + box.w, y: c.y }
}

const SIGN: Record<Side, 1 | -1> = { top: -1, bottom: 1, left: -1, right: 1 }

/** 辺の向きの組み合わせで点 p と q を結ぶ。向かい合う辺は直線か Z 字（turn を渡せばその位置で曲がる）、直角の辺は L 字、同じ向きの辺は外へ回る U 字。 */
function connect(p: Point, ps: Side, q: Point, qs: Side, turn?: number): Point[] {
  if (isVertical(ps) !== isVertical(qs)) return isVertical(ps) ? [p, { x: p.x, y: q.y }, q] : [p, { x: q.x, y: p.y }, q]
  const a = isVertical(ps) ? 'y' : 'x'
  const b = a === 'y' ? 'x' : 'y'
  const at = (av: number, bv: number) => (a === 'y' ? { x: bv, y: av } : { x: av, y: bv })
  const s1 = SIGN[ps]
  const s2 = SIGN[qs]
  if (s1 === s2) {
    const far = s1 > 0 ? Math.max(p[a], q[a]) + DETOUR : Math.min(p[a], q[a]) - DETOUR
    return [p, at(far, p[b]), at(far, q[b]), q]
  }
  if ((q[a] - p[a]) * s1 > 0) {
    if (p[b] === q[b]) return [p, q]
    const mid = turn ?? (p[a] + q[a]) / 2
    return [p, at(mid, p[b]), at(mid, q[b]), q]
  }
  const out1 = p[a] + s1 * DETOUR
  const out2 = q[a] + s2 * DETOUR
  const midB = (p[b] + q[b]) / 2
  return [p, at(out1, p[b]), at(out1, midB), at(out2, midB), at(out2, q[b]), q]
}

/** out は矢印が出る端か。 */
type Port = End & { id: string; other: Box; out: boolean }
type Wire = { start: Port; end: Port }

const portKey = (port: Port) => `${port.id}\n${port.side}`

/** 同じ箱の同じ辺の端を出る端と入る端に分けて束ね、束ごとに1点へ集める。辺に束が2つ以上あれば相手の位置の順に辺を等分した位置へ並べる。箱と辺ごとの端の一覧と、2本以上の端を集めた束を返す。 */
function gather(wires: Wire[], ends: Map<string, Box>): { groups: Map<string, Port[]>; bundles: Port[][] } {
  const groups = new Map<string, Port[]>()
  for (const wire of wires) {
    for (const end of [wire.start, wire.end]) groups.set(portKey(end), [...(groups.get(portKey(end)) ?? []), end])
  }
  const bundles: Port[][] = []
  for (const group of groups.values()) {
    if (group.length < 2) continue
    const box = ends.get(group[0]?.id ?? '') as Box
    const vertical = isVertical(group[0]?.side ?? 'top')
    const along = (unit: Port[]) => unit.reduce((sum, port) => sum + (vertical ? center(port.other).x : center(port.other).y), 0) / unit.length
    const units = [...new Set(group.map(port => port.out))].map(out => group.filter(port => port.out === out)).sort((m, n) => along(m) - along(n))
    units.forEach((unit, k) => {
      if (unit.length > 1) bundles.push(unit)
      if (vertical) {
        const x = Math.round(box.x + (box.w * (k + 1)) / (units.length + 1))
        const y = Math.min(...unit.map(port => port.point.y))
        for (const port of unit) port.point = { x, y }
        return
      }
      const y = Math.round(box.y + (box.h * (k + 1)) / (units.length + 1))
      for (const port of unit) port.point = { ...port.point, y }
    })
  }
  return { groups, bundles }
}

/** 向かい合う辺の両端が両方の箱の幅（高さ）に収まる位置でずれていれば、同じ辺の他の線に近づかない限り直線にする。片方が束の端なら束の位置へ、どちらも束でなければ間へそろえる。 */
function straighten(wire: Wire, ends: Map<string, Box>, groups: Map<string, Port[]>, bundled: Set<Port>): void {
  const { start, end } = wire
  if (isVertical(start.side) !== isVertical(end.side) || SIGN[start.side] === SIGN[end.side]) return
  const b = isVertical(start.side) ? 'x' : 'y'
  if (start.point[b] === end.point[b] || (bundled.has(start) && bundled.has(end))) return
  const anchor = [start, end].find(port => bundled.has(port))
  const moving = [start, end].filter(port => port !== anchor)
  const mid = anchor === undefined ? Math.round((start.point[b] + end.point[b]) / 2) : anchor.point[b]
  const within = (box: Box) => (b === 'x' ? mid > box.x && mid < box.x + box.w : mid > box.y && mid < box.y + box.h)
  if (!within(ends.get(start.id) as Box) || !within(ends.get(end.id) as Box)) return
  const crowded = (port: Port) => (groups.get(portKey(port)) ?? []).some(other => other !== port && Math.abs(other.point[b] - mid) < PORT_GAP)
  if (moving.some(crowded)) return
  for (const port of moving) port.point = { ...port.point, [b]: mid }
}

/** 向かい合う辺を前へ進んで結ぶ線か（直線か Z 字になる）。 */
function isFacing({ start, end }: Wire): boolean {
  if (isVertical(start.side) !== isVertical(end.side) || SIGN[start.side] === SIGN[end.side]) return false
  const a = isVertical(start.side) ? 'y' : 'x'
  return (end.point[a] - start.point[a]) * SIGN[start.side] > 0
}

/** 束の中の Z 字が曲がる位置を、束の端に一番近いものにそろえる。出る束にも入る束にも入る線は出る束に合わせる。 */
function bundleTurns(wires: Wire[], bundles: Port[][]): Map<Wire, number> {
  const wireOf = new Map(wires.flatMap(wire => [[wire.start, wire] as const, [wire.end, wire] as const]))
  const turns = new Map<Wire, number>()
  for (const bundle of [...bundles].sort((m, n) => Number(n[0]?.out) - Number(m[0]?.out))) {
    const facing = bundle.map(port => wireOf.get(port) as Wire).filter(isFacing)
    const first = bundle[0]
    if (facing.length === 0 || first === undefined) continue
    const a = isVertical(first.side) ? 'y' : 'x'
    const mids = facing.map(({ start, end }) => (start.point[a] + end.point[a]) / 2)
    const turn = mids.reduce((best, mid) => (Math.abs(mid - first.point[a]) < Math.abs(best - first.point[a]) ? mid : best))
    for (const wire of facing) if (!turns.has(wire)) turns.set(wire, turn)
  }
  return turns
}

/** 違う層の箱を結ぶ線が出入りする辺。層を積む向きに出て、相手の層の側から入る。同じ層・層の外の箱なら undefined。 */
function layerSides(figure: Json, fromId: string, toId: string): [Side, Side] | undefined {
  const layerOf = (id: string) => objects(figure, 'layers').findIndex(l => Array.isArray(l.nodes) && l.nodes.includes(id))
  const from = layerOf(fromId)
  const to = layerOf(toId)
  if (from === -1 || to === -1 || from === to) return undefined
  const forward = from < to
  if (figure.direction === 'right') return forward ? ['right', 'left'] : ['left', 'right']
  return forward ? ['bottom', 'top'] : ['top', 'bottom']
}

/** 4点の経路（Z 字・U 字）の中ほどの区間。区間が縦横どちらに伸びるかと、その線の位置・範囲。 */
function middleSpan(points: Point[]): { axis: 'x' | 'y'; at: number; from: number; to: number } | undefined {
  if (points.length !== 4) return undefined
  const [, m1, m2] = points as [Point, Point, Point, Point]
  if (m1.y === m2.y) return { axis: 'y', at: m1.y, from: Math.min(m1.x, m2.x), to: Math.max(m1.x, m2.x) }
  if (m1.x === m2.x) return { axis: 'x', at: m1.x, from: Math.min(m1.y, m2.y), to: Math.max(m1.y, m2.y) }
  return undefined
}

type Lane = { points: Point[]; axis: 'x' | 'y'; at: number; from: number; to: number; order: number }

/** 同じ線上で範囲が重なる中ほどの区間を、互いに重なる束ごとに集める。 */
function laneBundles(lanes: Lane[]): Lane[][] {
  const bundles: Lane[][] = []
  for (const lane of lanes) {
    const touching = bundles.filter(bundle => bundle.some(o => o.axis === lane.axis && o.at === lane.at && o.from < lane.to && lane.from < o.to))
    const merged = [...touching.flat(), lane]
    bundles.splice(0, bundles.length, ...bundles.filter(b => !touching.includes(b)), merged)
  }
  return bundles
}

const samePoint = (p: Point, q: Point) => p.x === q.x && p.y === q.y

/** 始点か終点が同じ線（束ねた矢印の幹と合流）には同じ番号を振り、それ以外には順に番号を振る。 */
function laneSlots(bundle: Lane[]): number[] {
  const slots: number[] = []
  bundle.forEach((lane, k) => {
    const partner = bundle.slice(0, k).findIndex(o => samePoint(o.points[0] as Point, lane.points[0] as Point) || samePoint(o.points[3] as Point, lane.points[3] as Point))
    slots.push(partner === -1 ? Math.max(-1, ...slots) + 1 : (slots[partner] as number))
  })
  return slots
}

/** 中ほどの区間が重なる束を元の位置を中心に等間隔へずらし、出口に近い位置から横へ進む向きの後ろの線を割り当てて束の中の交差を避ける。始点か終点が同じ線は離さない。 */
function separateLanes(paths: Point[][]): void {
  const lanes = paths.flatMap((points): Lane[] => {
    const span = middleSpan(points)
    if (span === undefined) return []
    const start = points[0] as Point
    const end = points[3] as Point
    const cross = span.axis === 'y' ? 'x' : 'y'
    return [{ points, ...span, order: -Math.sign(end[cross] - start[cross]) * start[cross] }]
  })
  for (const bundle of laneBundles(lanes)) {
    if (bundle.length < 2) continue
    bundle.sort((m, n) => m.order - n.order)
    const slots = laneSlots(bundle)
    const count = Math.max(...slots) + 1
    if (count < 2) continue
    bundle.forEach((lane, k) => {
      const forward = Math.sign((lane.points[3] as Point)[lane.axis] - (lane.points[0] as Point)[lane.axis]) || 1
      const at = lane.at + forward * ((slots[k] as number) - (count - 1) / 2) * LANE_GAP
      for (const i of [1, 2]) lane.points[i] = { ...(lane.points[i] as Point), [lane.axis]: at }
    })
  }
}

/** figure.edges と同じ並びの、各矢印の経路。 */
export function routeEdges(figure: Json, ends: Map<string, Box>): Point[][] {
  const edges = objects(figure, 'edges')
  const wires = edges.map((edge): Wire | undefined => {
    if (Array.isArray(edge.via) && edge.via.length > 0) return undefined
    const fromId = String(edge.from)
    const toId = String(edge.to)
    const from = ends.get(fromId) as Box
    const to = ends.get(toId) as Box
    const [start, , end] = defaultEnds(from, to)
    const [layerFrom, layerTo] = layerSides(figure, fromId, toId) ?? []
    const fromSide = (edge.fromSide as Side | undefined) ?? layerFrom
    const toSide = (edge.toSide as Side | undefined) ?? layerTo
    if (fromSide === undefined && toSide === undefined) return { start: { ...start, id: fromId, other: to, out: true }, end: { ...end, id: toId, other: from, out: false } }
    const fs = fromSide ?? facingSide(from, to)
    const ts = toSide ?? facingSide(to, from)
    return { start: { side: fs, point: sidePoint(from, fs, to), id: fromId, other: to, out: true }, end: { side: ts, point: sidePoint(to, ts, from), id: toId, other: from, out: false } }
  })
  const routed = wires.filter((w): w is Wire => w !== undefined)
  const { groups, bundles } = gather(routed, ends)
  const bundled = new Set(bundles.flat())
  routed.forEach(w => straighten(w, ends, groups, bundled))
  const turns = bundleTurns(routed, bundles)
  const connected = wires.map(wire => (wire === undefined ? undefined : connect(wire.start.point, wire.start.side, wire.end.point, wire.end.side, turns.get(wire))))
  separateLanes(connected.filter((points): points is Point[] => points !== undefined))
  return edges.map((edge, i) => {
    const points = connected[i]
    if (points !== undefined) return pullBack(points)
    const via = (edge.via as [number, number][]).map(([x, y]) => ({ x, y }))
    return route(ends.get(String(edge.from)) as Box, ends.get(String(edge.to)) as Box, via)
  })
}

/** 一番長い区間の中ほどに置くラベルの位置。横の区間なら上、縦の区間なら右に置く。 */
export function labelSpot(points: Point[]): { x: number; y: number; anchor: string } {
  let best = { a: points[0] as Point, b: points[1] as Point, length: -1 }
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1] as Point
    const b = points[i] as Point
    const length = Math.abs(b.x - a.x) + Math.abs(b.y - a.y)
    if (length > best.length) best = { a, b, length }
  }
  const mid = { x: (best.a.x + best.b.x) / 2, y: (best.a.y + best.b.y) / 2 }
  return best.a.y === best.b.y ? { x: mid.x, y: mid.y - 8, anchor: 'middle' } : { x: mid.x + 8, y: mid.y + 4, anchor: 'start' }
}

/** 文字の左端。anchor が middle なら中央、end なら右端が x に来る。 */
function textBox(x: number, y: number, text: string, size: number, anchor: string): Box {
  const w = textWidth(text, size)
  const left = anchor === 'middle' ? x - w / 2 : anchor === 'end' ? x - w : x
  return { x: left, y: y - size, w, h: size * 1.3 }
}

/** width・height を省いた図の viewBox。中身（箱・囲み・層・矢印とその文字・自由な文字・区切り線）の外周に余白を足す。 */
export function fitViewBox(figure: Json, layout: Layout, paths: Point[][]): [number, number, number, number] {
  const zones = objects(figure, 'zones').map((zone, i) => {
    const box = layout.zones[i] as Box
    const isPanel = zone.kind === 'panel' || zone.kind === 'panel-accent'
    return isPanel && zone.label !== undefined ? { ...box, y: box.y - 26, h: box.h + 26 } : box
  })
  const nodes = objects(figure, 'nodes').map(n => extentOf(n, layout.nodes.get(String(n.id)) as Box))
  const edges = objects(figure, 'edges').flatMap((edge, i) => {
    const points = paths[i] ?? []
    const line = union(points.map(p => ({ ...p, w: 0, h: 0 })))
    if (edge.label === undefined) return line === undefined ? [] : [line]
    const spot = labelSpot(points)
    return [...(line === undefined ? [] : [line]), textBox(spot.x, spot.y, String(edge.label), FONT.label, spot.anchor)]
  })
  const labels = objects(figure, 'labels').map(l => textBox(Number(l.x), Number(l.y), String(l.text), typeof l.size === 'number' ? l.size : FONT.free, typeof l.anchor === 'string' ? l.anchor : 'start'))
  const lines = objects(figure, 'lines').map(l => union([{ x: Number(l.x1), y: Number(l.y1), w: 0, h: 0 }, { x: Number(l.x2), y: Number(l.y2), w: 0, h: 0 }]) as Box)
  const all = union([...zones, ...layout.layers, ...nodes, ...edges, ...labels, ...lines]) ?? { x: 0, y: 0, w: 0, h: 0 }
  return [Math.floor(all.x - FIGURE_MARGIN), Math.floor(all.y - FIGURE_MARGIN), Math.ceil(all.w + FIGURE_MARGIN * 2), Math.ceil(all.h + FIGURE_MARGIN * 2)]
}
