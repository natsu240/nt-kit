import { update, type EngineInterface } from 'claude-code'
import { sha256Hex } from '../shell/hash'
import { checkArticle, renderArticle } from './article'
import { checkDiagram, iconNames, renderDiagram } from './diagram'
import { loadIcons } from './icons'
import { assemble, extractData, isObject, type Json, type Rendered } from './page'
import { checkTable, renderTable } from './table'

const BUILDS = { plugin: 'nt-developer', key: 'artifactBuilds' } as const
const ASSETS = ['common.css', 'common.js', 'table.css', 'table.js', 'article.css', 'article.js', 'diagram.css', 'sections.css'] as const

export const PAGE_TYPES = {
  table: { check: checkTable },
  article: { check: checkArticle },
  diagram: { check: checkDiagram },
} as const

type PageType = keyof typeof PAGE_TYPES

export type BuildResult = { ok: true; path: string } | { ok: false; reason: string }

async function readAssets($: EngineInterface): Promise<Record<string, string>> {
  const entries = await Promise.all(ASSETS.map(async name => [name, await $.fs.read(`${$.plugin.root}/hooks/artifact-build/assets/${name}`)] as const))
  return Object.fromEntries(entries)
}

async function render($: EngineInterface, type: PageType, data: Json): Promise<Rendered> {
  if (type === 'table') return renderTable(data)
  if (type === 'article') return renderArticle(data)
  return renderDiagram(data, await loadIcons($, iconNames(data)))
}

/** JSON の中身から HTML を組み立てる。型に合わなければ、合わない箇所を全部並べた理由を返す。 */
export async function buildHtml($: EngineInterface, data: unknown): Promise<{ ok: true; html: string } | { ok: false; reason: string }> {
  if (!isObject(data)) return { ok: false, reason: 'JSON の一番外はオブジェクトにしろ' }
  const type = data.type as PageType
  if (!(typeof type === 'string' && type in PAGE_TYPES)) return { ok: false, reason: `$.type: ${Object.keys(PAGE_TYPES).join(' / ')} のどれかにしろ` }
  const errors = PAGE_TYPES[type].check(data)
  if (errors.length > 0) return { ok: false, reason: `JSON が ${type} の型に合わない:\n${errors.map(e => `- ${e}`).join('\n')}` }
  try {
    return { ok: true, html: assemble(data, await render($, type, data), await readAssets($)) }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

/** JSON ファイルを読んで、同じフォルダの同じ名前の .html に書き出し、公開してよい HTML として指紋を記録する。 */
export async function buildFile($: EngineInterface, dataPath: string): Promise<BuildResult> {
  const text = await $.fs.read(dataPath).catch(() => undefined)
  if (text === undefined) return { ok: false, reason: `JSON を読めなかった: ${dataPath}` }
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch (error) {
    return { ok: false, reason: `JSON として読めない: ${String(error)}` }
  }
  const built = await buildHtml($, data)
  if (!built.ok) return built
  const path = dataPath.replace(/\.json$/, '') + '.html'
  await $.fs.write(path, built.html)
  const hash = await sha256Hex(built.html)
  await update($, BUILDS, (list = []) => [...list.filter(h => h !== hash), hash])
  return { ok: true, path }
}

/** 公開してよい HTML（このセッションで組み立てたまま手を加えていないもの）か。 */
export async function isBuilt($: EngineInterface, html: string): Promise<boolean> {
  const { value = [] } = await $.state.get(BUILDS)
  return value.includes(await sha256Hex(html))
}

/** 公開済みの HTML から埋めた JSON を取り出し、out に書き出す。 */
export async function extractFile($: EngineInterface, htmlPath: string, out: string): Promise<string> {
  const html = await $.fs.read(htmlPath).catch(() => undefined)
  if (html === undefined) return `HTML を読めなかった: ${htmlPath}`
  let data: Json | undefined
  try {
    data = extractData(html)
  } catch (error) {
    return `埋めた JSON が壊れている: ${String(error)}`
  }
  if (data === undefined) return `${htmlPath} には組み立てたときの JSON が埋まっていない。ページの中身を読んで JSON に書き起こせ`
  await $.fs.write(out, `${JSON.stringify(data, null, 2)}\n`)
  return `JSON を書き出した: ${out}`
}
