import type { On } from 'claude-code'
import { describe, expect, test, type Engine } from 'claude-code/testing'
import { filterTree, trimAppStateJson, trimAppStateText } from '../shell/app-state'
import { ran, stubEngine } from '../testing'

const TREE = [
  '0 標準ウインドウ Slack',
  '\t1 container',
  '\t\t2 ボタン 戻る',
  '\t\t3 テキストフィールド (settable) メッセージを送信',
  '\t\t4 アウトライン行 z-雑談, Text: z-雑談',
  '\t\t\t5 テキスト, Value: z-雑談',
  '\t\t6 テキスト, Value: 今日のリリースは15時から',
  '\t\t7 スライダ (settable) サイドバーの幅, Value: 331, Secondary Actions: increment, decrement',
  '\t\t8 ブックマーク ボタン Grafana',
  '\t\t9 見出し 年末調整',
  '\t\t10 ボタン 未読 1',
  '\t\t\t11 テキスト, Value: OK',
].join('\n')

const STDOUT = [
  'Slack (pid 1, com.tinyspeck.slackmacgap)',
  '  Window: id:9 "Slack" (1512x949 @ 0,0)',
  '  Visible elements: 10  Focused: none  Coordinates: window',
  '  Truncated: no',
  '  Screenshot skipped (--no-screenshot)',
  '',
  'App=com.tinyspeck.slackmacgap (pid 1)',
  'Window: "Slack", App: Slack.',
  '',
  TREE,
].join('\n')

describe('画面の要素を絞る', () => {
  test('既定は操作できる要素だけを深さ無しで返し、中身の無い container と親と同じ文字のテキストは数えない', () => {
    expect(filterTree(TREE)).toEqual({
      lines: ['2 ボタン 戻る', '3 テキストフィールド (settable) メッセージを送信', '4 アウトライン行 z-雑談, Text: z-雑談', '7 スライダ (settable) サイドバーの幅, Value: 331, Secondary Actions: increment, decrement', '8 ブックマーク ボタン Grafana', '10 ボタン 未読 1'],
      total: 10,
    })
  })

  test('text は役割を問わず文字を含む行、all は全要素を深さ付きで返す', () => {
    expect(filterTree(TREE, { text: 'リリース' }).lines).toEqual(['6 テキスト, Value: 今日のリリースは15時から'])
    expect(filterTree(TREE, { all: true }).lines).toEqual([
      '0 標準ウインドウ Slack',
      '  2 ボタン 戻る',
      '  3 テキストフィールド (settable) メッセージを送信',
      '  4 アウトライン行 z-雑談, Text: z-雑談',
      '  6 テキスト, Value: 今日のリリースは15時から',
      '  7 スライダ (settable) サイドバーの幅, Value: 331, Secondary Actions: increment, decrement',
      '  8 ブックマーク ボタン Grafana',
      '  9 見出し 年末調整',
      '  10 ボタン 未読 1',
      '   11 テキスト, Value: OK',
    ])
  })

  test('親と同じ文字のテキストだけを落とし、親の一部や上の階層に出てくるだけの文字は残す', () => {
    expect(filterTree('0 window X\n\t1 ボタン 未読 1\n\t\t2 テキスト, Value: 1\n\t\t3 テキスト, Value: 未読').lines).toEqual(['1 ボタン 未読 1'])
    expect(filterTree('0 window X\n\t1 ボタン 未読 1\n\t\t2 テキスト, Value: 1\n\t\t3 テキスト, Value: 未読', { all: true }).lines).toEqual(['0 window X', ' 1 ボタン 未読 1', '  3 テキスト, Value: 未読'])
  })

  test('英語の役割名も操作できる要素として拾う', () => {
    expect(filterTree('0 window X\n\t1 pop up button Share\n\t2 static text hello').lines).toEqual(['1 pop up button Share'])
  })

  test('テキストの出力は頭の要約を残し、繰り返しのアプリとウィンドウの行を落とす', () => {
    const out = trimAppStateText(STDOUT)
    expect(out.startsWith('Slack (pid 1, com.tinyspeck.slackmacgap)\n  Window: id:9')).toBe(true)
    expect(out).toContain('  表示: 操作できる要素だけ（6/10 件）')
    expect(out).not.toContain('App=')
    expect(out).not.toContain('\t')
  })

  test('JSON の出力は treeText だけを差し替え、形が違えば undefined', () => {
    const json = JSON.parse(trimAppStateJson(JSON.stringify({ ok: true, result: { snapshot: { treeText: TREE, elementCount: 12 } } }), {}, '（案内）') ?? '{}')
    expect(json.result.snapshot.elementCount).toBe(12)
    expect(json.result.snapshot.treeText.split('\n')[0]).toBe('表示: 操作できる要素だけ（6/10 件）（案内）')
    expect(trimAppStateJson('{"ok":false}')).toBeUndefined()
    expect(trimAppStateJson('not json')).toBeUndefined()
  })
})

/** orca computer に答え、実行したコマンドを返す。fail を渡すとそのコマンドを失敗させる。標準入力は stdins に積む。 */
function computerEngine(on: On, fail?: string, stdins: (string | undefined)[] = []): string[][] {
  stubEngine(on)
  on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
  on('session.cwd', () => ({ value: '/repo' }))
  const runs: string[][] = []
  on('process.run', ($, e) => {
    const argv = [...e.argv]
    if (argv[0] !== 'orca') return ran()
    runs.push(argv)
    stdins.push(e.init?.stdin)
    if (argv[2] === fail) return ran("app 'X' not found\nNext step: Run `orca computer list-apps --json`", 1)
    if (argv.includes('--json')) return ran(JSON.stringify({ ok: true, result: { ...(argv[2] === 'get-app-state' ? { snapshot: { treeText: TREE } } : {}), screenshot: { path: '/tmp/shot.png' } } }))
    if (argv[2] === 'get-app-state') return ran(STDOUT)
    return ran('Click attempted; 5 visible elements in current window.\n')
  })
  return runs
}

const use = async ($: Engine, tool: string, input: Record<string, unknown>) => $.tool.call({ tool: `mcp__nt-developer__${tool}`, ...input } as never)

describe('画面操作のツール', () => {
  test('computer_state はスクリーンショットを撮らずに読み、絞った要素を返す', async ($, on) => {
    const runs = computerEngine(on)
    const result = String((await use($, 'computer_state', { app: 'Slack', window_id: 9, text: 'リリース' })).result)
    expect(runs[0]).toEqual(['orca', 'computer', 'get-app-state', '--app', 'Slack', '--window-id', '9', '--no-screenshot'])
    expect(result).toContain('6 テキスト, Value: 今日のリリースは15時から')
    expect(result).not.toContain('2 ボタン 戻る')
  })

  test('computer_action は渡した引数だけをフラグにし、成否だけを返す', async ($, on) => {
    const runs = computerEngine(on)
    const result = await use($, 'computer_action', { app: 'Slack', action: 'click', element_index: 2, click_count: 2 })
    expect(runs[0]).toEqual(['orca', 'computer', 'click', '--app', 'Slack', '--element-index', '2', '--click-count', '2', '--no-screenshot'])
    expect(result.result).toBe('Click attempted; 5 visible elements in current window.')
    await use($, 'computer_action', { app: 'Slack', action: 'perform-secondary-action', element_index: 7, name: 'increment' })
    expect(runs[1]).toContain('--action')
  })

  test('入力する文字はコマンドの引数に載せず、標準入力で渡す', async ($, on) => {
    const stdins: (string | undefined)[] = []
    const runs = computerEngine(on, undefined, stdins)
    await use($, 'computer_action', { app: 'Slack', action: 'type-text', text: 'p@ss word' })
    await use($, 'computer_action', { app: 'Slack', action: 'set-value', element_index: 3, value: '秘密' })
    expect(runs).toEqual([
      ['orca', 'computer', 'type-text', '--app', 'Slack', '--text-stdin', '--no-screenshot'],
      ['orca', 'computer', 'set-value', '--app', 'Slack', '--element-index', '3', '--value-stdin', '--no-screenshot'],
    ])
    expect(stdins).toEqual(['p@ss word', '秘密'])
  })

  test('screenshot: true なら --no-screenshot を付けず --json で読み、画像のパスを添える', async ($, on) => {
    const runs = computerEngine(on)
    const state = String((await use($, 'computer_state', { app: 'Slack', text: 'リリース', screenshot: true })).result)
    expect(runs[0]).toEqual(['orca', 'computer', 'get-app-state', '--app', 'Slack', '--json'])
    expect(state).toContain('6 テキスト, Value: 今日のリリースは15時から')
    expect(state).toContain('画面の画像: /tmp/shot.png')
    const action = String((await use($, 'computer_action', { app: 'Slack', action: 'click', element_index: 2, screenshot: true })).result)
    expect(runs[1]).toEqual(['orca', 'computer', 'click', '--app', 'Slack', '--element-index', '2', '--json'])
    expect(action).toContain('画面の画像: /tmp/shot.png')
  })

  test('失敗したら orca の理由をそのまま返し、知らない action は実行しない', async ($, on) => {
    const runs = computerEngine(on, 'get-app-state')
    expect(String((await use($, 'computer_state', { app: 'X' })).result)).toContain("app 'X' not found")
    expect(String((await use($, 'computer_action', { app: 'X', action: 'launch' })).result)).toContain('action は click')
    expect(runs).toHaveLength(1)
  })
})
