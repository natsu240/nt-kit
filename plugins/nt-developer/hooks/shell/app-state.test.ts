import { describe, expect, test } from 'claude-code/testing'
import { filterTree, trimAppStateJson, trimAppStateText } from './app-state'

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
