import type { On } from 'claude-code'
import { describe, expect, mock, test } from 'claude-code/testing'
import { ran, stubEngine } from '../testing'

const APPROVAL = JSON.stringify({ ok: false, error: { code: 'approval_required', data: { command: 'orca plugin dev load /home/u/x --approve sha-1', approvalFingerprint: 'ap1-x' } } })
const RUNTIME_ERROR = JSON.stringify({ ok: false, error: { code: 'runtime_error', message: 'Plugin service is not available on this runtime' } })
const EXE = '/mnt/c/Users/u/AppData/Local/Programs/orca/resources/bin/orca.exe'
const UNC = '\\\\wsl.localhost\\Ubuntu\\home\\u\\.claude\\nt-developer\\orca\\statusline-panel'

type Answers = { hasOrca?: boolean; orcaLoad?: [string, number]; exeLoad?: [string, number]; env?: Record<string, string> }

/** コマンドへの偽の答え。orca・orca.exe の dev load には指定の出力と終了コードを返す。 */
function fakeRun(argv: readonly string[], args: Answers): ReturnType<typeof ran> {
  const line = argv.join(' ')
  const answers: [boolean, () => ReturnType<typeof ran>][] = [
    [line === 'sh -c command -v orca', () => (args.hasOrca === false ? ran('', 1) : ran('/usr/local/bin/orca\n'))],
    [argv[0] === 'sh' && line.includes('LOCALAPPDATA'), () => ran(EXE)],
    [argv[0] === 'wslpath', () => ran(`${UNC}\n`)],
    [line.startsWith('orca plugin dev load'), () => ran(...(args.orcaLoad ?? ['{"ok":true}', 0]))],
    [line.startsWith(`${EXE} plugin dev load`), () => ran(...(args.exeLoad ?? ['{"ok":true}', 0]))],
  ]

  return answers.find(([matched]) => matched)?.[1]() ?? ran()
}

/** orca・orca.exe・rsync への呼び出しを記録し、fakeRun の答えを返す。 */
function recordRuns(on: On, args: Answers): string[] {
  const calls: string[] = []
  on('env.get', ($, e) => ({ value: ({ HOME: '/home/u', ...args.env } as Record<string, string | undefined>)[e.name] }))
  on('process.run', ($, e) => {
    calls.push(e.argv.join(' '))

    return fakeRun(e.argv, args)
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

  test('Orca が無く WSL でもなければ何もしない', async ($, on) => {
    const clock = mock.clock(on)
    stubEngine(on)
    const calls = recordRuns(on, { hasOrca: false })
    await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
    await clock.advance(0)
    expect(calls.filter(c => c.startsWith('rsync') || c.includes('plugin dev load'))).toEqual([])
  })

  test('承認が要れば承認するコマンドを画面に出す', async ($, on) => {
    const clock = mock.clock(on)
    const toasts = stubEngine(on)
    recordRuns(on, { orcaLoad: [APPROVAL, 3] })
    await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
    await clock.advance(0)
    expect(toasts.join('')).toContain('orca plugin dev load /home/u/x --approve sha-1')
  })

  test('Orca の ChatUI のセッションでは承認が要っても画面に出さない', async ($, on) => {
    const clock = mock.clock(on)
    const toasts = stubEngine(on)
    const calls = recordRuns(on, { orcaLoad: [APPROVAL, 3], env: { ORCA_STRUCTURED_SESSION: '1' } })
    await $.session.start({ cwd: '/tmp', surface: null, isInteractive: false })
    await clock.advance(0)
    expect(calls.some(c => c.startsWith('orca plugin dev load'))).toBe(true)
    expect(toasts).toEqual([])
  })

  test('WSL の orca がプラグインを扱えなければ、Windows の Orca に UNC のパスで読み込ませる', async ($, on) => {
    const clock = mock.clock(on)
    stubEngine(on)
    const calls = recordRuns(on, { orcaLoad: [RUNTIME_ERROR, 1], env: { WSL_DISTRO_NAME: 'Ubuntu' } })
    await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
    await clock.advance(0)
    expect(calls).toContain(`${EXE} plugin dev load ${UNC} --json`)
  })

  test('WSL で PATH に orca が無くても、Windows の Orca に読み込ませる', async ($, on) => {
    const clock = mock.clock(on)
    stubEngine(on)
    const calls = recordRuns(on, { hasOrca: false, env: { WSL_DISTRO_NAME: 'Ubuntu' } })
    await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
    await clock.advance(0)
    expect(calls.some(c => c.startsWith('orca plugin'))).toBe(false)
    expect(calls).toContain(`${EXE} plugin dev load ${UNC} --json`)
  })

  test('WSL でなければ orca が失敗しても Windows の Orca を探さない', async ($, on) => {
    const clock = mock.clock(on)
    stubEngine(on)
    const calls = recordRuns(on, { orcaLoad: [RUNTIME_ERROR, 1] })
    await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
    await clock.advance(0)
    expect(calls.some(c => c.includes('LOCALAPPDATA'))).toBe(false)
  })

  test('Windows の Orca が承認を求めたら、WSL の端末で打てるコマンドを画面に出す', async ($, on) => {
    const clock = mock.clock(on)
    const toasts = stubEngine(on)
    recordRuns(on, { hasOrca: false, exeLoad: [APPROVAL, 3], env: { WSL_DISTRO_NAME: 'Ubuntu' } })
    await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
    await clock.advance(0)
    expect(toasts.join('')).toContain(`'${EXE}' plugin dev load '${UNC}' --approve ap1-x`)
  })
})
