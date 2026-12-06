import { describe, expect, test } from 'claude-code/testing'
import { hexNotice, workflowDenial } from './style'

const WF = '.github/workflows/ci.yml'

describe('workflow の規約', () => {
  test('ubuntu-latest を新しく書いたら止め、既にあった分と他のファイルは止めない', () => {
    expect(workflowDenial(WF, 'runs-on: ubuntu-24.04', 'runs-on: ubuntu-latest')).toContain('ubuntu-latest')
    expect(workflowDenial(WF, 'runs-on: ubuntu-latest', 'runs-on: ubuntu-latest\nname: x')).toBeUndefined()
    expect(workflowDenial('a/b.yml', '', 'runs-on: ubuntu-latest')).toBeUndefined()
    expect(workflowDenial(WF, '', 'runs-on: ubuntu-24.04-arm')).toBeUndefined()
  })

  test('paths-filter の ! の除外に predicate-quantifier が無ければ止める', () => {
    const filter = (extra: string) => `uses: dorny/paths-filter@v3\nwith:\n${extra}  filters: |\n    src:\n      - 'src/**'\n      - '!src/**/*.md'\n`
    expect(workflowDenial(WF, '', filter(''))).toContain('predicate-quantifier')
    expect(workflowDenial(WF, '', filter("  predicate-quantifier: 'some-with-excludes'\n"))).toBeUndefined()
    expect(workflowDenial(WF, '', "uses: dorny/paths-filter@v3\nwith:\n  filters: |\n    src:\n      - 'src/**'\n")).toBeUndefined()
  })
})

describe('hex の直書き', () => {
  test('スタイルのファイルに新しく書いた hex だけを知らせる', () => {
    expect(hexNotice('a.vue', [{ old_string: '', new_string: 'color: #fff;' }])).toContain('#fff')
    expect(hexNotice('a.scss', [{ old_string: 'color: #fff;', new_string: 'color: #fff; margin: 0;' }])).toBeUndefined()
    expect(hexNotice('a.ts', [{ old_string: '', new_string: "const c = '#fff'" }])).toBeUndefined()
    expect(hexNotice('a.css', [{ old_string: '', new_string: 'color: var(--text);' }])).toBeUndefined()
  })
})
