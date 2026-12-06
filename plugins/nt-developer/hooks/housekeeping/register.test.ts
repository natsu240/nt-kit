import type { On } from 'claude-code'
import { describe, expect, mock, test } from 'claude-code/testing'
import { ran, stubEngine } from '../testing'
import { isLiveMark } from './register'

/** 掃除が実行したコマンドを記録し、ps には動いている claude を1つ返す。 */
function recordRuns(on: On, failFind = false, env: Record<string, string> = {}): string[] {
  const calls: string[] = []
  on('env.get', ($, e) => ({ value: ({ HOME: '/home/u', ...env } as Record<string, string | undefined>)[e.name] }))
  on('fs.exists', () => ({ value: true }))
  on('fs.list', () => ({ value: [{ name: '111', kind: 'file' }, { name: '222', kind: 'file' }, { name: '111.tmp.ab12', kind: 'file' }] as never }))
  on('fs.read', () => ({ deny: 'ENOENT' }))
  on('fs.write', () => ({ value: undefined }))
  on('process.run', ($, e) => {
    calls.push(e.argv.join(' '))
    if (e.argv[0] === 'ps') return ran('  111 /usr/local/bin/claude\n  999 /bin/zsh\n')
    if (e.argv[0] === 'id') return ran('501\n')
    if (e.argv[0] === 'find' && e.argv.includes('.in_use') && !failFind) return ran('/home/u/.claude/plugins/cache/m/p/.in_use\n')
    if (failFind) return ran('', 1, 'find: 失敗')
    return ran()
  })
  return calls
}

describe('セッション開始時の掃除', () => {
  test('動いていない pid の目印だけを消し、古いセッションの副産物を消す', async ($, on) => {
    const clock = mock.clock(on)
    stubEngine(on)
    const calls = recordRuns(on)
    await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
    await clock.advance(0)
    expect(calls).toContain('rm -f /home/u/.claude/plugins/cache/m/p/.in_use/222')
    expect(calls.some(c => c.includes('policy-limits.json.stamp.json.tmp.*'))).toBe(true)
    expect(calls).toContain('find /home/u -maxdepth 1 -type f -name .claude.json.tmp.* -mmin +10 -print -delete')
    expect(calls.some(c => c.startsWith('find /private/tmp/claude-501 -mindepth 2'))).toBe(true)
    expect(calls).toContain('find /home/u/.claude/nt-developer/statusline -maxdepth 1 -type f -name *.json -mtime +6 -delete')
    expect(calls).toContain('find /home/u/.claude/state/deep-review -mindepth 3 -maxdepth 3 -type d -path */media/* -mtime +7 -exec rm -rf {} +')
  })

  test('対話の無い起動では動かさない', async ($, on) => {
    const clock = mock.clock(on)
    stubEngine(on)
    const calls = recordRuns(on)
    await $.session.start({ cwd: '/tmp', surface: null, isInteractive: false })
    await clock.advance(0)
    expect(calls).toEqual([])
  })

  test('Orca の ChatUI のセッションでも動かす', async ($, on) => {
    const clock = mock.clock(on)
    stubEngine(on)
    const calls = recordRuns(on, false, { ORCA_STRUCTURED_SESSION: '1' })
    await $.session.start({ cwd: '/tmp', surface: null, isInteractive: false })
    await clock.advance(0)
    expect(calls).toContain('rm -f /home/u/.claude/plugins/cache/m/p/.in_use/222')
  })

  test('Orca の ChatUI のセッションでは失敗しても画面に出さない', async ($, on) => {
    const clock = mock.clock(on)
    const toasts = stubEngine(on)
    recordRuns(on, true, { ORCA_STRUCTURED_SESSION: '1' })
    await $.session.start({ cwd: '/tmp', surface: null, isInteractive: false })
    await clock.advance(0)
    expect(toasts).toEqual([])
  })

  test('失敗したら画面に出す', async ($, on) => {
    const clock = mock.clock(on)
    const toasts = stubEngine(on)
    recordRuns(on, true)
    await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
    await clock.advance(0)
    expect(toasts.join('')).toContain('find: 失敗')
  })

  test('目印の名前の pid で、動いているものを見分ける', () => {
    const live = new Set(['111'])
    expect(isLiveMark('111', live)).toBe(true)
    expect(isLiveMark('111.tmp.ab12', live)).toBe(true)
    expect(isLiveMark('222', live)).toBe(false)
    expect(isLiveMark('111.lock', live)).toBe(false)
  })
})
