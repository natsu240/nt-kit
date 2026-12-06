import type { On } from 'claude-code'
import { describe, expect, test } from 'claude-code/testing'
import { stubEngine } from '../testing'

/** 起動された agent の依頼文を集める。 */
function spawnEngine(on: On): string[] {
  stubEngine(on)
  const prompts: string[] = []
  on('agent.spawn', ($, e) => {
    prompts.push(e.prompt)
    return { model: 'haiku', agentId: 'a1' }
  })
  return prompts
}

describe('agent へのスクリプトの場所', () => {
  test('スクリプトを使う agent の依頼文の先頭に、プラグインの中の場所を足す', async ($, on) => {
    const prompts = spawnEngine(on)
    await $.agent.spawn({ prompt: '調べて', subagentType: 'nt-developer:otel-analyst' } as never)
    expect(prompts[0]).toMatch(/^スクリプトの場所: \S*\/skills\/otel-analysis\/scripts\n\n調べて$/)
  })

  test('ほかの agent の依頼文は変えない', async ($, on) => {
    const prompts = spawnEngine(on)
    await $.agent.spawn({ prompt: '調べて', subagentType: 'nt-developer:explorer' } as never)
    expect(prompts).toEqual(['調べて'])
  })
})
