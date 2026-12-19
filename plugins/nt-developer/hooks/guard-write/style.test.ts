import { describe, expect, test } from 'claude-code/testing'
import { workflowDenial } from './style'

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
