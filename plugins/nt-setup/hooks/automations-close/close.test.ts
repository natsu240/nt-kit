import type { On } from 'claude-code'
import { describe, expect, mock, test, type Engine } from 'claude-code/testing'

const WORKSPACE = '/home/u/.claude/state/nt-setup/automations'

/** 共有の作業場所で、Orca のタブから動いているセッション。orca に渡した引数を返す。 */
function setUp(on: On, world: { root?: string; handle?: string | null } = {}): string[] {
  const calls: string[] = []
  const handle = world.handle === undefined ? 'term-1' : world.handle
  mock.env(on, handle === null ? { HOME: '/home/u' } : { HOME: '/home/u', ORCA_TERMINAL_HANDLE: handle })
  on('session.root', () => ({ value: world.root ?? WORKSPACE }))
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }) as never)
  on('process.run', ($, e) => {
    calls.push(e.argv.join(' '))
    return { value: { exitCode: 0, stdout: '', stderr: '' } } as never
  })
  return calls
}

async function complete($: Engine, extra: Record<string, unknown> = {}): Promise<void> {
  await $.turn.complete({ answer: 'ok', reason: 'answer', isAborted: false, durationMs: 1, turnId: 't1', ...extra } as never)
}

const CLOSE = 'orca terminal close --terminal term-1 --tab --json'

describe('共有の作業場所のタブを閉じる', () => {
  test('ターンが終わって30秒たつと自分のタブを閉じる', async ($, on) => {
    const clock = mock.clock(on)
    const calls = setUp(on)
    await complete($)
    await clock.advance(29_999)
    expect(calls).toEqual([])
    await clock.advance(1)
    expect(calls).toEqual([CLOSE])
  })

  test('30秒の間に次のターンが始まったら閉じない', async ($, on) => {
    const clock = mock.clock(on)
    const calls = setUp(on)
    await complete($)
    await clock.advance(10_000)
    await $.turn.start({ text: '', turnId: 't2' })
    await clock.advance(60_000)
    expect(calls).toEqual([])
  })

  test('人が2回目のプロンプトを送ったセッションは閉じない', async ($, on) => {
    const clock = mock.clock(on)
    const calls = setUp(on)
    on('prompt.submit', ($, e) => ({ text: e.text }) as never)
    await $.prompt.submit({ text: '/goal 始めろ' } as never)
    await complete($)
    await $.prompt.submit({ text: '結果を教えて' } as never)
    await $.turn.start({ text: '結果を教えて', turnId: 't2' })
    await complete($)
    await clock.advance(60_000)
    expect(calls).toEqual([])
  })

  test('最初のプロンプトだけなら、裏のプロンプトがあっても閉じる', async ($, on) => {
    const clock = mock.clock(on)
    const calls = setUp(on)
    on('prompt.submit', ($, e) => ({ text: e.text }) as never)
    await $.prompt.submit({ text: '/goal 始めろ' } as never)
    await $.prompt.submit({ text: '裏の知らせ', isMeta: true } as never)
    await complete($)
    await clock.advance(30_000)
    expect(calls).toEqual([CLOSE])
  })

  test('共有の作業場所以外のセッションは閉じない', async ($, on) => {
    const clock = mock.clock(on)
    const calls = setUp(on, { root: '/home/u/code/repo' })
    await complete($)
    await clock.advance(60_000)
    expect(calls).toEqual([])
  })

  test('Orca のタブで動いていなければ閉じない', async ($, on) => {
    const clock = mock.clock(on)
    const calls = setUp(on, { handle: null })
    await complete($)
    await clock.advance(60_000)
    expect(calls).toEqual([])
  })

  test('中断したターンでは閉じない', async ($, on) => {
    const clock = mock.clock(on)
    const calls = setUp(on)
    await complete($, { reason: 'aborted', isAborted: true })
    await clock.advance(60_000)
    expect(calls).toEqual([])
  })

  test('サブエージェントのターンの終わりでは閉じず、始まりでは予約を取り消さない', async ($, on) => {
    const clock = mock.clock(on)
    const calls = setUp(on)
    await complete($, { agentId: 'a1' })
    await clock.advance(60_000)
    expect(calls).toEqual([])
    await complete($)
    await $.turn.start({ text: '', turnId: 't3', agentId: 'a1' })
    await clock.advance(30_000)
    expect(calls).toEqual([CLOSE])
  })
})
