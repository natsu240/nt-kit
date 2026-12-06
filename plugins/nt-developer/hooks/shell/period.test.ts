import { describe, expect, test } from 'claude-code/testing'
import { addPeriods } from './period'

const fixed = (text: string, complete = true) => addPeriods('body', text, complete).text

describe('箇条書きの句点', () => {
  test('ひらがなで言い切った項目と、その後ろの（…）で閉じる項目に句点を足す', () => {
    expect(fixed('- 列幅を直す')).toBe('- 列幅を直す。')
    expect(fixed('* 確かめて\n1. 送るな')).toBe('* 確かめて。\n1. 送るな。')
    expect(fixed('- [ ] 版を上げる')).toBe('- [ ] 版を上げる。')
    expect(fixed('- 列幅を直す。理由は無い')).toBe('- 列幅を直す。理由は無い。')
    expect(fixed('- 句点を足す（段落は除く）')).toBe('- 句点を足す（段落は除く）。')
    expect(fixed('  - 入れ子でも足す  ')).toBe('  - 入れ子でも足す。  ')
  })

  test('続きの行がある項目は最後の行で判定する', () => {
    expect(fixed('- 一行目で終わらず\n  続きで言い切る\n- 次の項目だ')).toBe('- 一行目で終わらず\n  続きで言い切る。\n- 次の項目だ。')
  })

  test('体言止め・名詞のひらがな終わり・記号で終わる項目には足さない', () => {
    for (const text of [
      '- Notion の本文',
      '- 送る前に直すこと',
      '- 設定（任意）',
      '- 対象:',
      '- 既に足してある。',
      '- 確かめたか？',
      '- `addPeriods` を呼ぶ `x`',
      '- 詳細は https://example.com/あ',
      '- 括弧が半角(する)',
    ]) {
      expect(fixed(text)).toBe(text)
    }
  })

  test('段落・見出し・表・コードブロック・<table> の中は触らない', () => {
    for (const text of [
      '段落は言い切っても足さない',
      '## 見出しを直す',
      '| 列 | 送る |',
      '```\n- コードの中で言い切る\n```',
      '<table>\n<tr><td>\n- セルの中で言い切る\n</td></tr>\n</table>',
      '~~~\n- チルダのコードの中で言い切る\n~~~',
      '````\n```\n- 長いフェンスの中で言い切る\n````',
    ]) {
      expect(fixed(text)).toBe(text)
    }
  })

  test('文の中で <table> に触れただけの行は表の始まりとみなさない', () => {
    expect(fixed('- `<table>` の中は触らない\n- 後ろの項目も直す')).toBe('- `<table>` の中は触らない。\n- 後ろの項目も直す。')
  })

  test('末尾が行の途中で切れているなら最後の行は触らない', () => {
    expect(fixed('- 前の行を直す\n- 途中で切れて', false)).toBe('- 前の行を直す。\n- 途中で切れて')
  })

  test('足した箇所を知らせる', () => {
    expect(addPeriods('body', '- 直す').fixes).toEqual([{ path: 'body', what: '箇条書きの末尾に句点を足した', before: '- 直す', after: '- 直す。' }])
  })
})
