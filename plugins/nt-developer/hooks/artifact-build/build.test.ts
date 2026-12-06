import type { On } from 'claude-code'
import { describe, expect, test, type Engine } from 'claude-code/testing'
import { artifactFiles, ran, stubEngine } from '../testing'
import { layoutFigure, route, routeEdges } from './layout'
import { toSymbol } from './icons'
import { extractData } from './page'

function buildEngine(on: On): Map<string, string> {
  stubEngine(on)
  const files = artifactFiles(on)
  on('tool.call', () => ({ result: '' }) as never)
  return files
}

type Built = { ok: true; html: string } | { ok: false; reason: string }

/** JSON を置いて artifact_preview で組み立て、書き出した HTML か、組み立てなかった理由を返す。 */
async function buildHtml($: Engine, files: Map<string, string>, data: unknown): Promise<Built> {
  files.set('/s/page.json', JSON.stringify(data))
  const { result } = await $.tool.call({ tool: 'mcp__nt-developer__artifact_preview', data: '/s/page.json' } as never)
  const html = files.get('/s/page.html')
  files.delete('/s/page.html')
  return html === undefined ? { ok: false, reason: String(result) } : { ok: true, html }
}

const TABLE = {
  type: 'table',
  title: '列の一覧',
  stats: [
    { value: 12, unit: '件', label: '総数' },
    { value: 3, label: '要対応', hot: true },
  ],
  columns: [
    { key: 'name', label: '列', sub: 'jp' },
    { key: 'ratio', label: '欠損', kind: 'ratio' },
    { key: 'targets', label: '表示先', kind: 'tags', emptyLabel: 'どこにも出ない' },
  ],
  filters: [{ label: '表示先なし', key: 'targets', empty: true }],
  rows: [{ group: 'users', name: 'id', jp: 'ID', ratio: 0, targets: ['一覧'] }],
}

describe('組み立て', () => {
  test('表は共通の CSS と JSON を埋めた HTML になり、埋めた JSON を取り出せる', async ($, on) => {
    const files = buildEngine(on)
    const built = await buildHtml($, files, TABLE)
    if (!built.ok) throw new Error(built.reason)
    expect(built.html.startsWith('<meta charset="utf-8">')).toBe(true)
    expect(built.html).toContain('<style data-page>\n/* common.css */\n/* table.css */\n</style>')
    expect(built.html).toContain('<h1>列の一覧</h1>')
    expect(built.html).toContain('<script data-page>\n/* common.js */\n/* table.js */\n</script>')
    expect(built.html).not.toContain('artifact-votes')
    expect(extractData(built.html)).toEqual(TABLE)
  })

  test('投票の列を付けると判定の置き場を持ち、取り出すと判定も戻る', async ($, on) => {
    const files = buildEngine(on)
    const data = { ...TABLE, vote: {}, rows: [{ ...TABLE.rows[0], id: 'users.id' }], votes: { 'users.id': 'adopt' } }
    const built = await buildHtml($, files, data)
    if (!built.ok) throw new Error(built.reason)
    expect(built.html).toContain('<script type="application/json" id="artifact-votes" data-page>{"users.id":"adopt"}</script>')
    expect(extractData(built.html)).toEqual(data)
  })

  test('型に合わない JSON は、合わない箇所を全部並べて組み立てない', async ($, on) => {
    const files = buildEngine(on)
    const built = await buildHtml($, files, { ...TABLE, title: 1, filters: [{ label: 'x', key: 'nope', value: 1 }], vote: {}, stats: [{ value: 1, label: 'a' }] })
    expect(built.ok).toBe(false)
    if (built.ok) return
    expect(built.reason).toContain('$.title: 文字列にしろ')
    expect(built.reason).toContain('$.filters[0].key: columns に無いキー "nope"')
    expect(built.reason).toContain('$.rows[0].id: 必須')
    expect(built.reason).toContain('$.stats: 2〜4件にしろ')
    expect((await buildHtml($, files, { type: 'chart' })).ok).toBe(false)
  })

  test('文章の </script> は埋めた JSON を閉じず、本文ではエスケープされる', async ($, on) => {
    const files = buildEngine(on)
    const data = { ...TABLE, title: '</script><b>x</b>' }
    const built = await buildHtml($, files, data)
    if (!built.ok) throw new Error(built.reason)
    expect(built.html).toContain('<h1>&lt;/script&gt;&lt;b&gt;x&lt;/b&gt;</h1>')
    expect(extractData(built.html)).toEqual(data)
  })

  test('読み物は使う節だけを出し、目次と本文の id をそろえる', async ($, on) => {
    const files = buildEngine(on)
    const built = await buildHtml($, files, {
      type: 'article',
      title: '提案',
      lead: '**結論**を1文で',
      conclusions: [{ title: '結論1', body: '説明' }],
      sections: [
        { kind: 'issues', title: '問題', items: [{ title: 'A', body: '`x` が遅い' }] },
        { kind: 'bars', title: '内訳', unit: '件', items: [{ label: 'a', value: 3 }, { label: 'b', value: 1, hot: true }] },
        { kind: 'compare', title: '比較', columns: ['今', '案'], items: [{ topic: '速さ', a: '遅い', b: '速い', same: false }] },
        { kind: 'open', title: '決まっていないこと', items: ['誰がやるか'] },
      ],
    })
    if (!built.ok) throw new Error(built.reason)
    expect(built.html).toContain('<a href="#s1">問題</a>')
    expect(built.html).toContain('<section id="s4">')
    expect(built.html).toContain('<strong>結論</strong>を1文で')
    expect(built.html).toContain('<code>x</code> が遅い')
    expect(built.html).toContain('data-tip="b: 1 件（25.0%）"')
    expect(built.html).toContain('<span class="badge diff">違う</span>')
    expect(built.html).not.toContain('class="routes"')
    expect(built.html).not.toContain('<details')
    expect(built.html).not.toContain('publish(')
  })

  test('構成図は箱・囲み・矢印を描き、ラベルを矢印より後に置く', async ($, on) => {
    const files = buildEngine(on)
    const built = await buildHtml($, files, {
      type: 'diagram',
      title: '移行の土台',
      figures: [
        {
          title: '何をしているか',
          width: 600,
          height: 200,
          zones: [{ kind: 'other', x: 10, y: 10, w: 580, h: 180, label: '今' }],
          nodes: [
            { id: 'a', x: 40, y: 60, label: 'Claude' },
            { id: 'b', x: 340, y: 60, label: '記録', sub: 'bash', tone: 'warn' },
          ],
          edges: [{ from: 'a', to: 'b', label: '呼ぶ' }],
        },
      ],
      cards: { items: [{ mark: 'ok', title: '書ける' }, { mark: 'todo', title: '未確認' }] },
    })
    if (!built.ok) throw new Error(built.reason)
    expect(built.html).toContain('<path data-edge="0" class="flow flow-accent" d="M200,88 L336,88" marker-end="url(#f1-accent)"/>')
    expect(built.html.indexOf('class="t-lab"')).toBeGreaterThan(built.html.indexOf('class="flow'))
    expect(built.html).toContain('<g data-node="1" data-x="340" data-y="60" data-w="160" data-h="56"><rect class="node node-warn" x="340" y="60" width="160" height="56" rx="6"/>')
    expect(built.html).toContain('<svg data-figure="0" ')
    expect(built.html).toContain('<g data-zone="0"><rect class="zone zone-other"')
    expect(built.html).toContain('<span class="lg-ok">✓ そのまま</span><span class="lg-todo">? 未確認</span>')
    expect(built.html).not.toContain('icon-sprite')
  })

  test('構成図の labels は tone が無いか plain なら tone の class を付けない', async ($, on) => {
    const files = buildEngine(on)
    const labels = [
      { x: 0, y: 10, text: '無し' },
      { x: 0, y: 30, text: '既定', tone: 'plain' },
      { x: 0, y: 50, text: '薄い', tone: 'muted' },
    ]
    const built = await buildHtml($, files, { type: 'diagram', title: 't', figures: [{ title: '図', width: 200, height: 100, nodes: [{ id: 'a', x: 100, y: 0, label: 'a' }], labels }] })
    if (!built.ok) throw new Error(built.reason)
    expect(built.html).toContain('<text class="t-free" x="0" y="10" text-anchor="start">無し</text>')
    expect(built.html).toContain('<text class="t-free" x="0" y="30" text-anchor="start">既定</text>')
    expect(built.html).toContain('<text class="t-free tone-muted" x="0" y="50" text-anchor="start">薄い</text>')
  })

  test('構成図の文章の節は図より上に出し、節の見た目を読み込む。節が無ければ読み込まない', async ($, on) => {
    const files = buildEngine(on)
    const figures = [{ title: '図', width: 200, height: 100, nodes: [{ id: 'a', x: 0, y: 0, label: 'a' }] }]
    const built = await buildHtml($, files, {
      type: 'diagram',
      title: 't',
      sections: [
        { kind: 'text', title: 'とは', items: ['**段落**', { title: '小見出し', body: '本文' }] },
        { kind: 'issues', title: '解決できること', items: [{ title: 'A', body: 'B' }] },
      ],
      figures,
    })
    if (!built.ok) throw new Error(built.reason)
    expect(built.html.indexOf('<section id="s2">')).toBeGreaterThan(built.html.indexOf('<section id="s1">'))
    expect(built.html.indexOf('<svg')).toBeGreaterThan(built.html.indexOf('<section id="s2">'))
    expect(built.html).toContain('<section id="s1" class="prose">')
    expect(built.html).toContain('<p class="para"><strong>段落</strong></p><h3 class="para-title">小見出し</h3><p class="para">本文</p>')
    expect(built.html).toContain('style="min-width: 200px; max-width: 220px"')
    expect(built.html).toContain('/* common.css */\n/* sections.css */\n/* diagram.css */')
    const plain = await buildHtml($, files, { type: 'diagram', title: 't', figures })
    expect(plain.ok ? plain.html : '').not.toContain('sections.css')
  })

  test('sectionsBelow を付けた構成図は文章の節を図のすぐ後、カードより上に出す', async ($, on) => {
    const files = buildEngine(on)
    const built = await buildHtml($, files, {
      type: 'diagram',
      title: 't',
      sectionsBelow: true,
      sections: [{ kind: 'text', title: '補足', items: ['段落'], fold: true }],
      figures: [{ title: '図', width: 200, height: 100, nodes: [{ id: 'a', x: 0, y: 0, label: 'a' }] }],
      cards: { items: [{ mark: 'ok', title: 'c' }] },
    })
    if (!built.ok) throw new Error(built.reason)
    expect(built.html.indexOf('<section id="s1"')).toBeGreaterThan(built.html.indexOf('<svg'))
    expect(built.html.indexOf('class="tiles"')).toBeGreaterThan(built.html.indexOf('<section id="s1"'))
  })

  test('アイコンの箱を下から出る縦の矢印は、名前の下端（sub があればその下端）から出る', async ($, on) => {
    const files = buildEngine(on)
    on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/h' : undefined }))
    on('fs.exists', async ($, e, next) => (e.path.endsWith('/.ready') ? { value: true } : next(e)))
    on('process.run', () => ran('/h/Arch_Foo_64.svg\n'))
    files.set('/h/Arch_Foo_64.svg', '<svg viewBox="0 0 64 64"><path d="M0,0"/></svg>')
    const nodes = [
      { id: 'a', x: 100, y: 0, label: 'a', icon: 'Foo' },
      { id: 'b', x: 100, y: 200, label: 'b', sub: 's', icon: 'Foo' },
      { id: 'c', x: 100, y: 400, label: 'c', icon: 'Foo' },
    ]
    const edges = [
      { from: 'a', to: 'b' },
      { from: 'b', to: 'c' },
    ]
    const built = await buildHtml($, files, { type: 'diagram', title: 't', figures: [{ title: '図', width: 300, height: 500, nodes, edges }] })
    if (!built.ok) throw new Error(built.reason)
    expect(built.html).toContain('d="M128,88 L128,196"')
    expect(built.html).toContain('d="M128,304 L128,396"')
    expect(built.html).toContain('<g data-node="1" data-x="100" data-y="200" data-w="56" data-h="56" data-foot="48">')
  })

  test('枠線がアイコンと名前の範囲をまたぐ囲みだけ、その範囲を mask で抜く', async ($, on) => {
    const files = buildEngine(on)
    on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/h' : undefined }))
    on('fs.exists', async ($, e, next) => (e.path.endsWith('/.ready') ? { value: true } : next(e)))
    on('process.run', () => ran('/h/Arch_Foo_64.svg\n'))
    files.set('/h/Arch_Foo_64.svg', '<svg viewBox="0 0 64 64"><path d="M0,0"/></svg>')
    const zones = [
      { kind: 'az', x: 0, y: 0, w: 200, h: 300 },
      { kind: 'other', x: 100, y: 50, w: 200, h: 200 },
    ]
    const nodes = [{ id: 'a', x: 172, y: 100, label: 'a', icon: 'Foo' }]
    const built = await buildHtml($, files, { type: 'diagram', title: 't', figures: [{ title: '図', width: 400, height: 400, zones, nodes }] })
    if (!built.ok) throw new Error(built.reason)
    expect(built.html).toContain('<mask id="f1-zone0"><rect x="0" y="0" width="400" height="400" fill="#fff"/><rect x="172" y="100" width="56" height="88"/></mask>')
    expect(built.html).toContain('<rect class="zone zone-az" x="0" y="0" width="200" height="300" rx="8" mask="url(#f1-zone0)"/>')
    expect(built.html).toContain('<rect class="zone zone-other" x="100" y="50" width="200" height="200" rx="10"/>')
    expect(built.html).not.toContain('f1-zone1')
  })

  test('配布元つきの icon はその配布元のキャッシュから引き、ファイル名そのままで探す', async ($, on) => {
    const files = buildEngine(on)
    on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/h' : undefined }))
    on('fs.exists', async ($, e, next) => (e.path.endsWith('/.ready') ? { value: true } : next(e)))
    const found: string[] = []
    on('process.run', ($, e) => {
      found.push(e.argv[1] ?? '')
      return ran(e.argv[1] === '/h/.cache/nt-developer/icons/octicons' ? '/h/o/workflow-24.svg\n' : '/h/Arch_Foo_64.svg\n')
    })
    files.set('/h/o/workflow-24.svg', '<svg viewBox="0 0 24 24"><path d="M0,0"/></svg>')
    files.set('/h/Arch_Foo_64.svg', '<svg viewBox="0 0 64 64"><path d="M0,0"/></svg>')
    const nodes = [
      { id: 'a', x: 0, y: 0, label: 'Actions', icon: 'octicons/workflow-24' },
      { id: 'b', x: 200, y: 0, label: 'Foo', icon: 'Foo' },
    ]
    const built = await buildHtml($, files, { type: 'diagram', title: 't', figures: [{ title: '図', width: 300, height: 100, nodes }] })
    if (!built.ok) throw new Error(built.reason)
    expect(built.html).toContain('<symbol id="ic-octicons-workflow-24" viewBox="0 0 24 24">')
    expect(built.html).toContain('<use href="#ic-octicons-workflow-24"')
    expect(built.html).toContain('<symbol id="ic-Foo" viewBox="0 0 64 64">')
    expect(found).toEqual(['/h/.cache/nt-developer/icons/octicons', '/h/.cache/nt-developer/aws-icons'])
  })

  test('初回はページから拾った URL・決まった URL を取り、ZIP は展開し、SVG は保存名を付けて置く', async ($, on) => {
    const files = buildEngine(on)
    on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/h' : undefined }))
    on('fs.exists', ($, e) => ({ value: files.has(e.path) }))
    const fetched: string[] = []
    const svg = '<svg viewBox="0 0 10 10"><path d="M0,0"/></svg>'
    on('process.run', ($, e) => {
      const [cmd, ...args] = e.argv
      if (cmd === 'curl' && !args.includes('-o')) {
        if (args.at(-1) === 'https://vercel.com/geist/brands') return ran('<a href="/geist/brands/assets/vercel-symbol-black.svg">')
        return ran('<img src="https://a.slack-edge.com/abc/marketing/img/nav/logo.svg">')
      }
      if (cmd === 'curl') {
        const file = args[args.indexOf('-o') + 1] ?? ''
        fetched.push(`${args.at(-1)} -> ${file}`)
        if (file.endsWith('.svg')) files.set(file, svg)
        return ran()
      }
      if (cmd === 'unzip') files.set(`${args.at(-1)}/Unique Icons/SVG/CloudRun.svg`, svg)
      if (cmd === 'find') return ran(`${[...files.keys()].filter(p => p.startsWith(`${args[0]}/`) && p.endsWith('.svg')).join('\n')}\n`)
      return ran()
    })
    const nodes = [
      { id: 'a', x: 0, y: 0, label: 'Vercel', icon: 'vercel/vercel-symbol-black' },
      { id: 'b', x: 200, y: 0, label: 'Slack', icon: 'slack/Slack' },
      { id: 'c', x: 400, y: 0, label: 'Cloud Run', icon: 'google-cloud/CloudRun' },
    ]
    const built = await buildHtml($, files, { type: 'diagram', title: 't', figures: [{ title: '図', width: 600, height: 100, nodes }] })
    if (!built.ok) throw new Error(built.reason)
    const cache = '/h/.cache/nt-developer/icons'
    expect(fetched).toEqual([
      `https://vercel.com/geist/brands/assets/vercel-symbol-black.svg -> ${cache}/vercel/vercel-symbol-black.svg`,
      `https://a.slack-edge.com/abc/marketing/img/nav/logo.svg -> ${cache}/slack/Slack.svg`,
      `https://services.google.com/fh/files/misc/core-products-icons.zip -> ${cache}/google-cloud/package-0.zip`,
      `https://services.google.com/fh/files/misc/category-icons.zip -> ${cache}/google-cloud/package-1.zip`,
      `https://services.google.com/fh/files/misc/google-cloud-legacy-icons.zip -> ${cache}/google-cloud/package-2.zip`,
    ])
    for (const vendor of ['vercel', 'slack', 'google-cloud']) expect(files.has(`${cache}/${vendor}/.ready`)).toBe(true)
    for (const id of ['ic-vercel-vercel-symbol-black', 'ic-slack-Slack', 'ic-google-cloud-CloudRun']) expect(built.html).toContain(`<symbol id="${id}"`)
  })

  test('知らない配布元の icon は配布元の一覧を添えて組み立てない', async ($, on) => {
    const files = buildEngine(on)
    const nodes = [{ id: 'a', x: 0, y: 0, label: 'a', icon: 'gitlab/logo' }]
    const built = await buildHtml($, files, { type: 'diagram', title: 't', figures: [{ title: '図', width: 300, height: 100, nodes }] })
    expect(built.ok).toBe(false)
    if (!built.ok) expect(built.reason).toContain('gitlab/logo（配布元は github（ロゴだけ） / octicons')
  })

  test('id を付けた枠は矢印の端に指定でき、枠の縁から出入りする。同じ辺の2本はずらして並べる', async ($, on) => {
    const files = buildEngine(on)
    const zones = [
      { id: 'net', kind: 'other', x: 0, y: 0, w: 200, h: 100, label: '内部' },
      { kind: 'other', x: 0, y: 300, w: 200, h: 100 },
    ]
    const nodes = [{ id: 'a', x: 20, y: 200, label: 'a' }]
    const edges = [
      { from: 'net', to: 'a' },
      { from: 'a', to: 'net' },
    ]
    const built = await buildHtml($, files, { type: 'diagram', title: 't', figures: [{ title: '図', width: 300, height: 500, zones, nodes, edges }] })
    if (!built.ok) throw new Error(built.reason)
    expect(built.html).toContain('<g data-zone="0" data-id="net">')
    expect(built.html).toContain('<g data-zone="1">')
    expect(built.html).toContain('d="M70,100 L70,196"')
    expect(built.html).toContain('d="M130,200 L130,104"')
  })

  test('nodes と zones で id が重なれば組み立てない', async ($, on) => {
    const files = buildEngine(on)
    const figure = { title: 'f', width: 10, height: 10, zones: [{ id: 'a', kind: 'other', x: 0, y: 0, w: 5, h: 5 }], nodes: [{ id: 'a', x: 0, y: 0, label: 'a' }] }
    const built = await buildHtml($, files, { type: 'diagram', title: 't', figures: [figure] })
    expect(built.ok ? '' : built.reason).toContain('$.figures[0].nodes[0].id: "a" が重複している')
  })

  test('囲みとその中にある箱を結ぶ矢印は組み立てない', async ($, on) => {
    const files = buildEngine(on)
    const figure = { title: 'f', width: 300, height: 300, zones: [{ id: 'net', kind: 'other', x: 0, y: 0, w: 200, h: 300 }], nodes: [{ id: 'a', x: 20, y: 100, label: 'a' }], edges: [{ from: 'net', to: 'a' }] }
    const built = await buildHtml($, files, { type: 'diagram', title: 't', figures: [figure] })
    expect(built.ok ? '' : built.reason).toContain('$.figures[0].edges[0]: 囲みとその中にあるものは矢印で結べない')
  })

  test('fold を付けた図は見出しで開閉する閉じたトグルにし、付けない図はそのまま出す', async ($, on) => {
    const files = buildEngine(on)
    const figure = { width: 200, height: 100, nodes: [{ id: 'a', x: 0, y: 0, label: 'a' }] }
    const built = await buildHtml($, files, { type: 'diagram', title: 't', figures: [{ ...figure, title: '今' }, { ...figure, title: '前', note: '補足', fold: true }] })
    if (!built.ok) throw new Error(built.reason)
    expect(built.html).toContain('<section><h2>今</h2>')
    expect(built.html).toContain('<section><details class="fold"><summary><h2>前</h2></summary><p class="intro">補足</p>')
  })

  test('fold を付けた文章の節は閉じたトグルにし、読み物の節は閉じない', async ($, on) => {
    const files = buildEngine(on)
    const section = { kind: 'text', title: '前の仕組み', kicker: 'BEFORE', items: ['段落'], fold: true }
    const figures = [{ title: '図', width: 200, height: 100, nodes: [{ id: 'a', x: 0, y: 0, label: 'a' }] }]
    const built = await buildHtml($, files, { type: 'diagram', title: 't', sections: [section], figures })
    if (!built.ok) throw new Error(built.reason)
    expect(built.html).toContain('<section id="s1" class="prose"><details class="fold"><summary><span class="kicker">BEFORE</span><h2>前の仕組み</h2></summary><p class="para">段落</p></details></section>')
    const article = await buildHtml($, files, { type: 'article', title: 't', sections: [section] })
    expect(article.ok ? article.html : '').toContain('<section id="s1" class="prose"><span class="kicker">BEFORE</span><h2>前の仕組み</h2><p class="para">段落</p></section>')
  })

  test('text の段落は文字列か { title, body } だけを受け付ける', async ($, on) => {
    const files = buildEngine(on)
    const built = await buildHtml($, files, { type: 'article', title: 't', sections: [{ kind: 'text', title: 'a', items: ['段落', 1, { title: '見出し' }] }] })
    expect(built.ok ? '' : built.reason).toContain('$.sections[0].items[1]: 文字列か { title, body } にしろ')
    expect(built.ok ? '' : built.reason).toContain('$.sections[0].items[2].body: 必須')
  })

  test('構成図の節は横棒（bars）を受け付けない', async ($, on) => {
    const files = buildEngine(on)
    const built = await buildHtml($, files, {
      type: 'diagram',
      title: 't',
      sections: [{ kind: 'bars', title: '内訳', unit: '件', items: [{ label: 'a', value: 1 }] }],
      figures: [{ title: 'f', width: 10, height: 10, nodes: [{ id: 'a', x: 0, y: 0, label: 'a' }] }],
    })
    expect(built.ok ? '' : built.reason).toContain('$.sections[0].kind: text / issues / routes / proposals / compare / open のどれかにしろ')
  })

  test('層は group の枠と名前で描き、width・height を省いた図は中身の外周に余白を足した viewBox にする', async ($, on) => {
    const files = buildEngine(on)
    const built = await buildHtml($, files, {
      type: 'diagram',
      title: 't',
      figures: [
        { title: '層', layers: [{ id: 'users', label: '利用者', nodes: ['a'] }], nodes: [{ id: 'a', label: 'a' }] },
        { title: '余白', nodes: [{ id: 'b', x: 100, y: 50, label: 'b' }] },
      ],
    })
    if (!built.ok) throw new Error(built.reason)
    expect(built.html).toContain('<g data-layer="0" data-id="users"><rect class="zone zone-group" x="0" y="0" width="208" height="120" rx="10"/><text class="t-zone lz-muted" x="14" y="22">利用者</text></g>')
    expect(built.html).toContain('<svg data-figure="1" viewBox="76 26 208 104"')
  })

  test('層・囲み・辺の書き方の誤りは組み立てない', async ($, on) => {
    const files = buildEngine(on)
    const built = await buildHtml($, files, {
      type: 'diagram',
      title: 't',
      figures: [
        {
          title: 'f',
          width: 300,
          layers: [{ label: 'L', nodes: ['a', 'z'] }],
          zones: [
            { id: 'p', kind: 'other', x: 0, nodes: ['a'] },
            { kind: 'other', nodes: ['nope'] },
          ],
          nodes: [
            { id: 'a', x: 0, label: 'a' },
            { id: 'b', x: 0, y: 0, label: 'b' },
          ],
          edges: [{ from: 'a', to: 'b', fromSide: 'top', via: [[0, 0]] }],
        },
      ],
    })
    const reason = built.ok ? '' : built.reason
    expect(reason).toContain('$.figures[0]: width と height は両方書くか両方省け')
    expect(reason).toContain('$.figures[0]: layers を使う図には width・height を書くな（層を囲む囲みが図の外に出る）')
    expect(reason).toContain('$.figures[0].layers: nodes に無い id "z"')
    expect(reason).toContain('$.figures[0].zones[0].x: nodes を書いた囲みには書くな（中身から決まる）')
    expect(reason).toContain('$.figures[0].zones[1].nodes: nodes・zones・layers のどれにも無い id "nope"')
    expect(reason).toContain('$.figures[0].nodes[0].x: 層に入れた箱には書くな（mod が並べる）')
    expect(reason).toContain('$.figures[0].edges[0]: via と fromSide・toSide は一緒に書くな')
  })

  test('層の一部の箱を囲む囲みと、飛び飛びの層を囲む囲みは組み立てない', async ($, on) => {
    const files = buildEngine(on)
    const figure = {
      title: 'f',
      layers: [
        { id: 'l1', label: '1', nodes: ['a'] },
        { id: 'l2', label: '2', nodes: ['b'] },
        { id: 'l3', label: '3', nodes: ['c'] },
      ],
      zones: [
        { kind: 'vpc', nodes: ['a'] },
        { kind: 'vpc', nodes: ['l1', 'l3'] },
      ],
      nodes: ['a', 'b', 'c'].map(id => ({ id, label: id })),
    }
    const partial = await buildHtml($, files, { type: 'diagram', title: 't', figures: [figure] })
    expect(partial.ok ? '' : partial.reason).toContain('$.figures[0].zones[0].nodes: 層に入れた箱 "a" は書けない（層の枠と重なる）。層ごと囲むなら層の id を書け')
    const gapped = await buildHtml($, files, { type: 'diagram', title: 't', figures: [{ ...figure, zones: [figure.zones[1]] }] })
    expect(gapped.ok ? '' : gapped.reason).toContain('$.figures[0].zones[0].nodes: 囲む層が飛び飛びになっている（間の層の枠と重なる）')
  })

  test('中身から決める囲み・層の枠が中に入れていない箱にかかれば組み立てない', async ($, on) => {
    const files = buildEngine(on)
    const figure = (x: number) => ({
      title: 'f',
      layers: [{ label: 'L', nodes: ['l'] }],
      zones: [{ kind: 'group', nodes: ['a'] }],
      nodes: [
        { id: 'l', label: 'l' },
        { id: 'a', x: 0, y: 300, label: 'a' },
        { id: 'b', x, y: 300, label: 'b' },
        { id: 'c', x: 100, y: 100, label: 'c' },
      ],
    })
    const crossed = await buildHtml($, files, { type: 'diagram', title: 't', figures: [figure(170)] })
    expect(crossed.ok ? '' : crossed.reason).toContain('$.figures[0].zones[0]: 枠が中に入れていない箱 "b" にかかる。箱を枠の外へ動かすか、中身に入れろ')
    expect(crossed.ok ? '' : crossed.reason).toContain('$.figures[0].layers[0]: 枠が中に入れていない箱 "c" にかかる。箱を枠の外へ動かすか、中身に入れろ')
    const apart = await buildHtml($, files, { type: 'diagram', title: 't', figures: [{ ...figure(200), nodes: figure(200).nodes.filter(n => n.id !== 'c') }] })
    expect(apart.ok ? '' : apart.reason).toBe('')
  })

  test('互いを中身にする囲みは組み立てない', async ($, on) => {
    const files = buildEngine(on)
    const zones = [
      { id: 'p', kind: 'other', nodes: ['q'] },
      { id: 'q', kind: 'other', nodes: ['p'] },
    ]
    const built = await buildHtml($, files, { type: 'diagram', title: 't', figures: [{ title: 'f', zones, nodes: [{ id: 'a', x: 0, y: 0, label: 'a' }] }] })
    expect(built.ok ? '' : built.reason).toContain('$.figures[0].zones[0].nodes: 囲みどうしが互いを中身にしている')
  })

  test('存在しない箱を指す矢印は組み立てない', async ($, on) => {
    const files = buildEngine(on)
    const built = await buildHtml($, files, { type: 'diagram', title: 't', figures: [{ title: 'f', width: 10, height: 10, nodes: [{ id: 'a', x: 0, y: 0, label: 'a' }], edges: [{ from: 'a', to: 'z' }] }] })
    expect(built.ok ? '' : built.reason).toContain('$.figures[0].edges[0].to: nodes・zones・layers のどれにも無い id "z"')
  })
})

describe('層と囲みの並べ方', () => {
  const nodes = [
    { id: 'a', label: 'a' },
    { id: 'b', label: 'b' },
    { id: 'c', label: 'c' },
  ]
  const layers = [
    { label: '利用者', nodes: ['a', 'b'] },
    { label: 'データ', nodes: ['c'] },
  ]
  const at = (layout: ReturnType<typeof layoutFigure>, id: string) => {
    const box = layout.nodes.get(id)
    return { x: box?.x, y: box?.y }
  }

  test('down は層を縦に積み、層の枠を一番長い層にそろえて箱を中央寄せで横に並べる', () => {
    const layout = layoutFigure({ nodes, layers })
    expect(layout.layers).toEqual([
      { x: 0, y: 0, w: 408, h: 120 },
      { x: 0, y: 152, w: 408, h: 120 },
    ])
    expect([at(layout, 'a'), at(layout, 'b'), at(layout, 'c')]).toEqual([
      { x: 24, y: 40 },
      { x: 224, y: 40 },
      { x: 124, y: 192 },
    ])
  })

  test('right は層を横に並べ、箱を中央寄せで縦に並べる', () => {
    const layout = layoutFigure({ direction: 'right', nodes, layers })
    expect(layout.layers).toEqual([
      { x: 0, y: 0, w: 208, h: 216 },
      { x: 240, y: 0, w: 208, h: 216 },
    ])
    expect([at(layout, 'a'), at(layout, 'b'), at(layout, 'c')]).toEqual([
      { x: 24, y: 40 },
      { x: 24, y: 136 },
      { x: 264, y: 88 },
    ])
  })

  test('層を囲む囲みがあれば、その余白の分だけ層の間を空ける', () => {
    const layout = layoutFigure({ nodes, layers: [layers[0], { ...layers[1], id: 'data' }], zones: [{ kind: 'vpc', nodes: ['data'] }] })
    expect(layout.layers[1]).toEqual({ x: 0, y: 200, w: 408, h: 120 })
    expect(layout.zones).toEqual([{ x: -24, y: 152, w: 456, h: 192 }])
  })

  test('中身から合わせる囲みは、名前が枠に収まる幅より狭くしない', () => {
    const layout = layoutFigure({ zones: [{ kind: 'vpc', label: '本番 VPC (10.0.0.0/16)', nodes: ['a'] }], nodes: [{ id: 'a', x: 0, y: 0, label: 'a' }] })
    expect(layout.zones).toEqual([{ x: -24, y: -48, w: 216, h: 128 }])
  })

  test('違う層の箱を結ぶ線は層を積む向きの辺から出入りし、同じ辺へ入る2本は合流してから1点へ入る', () => {
    const figure = { nodes, layers, edges: [{ from: 'a', to: 'c' }, { from: 'b', to: 'c' }] }
    expect(routeEdges(figure, layoutFigure(figure).ends)).toEqual([
      [{ x: 104, y: 96 }, { x: 104, y: 144 }, { x: 204, y: 144 }, { x: 204, y: 188 }],
      [{ x: 304, y: 96 }, { x: 304, y: 144 }, { x: 204, y: 144 }, { x: 204, y: 188 }],
    ])
  })

  test('nodes を書いた囲みは中身の外周に余白を足し、囲みの中の囲みから先に合わせる', () => {
    const layout = layoutFigure({
      zones: [
        { id: 'acct', kind: 'account', nodes: ['vpc'] },
        { id: 'vpc', kind: 'vpc', nodes: ['a', 'b'] },
      ],
      nodes: [
        { id: 'a', x: 0, y: 0, label: 'a' },
        { id: 'b', x: 200, y: 0, label: 'b' },
      ],
    })
    expect(layout.zones).toEqual([
      { x: -48, y: -96, w: 456, h: 200 },
      { x: -24, y: -48, w: 408, h: 128 },
    ])
  })
})

describe('辺を指定した矢印', () => {
  const ends = (boxes: Record<string, [number, number]>) => new Map(Object.entries(boxes).map(([id, [x, y]]) => [id, { x, y, w: 160, h: 56 }]))

  test('同じ辺から出る2本は辺の中点から1本の幹で出て、向かい合う辺へは同じ高さで分かれる Z 字で結ぶ', () => {
    const paths = routeEdges(
      {
        edges: [
          { from: 'a', to: 'b', fromSide: 'bottom' },
          { from: 'a', to: 'c', fromSide: 'bottom' },
        ],
      },
      ends({ a: [200, 0], b: [0, 200], c: [400, 200] }),
    )
    expect(paths).toEqual([
      [{ x: 280, y: 56 }, { x: 280, y: 128 }, { x: 80, y: 128 }, { x: 80, y: 196 }],
      [{ x: 280, y: 56 }, { x: 280, y: 128 }, { x: 480, y: 128 }, { x: 480, y: 196 }],
    ])
  })

  test('束の幹の真下にある箱へは、相手の入口を幹の位置へそろえて直線で結び、他の枝は幹に一番近い高さで分ける', () => {
    const edges = [
      { from: 'a', to: 'b', fromSide: 'bottom', toSide: 'top' },
      { from: 'a', to: 'c', fromSide: 'bottom', toSide: 'top' },
    ]
    expect(routeEdges({ edges }, ends({ a: [200, 0], b: [220, 200], c: [500, 400] }))).toEqual([
      [{ x: 280, y: 56 }, { x: 280, y: 196 }],
      [{ x: 280, y: 56 }, { x: 280, y: 128 }, { x: 580, y: 128 }, { x: 580, y: 396 }],
    ])
  })

  test('同じ辺へ入る2本は、入口に一番近い高さで合流してから1点へ入る', () => {
    const edges = [
      { from: 'a', to: 'c', fromSide: 'bottom', toSide: 'top' },
      { from: 'b', to: 'c', fromSide: 'bottom', toSide: 'top' },
    ]
    expect(routeEdges({ edges }, ends({ a: [0, 0], b: [400, 200], c: [200, 400] }))).toEqual([
      [{ x: 80, y: 56 }, { x: 80, y: 328 }, { x: 280, y: 328 }, { x: 280, y: 396 }],
      [{ x: 480, y: 256 }, { x: 480, y: 328 }, { x: 280, y: 328 }, { x: 280, y: 396 }],
    ])
  })

  test('同じ辺に出る束と入る束があれば、束どうしを相手の並びの順に辺を等分した位置へ並べる', () => {
    const edges = [
      { from: 'a', to: 'b', fromSide: 'bottom', toSide: 'top' },
      { from: 'a', to: 'c', fromSide: 'bottom', toSide: 'top' },
      { from: 'd', to: 'a', fromSide: 'top', toSide: 'bottom' },
      { from: 'e', to: 'a', fromSide: 'top', toSide: 'bottom' },
    ]
    const paths = routeEdges({ edges }, ends({ a: [400, 0], b: [0, 200], c: [200, 200], d: [600, 200], e: [800, 200] }))
    expect(paths.map(points => [points[0], points.at(-1)])).toEqual([
      [{ x: 453, y: 56 }, { x: 80, y: 196 }],
      [{ x: 453, y: 56 }, { x: 280, y: 196 }],
      [{ x: 680, y: 200 }, { x: 507, y: 60 }],
      [{ x: 880, y: 200 }, { x: 507, y: 60 }],
    ])
  })

  test('同じ向きへ分かれる束・同じ向きから合流する束は、中ほどが同じ線上で重なってもずらさない', () => {
    const edges = [
      { from: 'a', to: 'b', fromSide: 'bottom', toSide: 'top' },
      { from: 'a', to: 'c', fromSide: 'bottom', toSide: 'top' },
      { from: 'd', to: 'f', fromSide: 'bottom', toSide: 'top' },
      { from: 'e', to: 'f', fromSide: 'bottom', toSide: 'top' },
    ]
    expect(routeEdges({ edges }, ends({ a: [200, 0], b: [0, 200], c: [-200, 200], d: [600, 0], e: [800, 0], f: [1000, 200] }))).toEqual([
      [{ x: 280, y: 56 }, { x: 280, y: 128 }, { x: 80, y: 128 }, { x: 80, y: 196 }],
      [{ x: 280, y: 56 }, { x: 280, y: 128 }, { x: -120, y: 128 }, { x: -120, y: 196 }],
      [{ x: 680, y: 56 }, { x: 680, y: 128 }, { x: 1080, y: 128 }, { x: 1080, y: 196 }],
      [{ x: 880, y: 56 }, { x: 880, y: 128 }, { x: 1080, y: 128 }, { x: 1080, y: 196 }],
    ])
  })

  test('Z 字の中ほどが同じ線上で重なる2本は、出口に近い方から進む向きの後ろの線を割り当てて交差させずにずらす', () => {
    const edges = [
      { from: 'a', to: 'c', fromSide: 'bottom', toSide: 'top' },
      { from: 'b', to: 'd', fromSide: 'bottom', toSide: 'top' },
    ]
    expect(routeEdges({ edges }, ends({ a: [0, 0], b: [200, 0], c: [-300, 300], d: [-120, 300] }))).toEqual([
      [{ x: 80, y: 56 }, { x: 80, y: 174 }, { x: -220, y: 174 }, { x: -220, y: 296 }],
      [{ x: 280, y: 56 }, { x: 280, y: 182 }, { x: -40, y: 182 }, { x: -40, y: 296 }],
    ])
  })

  test('同じ向きの辺どうしは外へ回り込む U 字で結ぶ', () => {
    const paths = routeEdges({ edges: [{ from: 'a', to: 'b', fromSide: 'right', toSide: 'right' }] }, ends({ a: [0, 0], b: [0, 200] }))
    expect(paths).toEqual([[{ x: 160, y: 28 }, { x: 184, y: 28 }, { x: 184, y: 228 }, { x: 164, y: 228 }]])
  })
})

describe('矢印の経路', () => {
  const box = (x: number, y: number) => ({ x, y, w: 100, h: 40 })

  test('縦に重なる箱は縦の直線、横に重なる箱は横の直線で、終点は縁の手前で止める', () => {
    expect(route(box(0, 0), box(20, 100), [])).toEqual([
      { x: 60, y: 40 },
      { x: 60, y: 96 },
    ])
    expect(route(box(200, 0), box(0, 10), [])).toEqual([
      { x: 200, y: 25 },
      { x: 104, y: 25 },
    ])
  })

  test('どちらにも重ならなければ横に出て縦に入る L 字にし、via があればそれを通る', () => {
    expect(route(box(0, 0), box(300, 200), [])).toEqual([
      { x: 100, y: 20 },
      { x: 350, y: 20 },
      { x: 350, y: 196 },
    ])
    expect(route(box(0, 0), box(300, 200), [{ x: 50, y: 120 }, { x: 350, y: 120 }])).toEqual([
      { x: 50, y: 40 },
      { x: 50, y: 120 },
      { x: 350, y: 120 },
      { x: 350, y: 196 },
    ])
  })
})

describe('アイコンの箱の矢印', () => {
  const icon = (x: number, y: number, foot: number) => ({ x, y, w: 56, h: 56, foot })

  test('下の縁から出入りする矢印は名前の下端から出入りし、名前の下に隙間が無ければアイコンの下端から出る。上の縁と横の縁は変えない', () => {
    expect(route(icon(100, 40, 48), icon(100, 240, 32), [])).toEqual([
      { x: 128, y: 144 },
      { x: 128, y: 236 },
    ])
    expect(route(icon(100, 240, 32), icon(100, 40, 48), [])).toEqual([
      { x: 128, y: 240 },
      { x: 128, y: 148 },
    ])
    expect(route(icon(100, 0, 48), icon(100, 100, 32), [])).toEqual([
      { x: 128, y: 56 },
      { x: 128, y: 96 },
    ])
    expect(route(icon(0, 0, 48), icon(300, 200, 32), [])).toEqual([
      { x: 56, y: 28 },
      { x: 328, y: 28 },
      { x: 328, y: 196 },
    ])
  })
})

describe('公式アイコンの symbol', () => {
  test('中の id とその参照に symbol の id を前置きし、title を落とし、path と fill は変えない', () => {
    const svg =
      '<?xml version="1.0"?><svg width="80px" height="80px" viewBox="0 0 80 80"><title>Arch</title><defs><linearGradient id="g1"/></defs><g id="Icon/64"><rect fill="url(#g1)"/><use xlink:href="#p1"/><path id="p1" d="M0,0 L1,1" fill="#ED7100"/></g></svg>'
    expect(toSymbol(svg, 'ic-x')).toBe(
      '<symbol id="ic-x" viewBox="0 0 80 80"><defs><linearGradient id="ic-x-g1"/></defs><g id="ic-x-Icon/64"><rect fill="url(#ic-x-g1)"/><use xlink:href="#ic-x-p1"/><path id="ic-x-p1" d="M0,0 L1,1" fill="#ED7100"/></g></symbol>',
    )
  })
})
