import { describe, expect, test, type Engine } from 'claude-code/testing'
import { register } from './register'

const CORE = { plugin: 'engine', tier: 'core' } as const

async function described($: Engine, tool: string): Promise<{ description: string; isDeferred?: boolean }> {
  return $.tool.describe({ tool, description: '元の説明', provider: CORE } as never)
}

describe('ツールの置き場所', () => {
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
    for (const tool of ['Agent', 'Bash', 'ArtifactComments', 'WebSearch', 'WebFetch', 'Write', 'Edit', 'Read']) {
      expect(await described($, tool)).toEqual({ description: '元の説明' })
    }
  })
})
