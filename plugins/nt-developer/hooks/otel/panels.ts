import type { EngineInterface } from 'claude-code'
import { esRequest, type Period } from './es'

type Target = { queryType?: string; query?: string; panelId?: number; datasource?: { uid?: string } }
type Panel = { id: number; title: string; type: string; targets?: Target[]; transformations?: unknown }

const DASHBOARD_PATH = '.claude/otel/grafana/provisioning/dashboards/otel.json'
const DASHBOARD_DATASOURCE = '-- Dashboard --'
const FROM_MACRO = '${__from:date:iso}'
const TO_MACRO = '${__to:date:iso}'
const JST_OFFSET_MS = 9 * 3600_000
const DAY_MS = 86_400_000
/** ダッシュボードの既定の期間（now-6d/d 〜 now/d）の日数。 */
const DEFAULT_DAYS = 7

/** ダッシュボードの既定の期間を、JST の日の切れ目で ISO 8601 にする。 */
function defaultPeriod(now: number): { from: string; to: string } {
  const todayStart = Math.floor((now + JST_OFFSET_MS) / DAY_MS) * DAY_MS - JST_OFFSET_MS
  return { from: new Date(todayStart - (DEFAULT_DAYS - 1) * DAY_MS).toISOString(), to: new Date(todayStart + DAY_MS).toISOString() }
}

/** ES|QL の応答を、1行目に列名を置いたタブ区切りにする。 */
function table(response: Record<string, unknown>): string {
  const columns = (response.columns as { name: string }[] | undefined) ?? []
  const values = (response.values as unknown[][] | undefined) ?? []
  const cell = (v: unknown) => (v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v))
  return [columns.map(c => c.name).join('\t'), ...values.map(row => row.map(cell).join('\t'))].join('\n')
}

async function loadPanels($: EngineInterface): Promise<Panel[] | string> {
  const path = `${(await $.env.get('HOME')) ?? ''}/${DASHBOARD_PATH}`
  const text = await $.fs.read(path).catch(() => undefined)
  if (text === undefined) return `ダッシュボード（${path}）が無い。/setup otel（nt-setup）で入れろ`
  return ((JSON.parse(text) as { panels?: Panel[] }).panels ?? []).filter(p => p.type !== 'row')
}

/** ダッシュボードのパネルの ES|QL を、期間のマクロを置き換えて実行し、Grafana の変換を添える。別のパネルの結果を使うパネルは元のパネルを実行する。 */
export async function runPanel($: EngineInterface, title: string, period: Period): Promise<string> {
  const panels = await loadPanels($)
  if (typeof panels === 'string') return panels
  const list = () => `ダッシュボードの ES|QL のパネル: ${panels.filter(p => p.targets?.[0]?.queryType === 'esql' || p.targets?.[0]?.datasource?.uid === DASHBOARD_DATASOURCE).map(p => p.title).join(' / ')}`
  const panel = panels.find(p => p.title === title)
  if (panel === undefined) return `パネル「${title}」は無い。${list()}`
  const target = panel.targets?.[0]
  const source = target?.datasource?.uid === DASHBOARD_DATASOURCE ? panels.find(p => p.id === target.panelId) : panel
  const query = source?.targets?.[0]
  if (source === undefined || query?.queryType !== 'esql' || query.query === undefined) return `パネル「${title}」は ES|QL で集計していない。${list()}`

  const range = { ...defaultPeriod(await $.clock.now()), ...Object.fromEntries(Object.entries(period).filter(([, v]) => v !== undefined)) }
  const esql = query.query.replaceAll(FROM_MACRO, new Date(range.from).toISOString()).replaceAll(TO_MACRO, new Date(range.to).toISOString())
  const result = table(await esRequest($, '/_query?format=json', { query: esql }))
  const header = `パネル「${title}」（${periodNote(query.query, range)}）`
  const via = source === panel ? '' : `パネル「${source.title}」の結果に`
  const transformations = [...((source.transformations as unknown[] | undefined) ?? []), ...(source === panel ? [] : ((panel.transformations as unknown[] | undefined) ?? []))]
  if (via === '' && transformations.length === 0) return `${header}\n${result}`
  return `${header}は、${via}次の Grafana の変換を順に当てて表示している。\n変換: ${JSON.stringify(transformations)}\n${result}`
}

/** クエリが期間のどちらの端を受けるかで、実際に使った期間を書く。受けない端はクエリが NOW() 等から自分で決めている。 */
function periodNote(esql: string, range: { from: string; to: string }): string {
  const hasFrom = esql.includes(FROM_MACRO)
  const hasTo = esql.includes(TO_MACRO)
  if (!hasFrom && !hasTo) return '期間はクエリに固定。from / to は効かない'
  return `期間 ${hasFrom ? range.from : '（クエリが決める）'} 〜 ${hasTo ? range.to : '（クエリが決める）'}`
}
