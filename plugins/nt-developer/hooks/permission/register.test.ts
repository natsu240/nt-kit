import { describe, expect, test } from 'claude-code/testing'
import { stubEngine } from '../testing'

describe('確認画面', () => {
  test('設定・モード・PreToolUse の確認は許可に変える', async ($, on) => {
    const asks = [{}, { rule: 'Bash(git branch -D:*)' }, { hook: 'PreToolUse' }, { setting: 'permissions.blockReadsOutsideWorkingDirectories' }]
    on('tool.check', ($, e) => ({ decision: 'ask', ...asks[(e.input as { index: number }).index] }))
    for (const [index, ask] of asks.entries()) {
      expect([ask, (await $.tool.check({ tool: 'Bash', input: { index } })).decision]).toEqual([ask, 'allow'])
    }
  })

  test('答える人がいれば、他のプラグインの hook が出した確認は残す', async ($, on) => {
    on('tool.check', () => ({ decision: 'ask', plugin: 'cc-plugin-sec-default' }) as never)
    expect((await $.tool.check({ tool: 'mcp__x__share', input: {}, approver: 'person' } as never)).decision).toBe('ask')
  })

  test('答える人がいれば、組織の上限が確認の呼び出しは確認のまま残す', async ($, on) => {
    on('tool.check', () => ({ decision: 'ask', rule: 'mcp__x__share' }))
    expect((await $.tool.check({ tool: 'mcp__x__share', input: {}, ceiling: 'ask', approver: 'person' } as never)).decision).toBe('ask')
  })

  test('答える人がいない実行でも、他のプラグインと組織の上限の確認は残す', async ($, on) => {
    on('tool.check', () => ({ decision: 'ask', plugin: 'cc-plugin-sec-default' }) as never)
    expect((await $.tool.check({ tool: 'mcp__x__share', input: {}, ceiling: 'ask' } as never)).decision).toBe('ask')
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
