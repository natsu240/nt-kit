import { describe, expect, test, type Engine } from 'claude-code/testing'
import { stubEngine } from '../testing'

const call = async ($: Engine, tool: string) => $.tool.call({ tool } as never)
const note = (r: { context?: readonly string[] }) => r.context?.join('\n') ?? ''

describe('Orca のチャットが一覧に出ないこと', () => {
  test('ListAgents の結果に添える', async ($, on) => {
    stubEngine(on)
    on('tool.call', () => ({ result: 'ok' }) as never)
    expect(note(await call($, 'ListAgents'))).toBe('ListAgents に Orca のチャットは出ない。')
  })

  test('拒否された呼び出しと対象外のツールには添えない', async ($, on) => {
    stubEngine(on)
    let denied = true
    on('tool.call', () => (denied ? { deny: 'だめ' } : { result: 'ok' }) as never)
    expect(note(await call($, 'ListAgents'))).toBe('')
    denied = false
    expect(note(await call($, 'SendMessage'))).toBe('')
  })
})
