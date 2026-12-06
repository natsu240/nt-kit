import type { On } from 'claude-code'
import { describe, expect, mock, test } from 'claude-code/testing'
import { ran, stubEngine } from '../testing'

const APPROVAL = JSON.stringify({ ok: false, error: { code: 'approval_required', data: { command: 'orca plugin dev load /home/u/x --approve sha-1' } } })

/** orca と rsync への呼び出しを記録し、dev load には指定の終了コードを返す。 */
function recordRuns(on: On, args: { hasOrca?: boolean; loadExit?: number; env?: Record<string, string> }): string[] {
  const calls: string[] = []
  on('env.get', ($, e) => ({ value: ({ HOME: '/home/u', ...args.env } as Record<string, string | undefined>)[e.name] }))
  on('process.run', ($, e) => {
    const argv = e.argv.join(' ')
    calls.push(argv)
    if (argv === 'sh -c command -v orca') return args.hasOrca === false ? ran('', 1) : ran('/usr/local/bin/orca\n')
    if (argv.startsWith('orca plugin dev load')) return ran(args.loadExit === 3 ? APPROVAL : '{"ok":true}', args.loadExit ?? 0)
    return ran()
  })
  return calls
}

describe('Orca のパネルの読み込み', () => {
  test('同梱のプラグインを写し、開発用フォルダとして読み込ませる', async ($, on) => {
    const clock = mock.clock(on)
    stubEngine(on)
    const calls = recordRuns(on, {})
    await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
    await clock.advance(0)
    expect(calls.some(c => c.startsWith('rsync -a --checksum --delete') && c.endsWith('/home/u/.claude/nt-developer/orca/statusline-panel/'))).toBe(true)
    expect(calls).toContain('orca plugin dev load /home/u/.claude/nt-developer/orca/statusline-panel --json')
  })

  test('Orca が無ければ何もしない', async ($, on) => {
    const clock = mock.clock(on)
    stubEngine(on)
    const calls = recordRuns(on, { hasOrca: false })
    await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
    await clock.advance(0)
    expect(calls.filter(c => c.startsWith('rsync') || c.startsWith('orca plugin'))).toEqual([])
  })

  test('承認が要れば承認するコマンドを画面に出す', async ($, on) => {
    const clock = mock.clock(on)
    const toasts = stubEngine(on)
    recordRuns(on, { loadExit: 3 })
    await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
    await clock.advance(0)
    expect(toasts.join('')).toContain('orca plugin dev load /home/u/x --approve sha-1')
  })

  test('Orca の ChatUI のセッションでは承認が要っても画面に出さない', async ($, on) => {
    const clock = mock.clock(on)
    const toasts = stubEngine(on)
    const calls = recordRuns(on, { loadExit: 3, env: { ORCA_STRUCTURED_SESSION: '1' } })
    await $.session.start({ cwd: '/tmp', surface: null, isInteractive: false })
    await clock.advance(0)
    expect(calls.some(c => c.startsWith('orca plugin dev load'))).toBe(true)
    expect(toasts).toEqual([])
  })
})
