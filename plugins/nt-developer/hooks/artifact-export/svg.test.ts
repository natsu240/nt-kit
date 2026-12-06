import { describe, expect, test } from 'claude-code/testing'
import { buildStandaloneSvg, collectSvgCandidates, findElements, toXmlEntities } from './svg'

const FIXTURE = `<!-- frame-runtime -->
<style>body{margin:0}img{max-width:100%}</style>
<html>
<head>
<link rel="stylesheet" href="https://fonts.example/a.css">
<style>
:root{--bg:#fff}
table{border-collapse:collapse}
.page{padding:8px}
svg .zone-vpc{fill:#eef;stroke:#99c}
svg .icon-box{fill:none}
svg #fake-id{fill:red}
@media (prefers-color-scheme: dark){svg .zone-vpc{fill:#223}.page{padding:0}}
@font-face{font-family:"X";src:url(x.woff)}
</style>
<script>
const css = "svg .zone-vpc{fill:red}";
</script>
</head>
<body>
<svg class="icon-sprite-no-viewbox">
  <symbol id="ic-orphan"><circle r="1"/></symbol>
</svg>
<svg viewBox="0 0 10 10" class="icon-sprite-defs-only">
  <symbol id="ic-server"><rect id="inner-rect" width="10" height="10"/></symbol>
  <symbol id="ic-unused"><circle r="5"/></symbol>
</svg>
<h2>構成図A</h2>
<figure>
<svg viewBox="0 0 100 100">
  <rect class="zone-vpc" x="0" y="0" width="100" height="100"/>
  <rect class="deco" data-id="fake-id" x="0" y="0" width="1" height="1"/>
  <use href="#ic-server" class="icon-box" x="10" y="10"/>
  <text x="5" y="5">&nbsp;サーバー&nbsp;</text>
</svg>
<figcaption>構成図Aの説明</figcaption>
</figure>
</body>
</html>`

describe('図の一覧', () => {
  test('viewBox の無い svg と定義置き場を飛ばし、見出しとキャプションを添える', () => {
    const { figures, skipped } = collectSvgCandidates(FIXTURE)
    expect(figures).toHaveLength(1)
    expect(figures[0]).toMatchObject({ index: 0, heading: '構成図A', caption: '構成図Aの説明', viewBox: '0 0 100 100', width: 100, height: 100, referenced_ids: ['ic-server'] })
    expect(skipped.map(s => s.reason)).toEqual(['viewBox が無い', '定義置き場（描画要素が <symbol> の外に無い）'])
  })

  test('入れ子の同名タグは外側だけを返す', () => {
    expect(findElements('<g><g></g></g><g></g>', 'g')).toEqual([
      [0, 14],
      [14, 21],
    ])
  })
})

describe('単独の SVG', () => {
  const html = FIXTURE
  const [start, end] = findElements(html, 'svg')[2] ?? [0, 0]
  const { svg, report } = buildStandaloneSvg(html, html.slice(start, end), '')

  test('使っている CSS と参照先の定義だけを持ち込む', () => {
    expect(svg).toContain('svg .zone-vpc {fill:#eef;stroke:#99c}')
    expect(svg).toContain('svg .icon-box {fill:none}')
    expect(svg).toContain('@import url("https://fonts.example/a.css");')
    expect(svg).toContain('@font-face {font-family:"X";src:url(x.woff)}')
    expect(svg).toContain('@media (prefers-color-scheme: dark) {\nsvg .zone-vpc {fill:#223}\n}')
    expect(svg).not.toContain('.page')
    expect(svg).not.toContain('#fake-id')
    expect(svg).not.toContain('fill:red}')
    expect(svg).toContain('<symbol id="ic-server">')
    expect(svg).not.toContain('ic-unused')
    expect(report).toMatchObject({ width: 100, height: 100, embedded_definitions: 1, unresolved_ids: [] })
  })

  test('開始タグに名前空間と寸法を足し、HTML の実体参照を数値に直す', () => {
    expect(svg.startsWith('<svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg" width="100" height="100">')).toBe(true)
    expect(svg).toContain('&#160;サーバー&#160;')
    expect(toXmlEntities('a & b &amp; &copy; &unknown;')).toBe('a &amp; b &amp; &#169; &unknown;')
  })

  test('背景の色を渡すと全面に塗る', () => {
    expect(buildStandaloneSvg(html, html.slice(start, end), '#fff').svg).toContain('<rect x="0" y="0" width="100" height="100" fill="#fff"/>')
  })
})
