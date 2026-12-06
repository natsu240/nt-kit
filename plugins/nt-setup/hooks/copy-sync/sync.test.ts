import type { On } from 'claude-code'
import { describe, expect, mock, test } from 'claude-code/testing'

/** setup.sh に渡した引数と画面に出した文を記録する。 */
function recordRuns(
  on: On,
  result: { exitCode: number; stdout: string; stderr?: string },
  toasts: string[] = [],
  env: Record<string, string> = {},
): string[] {
  const calls: string[] = []
  mock.env(on, { HOME: '/home/u', ...env })
  on('fs.list', () => ({ value: [] }))
  on('fs.exists', () => ({ value: false }))
  on('process.run', ($, e) => {
    if (!String(e.argv[1]).endsWith('/setup.sh')) return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    calls.push(e.argv.slice(2).join(' '))
    return { value: { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr ?? '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('tool.register', ($, e) => ({ value: { tool: e.name } }))
  on('ui.toast', ($, e) => {
    toasts.push(JSON.stringify(e))
    return { value: undefined }
  })
  return calls
}

const OFF = { options: { dailyCalendar: false } }

describe('セッション開始時の写しの更新', () => {
  test('起動したときに setup.sh sync を呼ぶ', OFF, async ($, on) => {
    const clock = mock.clock(on)
    const calls = recordRuns(on, { exitCode: 0, stdout: '' })
    await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
    await clock.advance(0)
    expect(calls).toEqual(['sync'])
  })

  test('対話の無い起動では呼ばない', OFF, async ($, on) => {
    const clock = mock.clock(on)
    const calls = recordRuns(on, { exitCode: 0, stdout: '' })
    await $.session.start({ cwd: '/tmp', surface: null, isInteractive: false })
    await clock.advance(0)
    expect(calls).toEqual([])
  })

  test('Orca の ChatUI のセッションでも呼ぶ', OFF, async ($, on) => {
    const clock = mock.clock(on)
    const calls = recordRuns(on, { exitCode: 0, stdout: '' }, [], { ORCA_STRUCTURED_SESSION: '1' })
    await $.session.start({ cwd: '/tmp', surface: null, isInteractive: false })
    await clock.advance(0)
    expect(calls).toEqual(['sync'])
  })

  test('Orca の ChatUI のセッションでは書き換えた写しがあっても画面に出さない', OFF, async ($, on) => {
    const clock = mock.clock(on)
    const toasts: string[] = []
    recordRuns(on, { exitCode: 0, stdout: 'session-warmup: orca automations\n' }, toasts, { ORCA_STRUCTURED_SESSION: '1' })
    await $.session.start({ cwd: '/tmp', surface: null, isInteractive: false })
    await clock.advance(0)
    expect(toasts).toEqual([])
  })

  test('書き換えた写しがあれば画面に出す', OFF, async ($, on) => {
    const clock = mock.clock(on)
    const toasts: string[] = []
    recordRuns(on, { exitCode: 0, stdout: 'session-warmup: orca automations\n' }, toasts)
    await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
    await clock.advance(0)
    expect(toasts.join('')).toContain('session-warmup')
  })

  test('何も変わらなければ画面に出さない', OFF, async ($, on) => {
    const clock = mock.clock(on)
    const toasts: string[] = []
    recordRuns(on, { exitCode: 0, stdout: '' }, toasts)
    await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
    await clock.advance(0)
    expect(toasts).toEqual([])
  })

  test('失敗したら最後の行を画面に出す', OFF, async ($, on) => {
    const clock = mock.clock(on)
    const toasts: string[] = []
    recordRuns(on, { exitCode: 1, stdout: '', stderr: 'setup: 値が足りない: X' }, toasts)
    await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
    await clock.advance(0)
    expect(toasts.join('')).toContain('値が足りない')
  })

  test('ask: の行はトーストに出さず、人が最初に打った入力にだけ添える', OFF, async ($, on) => {
    const clock = mock.clock(on)
    const toasts: string[] = []
    recordRuns(on, { exitCode: 0, stdout: 'ask: MCP の notion のログインが切れている。\nx: 自動で登録した\n' }, toasts)
    const contexts: (readonly string[])[] = []
    on('prompt.submit', ($, e) => {
      contexts.push(e.context ?? [])
      return { text: e.text } as never
    })
    await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
    await clock.advance(0)
    expect(toasts.join('')).toContain('自動で登録した')
    expect(toasts.join('')).not.toContain('notion')
    await $.prompt.submit({ text: '通知', origin: { kind: 'task-notification' } } as never)
    await $.prompt.submit({ text: '最初', origin: { kind: 'composer' } } as never)
    await $.prompt.submit({ text: '次', origin: { kind: 'composer' } } as never)
    expect(contexts.map(c => c.join('').includes('notion'))).toEqual([false, true, false])
  })

  test('sync が失敗しても ask: の行は入力に添える', OFF, async ($, on) => {
    const clock = mock.clock(on)
    recordRuns(on, { exitCode: 1, stdout: 'ask: 新しいジョブ y が増えた\n', stderr: 'setup: 失敗' })
    const contexts: (readonly string[])[] = []
    on('prompt.submit', ($, e) => {
      contexts.push(e.context ?? [])
      return { text: e.text } as never
    })
    await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
    await clock.advance(0)
    await $.prompt.submit({ text: '最初', origin: { kind: 'composer' } } as never)
    expect(contexts[0]?.join('')).toContain('新しいジョブ y')
  })

  test('sync が終わる前に人が入力していたら、知らせを別の入力として送る', OFF, async ($, on) => {
    const clock = mock.clock(on)
    recordRuns(on, { exitCode: 0, stdout: 'ask: 新しいジョブ z が増えた\n' })
    const submitted: { text: string; context: readonly string[] }[] = []
    on('prompt.submit', ($, e) => {
      submitted.push({ text: e.text, context: e.context ?? [] })
      return { text: e.text } as never
    })
    await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
    await $.prompt.submit({ text: '最初', origin: { kind: 'composer' } } as never)
    await clock.advance(0)
    expect(submitted[0]?.context).toEqual([])
    expect(submitted[1]?.text).toContain('新しいジョブ z')
  })
})
