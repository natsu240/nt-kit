import { describe, expect, test, type Engine } from 'claude-code/testing'
import { register, withRule } from './register'

const CORE = { plugin: 'engine', tier: 'core' } as const

async function described($: Engine, tool: string): Promise<{ description: string; isDeferred?: boolean }> {
  return $.tool.describe({ tool, description: '元の説明', provider: CORE } as never)
}

describe('ツールの説明と置き場所', () => {
  test('Artifact と Workflow は ToolSearch で読み込む側に回し、説明は変えない', async ($, on) => {
    register(on, {})
    on('tool.describe', () => ({ description: '元の説明' }))
    for (const tool of ['Artifact', 'Workflow']) {
      expect(await described($, tool)).toEqual({ description: '元の説明', isDeferred: true })
    }
  })

  test('ほかの組み込みのツールは置き場所も説明も変えない', async ($, on) => {
    register(on, {})
    on('tool.describe', () => ({ description: '元の説明' }))
    for (const tool of ['Agent', 'Bash', 'ArtifactComments']) {
      expect(await described($, tool)).toEqual({ description: '元の説明' })
    }
  })

  test('WebSearch・WebFetch の説明に research を起動するルールを足す', async ($, on) => {
    register(on, {})
    on('tool.describe', () => ({ description: '元の説明' }))
    for (const tool of ['WebSearch', 'WebFetch']) {
      expect((await described($, tool)).description).toContain('nt-developer:research を起動しろ')
    }
  })

  test('同じルールを2回足さない', () => {
    expect(withRule(withRule('元', 'ルール'), 'ルール')).toBe('元\n\nルール')
  })
})
