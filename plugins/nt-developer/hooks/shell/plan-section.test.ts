import { describe, expect, test } from 'claude-code/testing'
import { planSectionText, planTouchedFiles } from './plan-section'

describe('計画の節の本文', () => {
  const PLAN = '## 詳細\n\n### 触るファイル\n\n#### hooks\n\n- [ ] a.ts\n\n#### skills\n\n- [ ] b.md  \n\n### 今回やらないこと\n\n- c\n\n<details>\n<summary>決めたこと</summary>\n\n## 決めたこと\n\n| a |\n\n</details>\n\n## 残り\n'

  test('子の見出しは節に含め、同じか上の階層の見出し・単独の <details>・昔の畳んだ節の </details> で節を終える', () => {
    expect(planSectionText(PLAN, name => name === '触るファイル')).toBe('\n#### hooks\n\n- [ ] a.ts\n\n#### skills\n\n- [ ] b.md  ')
    expect(planSectionText(PLAN, name => name === '今回やらないこと')).toBe('\n- c')
    expect(planSectionText(PLAN, name => name === '決めたこと')).toBe('\n| a |')
    expect(planSectionText(PLAN, name => name === '残り')).toBe('')
  })

  test('HTML コメントの始まりと終わりで節を終え、畳んでいない節の中の </details> では終えない', () => {
    const body = '## 触るファイル\n\n<details><summary><code>a/</code>（1件）</summary>\n\n- [ ] b.ts\n\n</details>\n\n<!-- Claude の作業記録\n\n### 検証・完了条件\n\n- x\n\n-->\n'
    expect(planSectionText(body, name => name === '触るファイル')).toBe('\n<details><summary><code>a/</code>（1件）</summary>\n\n- [ ] b.ts\n\n</details>')
    expect(planSectionText(body, name => name === '検証・完了条件')).toBe('\n- x')
  })

  test('節が無ければ undefined を返す', () => {
    expect(planSectionText(PLAN, name => name === '無い節')).toBeUndefined()
  })
})

describe('触るファイル', () => {
  test('ディレクトリの段をつないだパスにし、書き添えとチェックを読む', () => {
    const body = ['## 触るファイル', '', '- `plugins/x/`', '  - `skills/`', '    - [ ] `a/SKILL.md`', '  - [x] `b.json`（新規）', '- [ ] top.md', '- `scripts/`', '  - [ ] `c.sh`'].join('\n')
    expect(planTouchedFiles(body)).toEqual([
      { path: 'plugins/x/skills/a/SKILL.md', checked: false, note: '' },
      { path: 'plugins/x/b.json', checked: true, note: '（新規）' },
      { path: 'top.md', checked: false, note: '' },
      { path: 'scripts/c.sh', checked: false, note: '' },
    ])
  })

  test('Issue 用に畳んだ段は </details> までその下に入れ、昔の平らな形はそのまま読む', () => {
    const folded = ['## 触るファイル', '', '<details><summary><code>plugins/x/</code>（2件）</summary>', '', '- `skills/`', '  - [ ] `a.md`', '- [ ] `b.json`', '', '</details>', '', '- [ ] c.ts'].join('\n')
    expect(planTouchedFiles(folded).map(f => f.path)).toEqual(['plugins/x/skills/a.md', 'plugins/x/b.json', 'c.ts'])
    expect(planTouchedFiles('### 触るファイル\n\n- [ ] hooks/a.ts（削除）\n').map(f => [f.path, f.note])).toEqual([['hooks/a.ts', '（削除）']])
  })
})
