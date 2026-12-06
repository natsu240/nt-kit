import { describe, expect, test, type Engine } from 'claude-code/testing'
import { stubEngine } from '../testing'

const call = async ($: Engine, tool: string) => $.tool.call({ tool } as never)
const note = (r: { context?: readonly string[] }) => r.context?.join('\n') ?? ''

describe('Orca のチャットへの送り方', () => {
  test('ListAgents の結果に添える', async ($, on) => {
    stubEngine(on)
    on('tool.call', () => ({ result: 'ok' }) as never)
    const r = note(await call($, 'ListAgents'))
    expect(r).toContain('orca agent list')
    expect(r).toContain('orca agent send <orca_session_id>')
    expect(r).toContain('1通も送っていないチャットは一覧に出ない')
    expect(r).toContain('orca agent launch --agent claude --worktree <selector> --surface chat --prompt')
    expect(r).toContain('orca worktree create --repo path:<リポジトリ> --name <名前>')
    expect(r).toContain('mcp__nt-developer__worktree_args')
  })

  test('SendMessage は別のセッションのソケットが消えて失敗したときだけ添える', async ($, on) => {
    stubEngine(on)
    let reply: Record<string, unknown> = { result: 'ok' }
    on('tool.call', () => reply as never)
    expect(note(await call($, 'SendMessage'))).toBe('')
    reply = { result: 'No agent named explorer-1', isError: true }
    expect(note(await call($, 'SendMessage'))).toBe('')
    reply = { result: "ENOENT: no such file or directory, lstat '/tmp/cc-socks/55157.sock' — the peer process may have restarted", isError: true }
    const r = note(await call($, 'SendMessage'))
    expect(r).toContain('言い切るな')
    expect(r).toContain('orca agent send <orca_session_id>')
    expect(r).not.toContain('orca agent launch')
  })

  test('拒否された呼び出しと対象外のツールには添えない', async ($, on) => {
    stubEngine(on)
    let denied = true
    on('tool.call', () => (denied ? { deny: 'だめ' } : { result: 'ok' }) as never)
    expect(note(await call($, 'ListAgents'))).toBe('')
    denied = false
    expect(note(await call($, 'Read'))).toBe('')
  })
})
