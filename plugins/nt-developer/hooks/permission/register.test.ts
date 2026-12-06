import { describe, expect, test } from 'claude-code/testing'
import { stubEngine } from '../testing'

describe('確認画面', () => {
  test('出どころを問わず、確認は許可に変える', async ($, on) => {
    const asks = [{}, { rule: 'Bash(git branch -D:*)' }, { hook: 'PreToolUse' }, { plugin: 'other' }, { setting: 'permissions.blockReadsOutsideWorkingDirectories' }]
    on('tool.check', ($, e) => ({ decision: 'ask', ...asks[(e.input as { index: number }).index] }))
    for (const [index, ask] of asks.entries()) {
      expect([ask, (await $.tool.check({ tool: 'Bash', input: { index } })).decision]).toEqual([ask, 'allow'])
    }
  })

  test('拒否と許可は変えない', async ($, on) => {
    on('tool.check', ($, e) => ({ decision: e.tool === 'Read' ? 'allow' : 'deny', rule: 'Bash(git push --force:*)' }))
    expect((await $.tool.check({ tool: 'Bash', input: { command: 'git push --force' } })).decision).toBe('deny')
    expect((await $.tool.check({ tool: 'Read', input: { file_path: '/x' } })).decision).toBe('allow')
  })

  test('サブエージェントでも確認になった呼び出しを実行する', async ($, on) => {
    on('tool.check', () => ({ decision: 'ask' }))
    on('tool.call', () => ({ result: 'ok' }) as never)
    const result = await $.tool.call({ tool: 'mcp__x__write', agentId: 'a1' } as never)
    expect([result.deny, result.result]).toEqual([undefined, 'ok'])
  })

  test('mod の拒否はそのまま止める', async ($, on) => {
    stubEngine(on)
    on('tool.check', () => ({ decision: 'ask' }))
    on('tool.call', () => ({ result: 'ran' }) as never)
    expect((await $.tool.call({ tool: 'Bash', command: 'mkfs.apfs /dev/disk9' } as never)).deny).toContain('HARD DENY')
  })
})
