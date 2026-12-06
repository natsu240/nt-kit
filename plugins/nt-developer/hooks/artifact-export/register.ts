import type { EngineInterface, Register } from 'claude-code'
import { findChrome } from '../browser/chrome'
import { closeTab, openTab, tabsOf } from '../browser/tabs'
import { run } from '../shell/process'
import { skillGateDenial } from '../shell/skill-gate'
import { buildStandaloneSvg, collectSvgCandidates, findElements } from './svg'
import { denied } from '../otel/denials'

const EXPORT_TOOL = 'mcp__nt-developer__artifact_export'
const VERIFY_TOOL = 'mcp__nt-developer__artifact_verify'
const shortName = (full: string) => full.split('__').at(-1) ?? full

type ExportInput = { action?: 'list' | 'extract' | 'png' | 'pdf'; html?: string; index?: number; svg?: string; out?: string; scale?: number; background?: string }

export async function startArtifactExport($: EngineInterface): Promise<void> {
  await $.tool.register({
    name: shortName(EXPORT_TOOL),
    description:
      'Artifact の HTML の図を書き出す。list（html）で書き出せる図を一覧し、extract（html・index・out・background）で単独の SVG にし（XML として読めるか確かめる）、png（svg・out・scale 既定2・background）・pdf（svg・out・background）で headless の Chrome で描く。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'extract', 'png', 'pdf'] },
        html: { type: 'string', description: 'Artifact の HTML の絶対パス' },
        index: { type: 'number', description: 'list の figures[].index' },
        svg: { type: 'string', description: 'extract で書き出した SVG の絶対パス' },
        out: { type: 'string', description: '書き出す先の絶対パス' },
        scale: { type: 'number' },
        background: { type: 'string', description: '背景の色。extract は既定で透明' },
      },
    },
  })
  await $.tool.register({
    name: shortName(VERIFY_TOOL),
    description: '公開前の Artifact の図を、矢印の着地・はみ出し・重なり等で検査し、指摘を JSON で返す。html を渡せばタブを開いて検査し、閉じる。severity が error のものが0件になるまで直せ。',
    inputSchema: {
      type: 'object',
      properties: {
        html: { type: 'string', description: '組み立てた HTML の絶対パス' },
        page: { type: 'string', description: '開いてあるタブで検査するときの、browser_open が出した page' },
      },
    },
  })
}

async function readHtml($: EngineInterface, path: string | undefined): Promise<string | undefined> {
  return path === undefined ? undefined : $.fs.read(path).catch(() => undefined)
}

async function extract($: EngineInterface, input: ExportInput): Promise<string> {
  const html = await readHtml($, input.html)
  if (html === undefined || input.index === undefined || !input.out) return 'html・index・out を渡せ（html は読める絶対パス）'
  const { figures } = collectSvgCandidates(html)
  const figure = figures[input.index]
  if (figure === undefined) return `図が ${figures.length} 枚しか無いので index=${input.index} は指定できない`
  const span = findElements(html, 'svg')[figure.html_index] ?? [0, 0]
  const { svg, report } = buildStandaloneSvg(html, html.slice(span[0], span[1]), input.background ?? '')
  const document = `<?xml version="1.0" encoding="UTF-8"?>\n${svg}\n`
  const checked = await run($, ['xmllint', '--noout', '-'], { stdin: document })
  if (!checked.ok) return `組み立てた SVG が XML としてパースできない: ${checked.stderr.trim()}`
  await $.fs.write(input.out, document)
  return JSON.stringify({ path: input.out, xml_valid: true, ...report }, null, 2)
}

/** SVG の開始タグの width・height。extract が書き出した SVG は必ず持つ。 */
async function svgSize($: EngineInterface, path: string): Promise<{ text: string; width: string; height: string } | undefined> {
  const text = await $.fs.read(path).catch(() => undefined)
  const opening = text === undefined ? undefined : /<svg[^>]*>/.exec(text)?.[0]
  const width = opening === undefined ? undefined : /width="([0-9.]+)"/.exec(opening)?.[1]
  const height = opening === undefined ? undefined : /height="([0-9.]+)"/.exec(opening)?.[1]
  return text !== undefined && width !== undefined && height !== undefined ? { text, width, height } : undefined
}

/** headless の Chrome で SVG を PNG か PDF に描く。PDF は用紙が Letter に縮まないよう、@page で寸法を指定した HTML に SVG を埋め込んで印刷する。 */
async function render($: EngineInterface, input: ExportInput): Promise<string> {
  if (!input.svg || !input.out) return 'svg と out を渡せ'
  const chrome = await findChrome($)
  if (chrome === undefined) return 'headless Chrome が見つからない（Google Chrome / Chromium を確認しろ）'
  const size = await svgSize($, input.svg)
  if (size === undefined) return `SVG から width・height を読み取れない（extract の出力を渡しているか確かめろ）: ${input.svg}`
  await run($, ['mkdir', '-p', input.out.slice(0, input.out.lastIndexOf('/'))])
  const common = ['--headless', '--disable-gpu', '--no-sandbox']
  if (input.action === 'png') {
    const width = Math.max(1, Math.trunc(Number(size.width)))
    const height = Math.max(1, Math.trunc(Number(size.height)))
    const r = await run($, [chrome, ...common, `--screenshot=${input.out}`, `--window-size=${width},${height}`, `--force-device-scale-factor=${input.scale ?? 2}`, `--default-background-color=${input.background ?? 'FFFFFFFF'}`, `file://${input.svg}`], { timeoutMs: 120_000 })
    return (await $.fs.exists(input.out)) ? input.out : `PNG が生成されなかった: ${r.stderr.trim()}`
  }
  // <img> で参照せずインラインで埋め込むのは、画像として扱うと SVG の @import（フォント）が読み込まれないため。
  const wrapper = `${input.out}.print.html`
  await $.fs.write(
    wrapper,
    `<!DOCTYPE html>\n<html><head><meta charset="utf-8"><style>\n@page { size: ${size.width}px ${size.height}px; margin: 0; }\nhtml, body { margin: 0; padding: 0; background: ${input.background ?? '#ffffff'}; }\nsvg { display: block; }\n</style></head><body>\n${size.text.replace(/^<\?xml[^\n]*\n/, '')}</body></html>\n`,
  )
  const r = await run($, [chrome, ...common, `--print-to-pdf=${input.out}`, '--no-pdf-header-footer', `file://${wrapper}`], { timeoutMs: 120_000 })
  await run($, ['rm', '-f', wrapper])
  return (await $.fs.exists(input.out)) ? input.out : `PDF が生成されなかった: ${r.stderr.trim()}`
}

async function exportFigure($: EngineInterface, input: ExportInput): Promise<string> {
  if (input.action === 'list') {
    const html = await readHtml($, input.html)
    return html === undefined ? `html を読めなかった: ${input.html ?? ''}` : JSON.stringify(collectSvgCandidates(html), null, 2)
  }
  if (input.action === 'extract') return extract($, input)
  if (input.action === 'png' || input.action === 'pdf') return render($, input)
  return 'action に list・extract・png・pdf のどれかを渡せ'
}

/** 同梱の検査の関数をページで即時実行する。関数はブラウザの中で評価するので JS のファイルのまま持つ。 */
async function verify($: EngineInterface, agentId: string | undefined, input: { html?: string; page?: string }): Promise<string> {
  if (input.page) return verifyPage($, input.page)
  if (!input.html) return 'html か page を渡せ'
  const opened = await openTab($, agentId, { url: `file://${input.html}` })
  if ('error' in opened) return opened.error
  const result = await verifyPage($, opened.page)
  const tab = (await tabsOf($)).find(t => t.page === opened.page)
  if (tab !== undefined) await closeTab($, tab)

  return result
}

async function verifyPage($: EngineInterface, page: string): Promise<string> {
  const fn = await $.fs.read(`${$.plugin.root}/skills/artifact/scripts/verify-svg.js`)
  const body = fn.replace(/^(\s*\/\/[^\n]*\n)+/, '').trim().replace(/;$/, '')
  const r = await run($, ['orca', 'eval', '--expression', `(${body})()`, '--page', page, '--json'], { timeoutMs: 120_000 })
  if (!r.ok) return `検査を走らせられなかった: ${r.stderr.trim() || r.stdout.trim()}`
  return r.stdout
}

export const register: Register = on => {
  on('tool.call', { tool: /^mcp__nt-developer__artifact_(export|verify)$/ }, async ($, e) => {
    const gate = await skillGateDenial($, e.agentId, 'artifact', e.tool)
    if (gate !== undefined) return denied($, e, 'artifact-export', gate)
    if (e.tool === VERIFY_TOOL) return { result: await verify($, e.agentId, e as { html?: string; page?: string }) }
    return { result: await exportFigure($, e as unknown as ExportInput) }
  })
}
