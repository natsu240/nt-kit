import type { On } from 'claude-code'
import { describe, expect, mock, test, type Engine } from 'claude-code/testing'

function setUp(on: On, root: string): void {
  mock.env(on, { HOME: '/home/u' })
  on('session.root', () => ({ value: root }))
  on('tool.call', () => ({ result: '' }) as never)
}

const deny = async ($: Engine, input: Record<string, unknown>) => (await $.tool.call(input as never)).deny

describe('orca automations のジョブの守り', () => {
  test('共有の作業場所では SendMessage と git の commit・push を止め、読むだけの git は止めない', async ($, on) => {
    setUp(on, '/home/u/.claude/state/nt-setup/automations')
    expect(await deny($, { tool: 'SendMessage', to: 'x', message: 'y' })).toContain('SendMessage')
    expect(await deny($, { tool: 'Bash', command: 'git commit -m x' })).toContain('git commit')
    expect(await deny($, { tool: 'Bash', command: 'cd /r && git -C /r push origin main' })).toContain('git push')
    expect(await deny($, { tool: 'Bash', command: 'git status' })).toBeUndefined()
  })

  test('共有の作業場所の外では止めない', async ($, on) => {
    setUp(on, '/code/app')
    expect(await deny($, { tool: 'SendMessage', to: 'x', message: 'y' })).toBeUndefined()
    expect(await deny($, { tool: 'Bash', command: 'git push' })).toBeUndefined()
  })
})
