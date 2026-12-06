import type { EngineInterface } from 'claude-code'
import { run } from '../shell/process'

/** 囲みの種類から、公式のグループアイコンのファイル名（拡張子と大きさを除く）。 */
export const GROUP_ICONS = {
  account: 'AWS-Account',
  cloud: 'AWS-Cloud',
  region: 'Region',
  vpc: 'Virtual-private-cloud-VPC',
  public: 'Public-subnet',
  private: 'Private-subnet',
} as const

/** 配布物の取得先。`page` を読んで `pattern` に当たる URL を全部取るか、`urls` をそのまま取る。`as` は SVG を1つ取るときの保存名。 */
type Source = { dir: string; page?: string; pattern?: RegExp; urls?: readonly string[]; as?: string }

const AWS: Source = { dir: 'aws-icons', page: 'https://aws.amazon.com/architecture/icons/', pattern: /https:\/\/[^"'\s]*\/Icon-package_[^"'\s]*\.zip/g }

/** `<配布元>/<ファイル名>` で指定できる AWS 以外の配布元。 */
export const VENDORS: Record<string, Source> = {
  github: { dir: 'icons/github', urls: ['https://brand.github.com/GitHub_Logos.zip'] },
  octicons: { dir: 'icons/octicons', urls: ['https://github.com/primer/octicons/archive/refs/heads/main.zip'] },
  discord: { dir: 'icons/discord', page: 'https://discord.com/branding', pattern: /https:\/\/cdn\.discordapp\.com\/assets\/content\/[0-9a-f]+\.zip/g },
  vercel: { dir: 'icons/vercel', page: 'https://vercel.com/geist/brands', pattern: /\/geist\/brands\/assets\/[\w-]+\.svg/g },
  supabase: { dir: 'icons/supabase', urls: ['https://supabase.com/brand-assets.zip'] },
  'google-cloud': {
    dir: 'icons/google-cloud',
    urls: ['core-products-icons', 'category-icons', 'google-cloud-legacy-icons'].map(n => `https://services.google.com/fh/files/misc/${n}.zip`),
  },
  slack: { dir: 'icons/slack', page: 'https://slack.com/media-kit', pattern: /https:\/\/a\.slack-edge\.com\/[^"'\s]*\/marketing\/img\/nav\/logo\.svg/g, as: 'Slack' },
  cloudflare: { dir: 'icons/cloudflare', urls: ['https://www.cloudflare.com/logo.svg'], as: 'Cloudflare' },
}

/** 配布元ごとに、名前だけでは決められない配布物の名前。見つからないときの返答に添える。 */
const VENDOR_HINTS: Record<string, string> = {
  github: 'ロゴだけ',
  octicons: 'GitHub Actions は workflow-24、Dependabot は dependabot-24',
  slack: 'Slack だけ',
  cloudflare: 'Cloudflare だけ',
}

const vendorList = () => Object.keys(VENDORS).map(v => (VENDOR_HINTS[v] === undefined ? v : `${v}（${VENDOR_HINTS[v]}）`)).join(' / ')

export type IconSet = { symbols: string; ids: Map<string, string> }

async function sourceUrls($: EngineInterface, source: Source): Promise<string[]> {
  if (source.page === undefined || source.pattern === undefined) return [...(source.urls ?? [])]
  const page = await run($, ['curl', '-sfL', source.page])
  const urls = [...new Set(page.stdout.match(source.pattern) ?? [])].map(u => new URL(u, source.page).href)
  if (urls.length === 0) throw new Error(`${source.page} に配布物の URL が見つからない`)
  return urls
}

/** 配布物を初回だけ取得して ZIP は展開し、置いたフォルダを返す。取得できなければ理由を投げる。 */
async function ensurePackage($: EngineInterface, source: Source): Promise<string> {
  const dir = `${(await $.env.get('HOME')) ?? ''}/.cache/nt-developer/${source.dir}`
  if (await $.fs.exists(`${dir}/.ready`)) return dir
  const urls = await sourceUrls($, source)
  await run($, ['mkdir', '-p', dir])
  for (const [i, url] of urls.entries()) {
    const isZip = new URL(url).pathname.endsWith('.zip')
    const file = isZip ? `${dir}/package-${i}.zip` : `${dir}/${source.as ?? url.slice(url.lastIndexOf('/') + 1, -'.svg'.length)}.svg`
    const fetched = await run($, ['curl', '-sfL', '-o', file, url], { timeoutMs: 300_000 })
    if (!fetched.ok) throw new Error(`${url} を取得できなかった: ${fetched.stderr.trim()}`)
    if (!isZip) continue
    const unzipped = await run($, ['unzip', '-qo', file, '-x', '__MACOSX/*', '-d', dir], { timeoutMs: 300_000 })
    if (!unzipped.ok) throw new Error(`${url} を展開できなかった: ${unzipped.stderr.trim()}`)
    await run($, ['rm', '-f', file])
  }
  await $.fs.write(`${dir}/.ready`, urls.join('\n'))
  return dir
}

/** 置いたフォルダの SVG を、拡張子を除いたファイル名からパスへの表にする。 */
async function indexIcons($: EngineInterface, dir: string): Promise<Map<string, string>> {
  const found = await run($, ['find', dir, '-name', '*.svg', '-not', '-path', '*/__MACOSX/*'])
  const index = new Map<string, string>()
  for (const path of found.stdout.split('\n').filter(Boolean)) index.set(path.slice(path.lastIndexOf('/') + 1, -'.svg'.length), path)
  return index
}

/** アイコン名に当たるファイル名の候補。AWS はサービスは 64px、リソースは 48px、グループは 32px の版を使い、他の配布元はファイル名そのままだけを探す。 */
function candidates(name: string, isAws: boolean): string[] {
  return isAws ? [`Arch_${name}_64`, `Res_${name}_48`, `${name}_32`, `${name}_48`, name] : [name]
}

/** 公式の SVG を path・fill を変えずに `<symbol>` にする。ページ内で衝突しないよう、中の id とその参照に symbol の id を前置きし、title を落とす。 */
export function toSymbol(svg: string, id: string): string {
  const open = /<svg\b[^>]*>/.exec(svg)
  if (open === null) return ''
  const viewBox = /viewBox="([^"]+)"/.exec(open[0])?.[1] ?? `0 0 ${/width="(\d+)/.exec(open[0])?.[1] ?? '64'} ${/height="(\d+)/.exec(open[0])?.[1] ?? '64'}`
  const inner = svg
    .slice(open.index + open[0].length, svg.lastIndexOf('</svg>'))
    .replace(/<title>[\s\S]*?<\/title>/g, '')
    .replace(/(\sid=")([^"]*")/g, `$1${id}-$2`)
    .replace(/url\(#/g, `url(#${id}-`)
    .replace(/(href=")#/g, `$1#${id}-`)
    .trim()
  return `<symbol id="${id}" viewBox="${viewBox}">${inner}</symbol>`
}

/** アイコン名から、ページに置く `<symbol>` の id。 */
export function iconId(name: string): string {
  return `ic-${name.replace(/[^A-Za-z0-9-]/g, '-')}`
}

/** `<配布元>/<ファイル名>` を配布元とファイル名に分ける。`/` が無ければ AWS。知らない配布元なら undefined。 */
function splitName(name: string): { source: Source; file: string; isAws: boolean } | undefined {
  const slash = name.indexOf('/')
  if (slash < 0) return { source: AWS, file: name, isAws: true }
  const source = VENDORS[name.slice(0, slash)]
  return source === undefined ? undefined : { source, file: name.slice(slash + 1), isAws: false }
}

/** 名前の一覧から `<symbol>` の束を作る。見つからない名前があれば、近い名前を添えて投げる。 */
export async function loadIcons($: EngineInterface, names: readonly string[]): Promise<IconSet> {
  const ids = new Map<string, string>()
  if (names.length === 0) return { symbols: '', ids }
  const indexes = new Map<Source, Map<string, string>>()
  const symbols: string[] = []
  const missing: string[] = []
  for (const name of new Set(names)) {
    const split = splitName(name)
    if (split === undefined) {
      missing.push(`${name}（配布元は ${vendorList()} のどれか）`)
      continue
    }
    const index = indexes.get(split.source) ?? (await indexIcons($, await ensurePackage($, split.source)))
    indexes.set(split.source, index)
    const path = candidates(split.file, split.isAws).map(c => index.get(c)).find(p => p !== undefined)
    if (path === undefined) {
      const near = [...index.keys()].filter(k => k.toLowerCase().includes(split.file.toLowerCase())).slice(0, 5)
      missing.push(`${name}（近い名前: ${near.length > 0 ? near.join(', ') : 'なし'}。AWS 以外の配布元は ${vendorList()}）`)
      continue
    }
    const id = iconId(name)
    ids.set(name, id)
    symbols.push(toSymbol(await $.fs.read(path), id))
  }
  if (missing.length > 0) throw new Error(`公式のアイコンが見つからない: ${missing.join(' / ')}`)
  return { symbols: `<svg class="icon-sprite" aria-hidden="true">${symbols.join('')}</svg>`, ids }
}
