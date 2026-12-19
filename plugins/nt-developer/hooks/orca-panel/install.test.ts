import type { On } from 'claude-code'
import { describe, expect, mock, test } from 'claude-code/testing'
import { ran, stubEngine } from '../testing'

const APPROVAL = JSON.stringify({ ok: false, error: { code: 'approval_required', data: { command: 'orca plugin dev load /home/u/x --approve sha-1', approvalFingerprint: 'ap1-x' } } })
const RUNTIME_ERROR = JSON.stringify({ ok: false, error: { code: 'runtime_error', message: 'Plugin service is not available on this runtime' } })
const EXE = '/mnt/c/Users/u/AppData/Local/Programs/orca/resources/bin/orca.exe'
const UNC = '\\\\wsl.localhost\\Ubuntu\\home\\u\\.claude\\nt-developer\\orca\\sessions-panel'

/** 試験ではプラグインをリポジトリの plugins/ から読むので、その親を Claude Code の設定フォルダに見立て、インストールした版として扱わせる。 */
const CONFIG_DIR = (import.meta as unknown as { dir: string }).dir.replace(/\/plugins\/nt-developer\/hooks\/orca-panel$/, '')

const RELOAD = 'orca plugin dev reload /home/u/.claude/nt-developer/orca/sessions-panel --json'

/** orcaLoad・exeLoad は orca・orca.exe の dev load の出力と終了コード。無ければ loadExit と、読み込み済み（loaded）なら added: false を返す。rsync は rsyncOut を変更の一覧として返す。 */
type Answers = { hasOrca?: boolean; orcaLoad?: [string, number]; exeLoad?: [string, number]; loadExit?: number; env?: Record<string, string>; hasOld?: boolean; loaded?: boolean; rsyncOut?: string; reloadExit?: number }

/** コマンドへの偽の答え。 */
function fakeRun(argv: readonly string[], args: Answers): ReturnType<typeof ran> {
  const line = argv.join(' ')
  const loaded = () => ran(args.loadExit === 3 ? APPROVAL : JSON.stringify({ ok: true, result: { added: args.loaded !== true } }), args.loadExit ?? 0)
  const answers: [boolean, () => ReturnType<typeof ran>][] = [
    [line === 'sh -c command -v orca', () => (args.hasOrca === false ? ran('', 1) : ran('/usr/local/bin/orca\n'))],
    [argv[0] === 'sh' && line.includes('LOCALAPPDATA'), () => ran(EXE)],
    [argv[0] === 'wslpath', () => ran(`${UNC}\n`)],
    [line.startsWith('test -d '), () => ran('', args.hasOld ? 0 : 1)],
    [line.startsWith('rsync '), () => ran(args.rsyncOut ?? '')],
    [line.startsWith('orca plugin dev load'), () => (args.orcaLoad ? ran(...args.orcaLoad) : loaded())],
    [line.startsWith(`${EXE} plugin dev load`), () => (args.exeLoad ? ran(...args.exeLoad) : loaded())],
    [line.startsWith('orca plugin dev reload'), () => ran(args.reloadExit === 3 ? APPROVAL : '{"ok":true}', args.reloadExit ?? 0)],
  ]

  return answers.find(([matched]) => matched)?.[1]() ?? ran()
}

/** orca・orca.exe・rsync への呼び出しを記録し、fakeRun の答えを返す。 */
function recordRuns(on: On, args: Answers): string[] {
  const calls: string[] = []
  on('env.get', ($, e) => ({ value: ({ HOME: '/home/u', CLAUDE_CONFIG_DIR: CONFIG_DIR, ...args.env } as Record<string, string | undefined>)[e.name] }))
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
    expect(calls.some(c => c.startsWith('rsync -a --checksum --delete') && c.endsWith('/home/u/.claude/nt-developer/orca/sessions-panel/'))).toBe(true)
    expect(calls).toContain('orca plugin dev load /home/u/.claude/nt-developer/orca/sessions-panel --json')
  })

  for (const [title, over, reloads] of [
    ['読み込み済みで写しの中身が変わったら、dev reload で読み込み直させる', { loaded: true, rsyncOut: '>f.st...... index.js\n' }, true],
    ['写しからファイルが消えたときも読み込み直させる', { loaded: true, rsyncOut: '*deleting   old.js\n' }, true],
    ['写しの中身が同じなら読み込み直さない', { loaded: true, rsyncOut: '' }, false],
    ['時刻などの属性だけが変わったときは読み込み直さない', { loaded: true, rsyncOut: '.d..t...... ./\n.f..t...... index.js\n' }, false],
    ['まだ読み込まれていなければ dev load だけで、読み込み直さない', { loaded: false, rsyncOut: '>f+++++++++ index.js\n' }, false],
  ] as const) {
    test(title, async ($, on) => {
      const clock = mock.clock(on)
      stubEngine(on)
      const calls = recordRuns(on, over)
      await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
      await clock.advance(0)
      expect(calls.some(c => c.startsWith('rsync ') && c.includes('--itemize-changes'))).toBe(true)
      expect(calls).toContain('orca plugin dev load /home/u/.claude/nt-developer/orca/sessions-panel --json')
      expect(calls.includes(RELOAD)).toBe(reloads)
    })
  }

  test('読み込み直しで承認が要れば承認するコマンドを画面に出す', async ($, on) => {
    const clock = mock.clock(on)
    const toasts = stubEngine(on)
    recordRuns(on, { loaded: true, rsyncOut: '>f.st...... index.js\n', reloadExit: 3 })
    await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
    await clock.advance(0)
    expect(toasts.join('')).toContain('orca plugin dev load /home/u/x --approve sha-1')
  })

  test('改名する前のパネルが残っていれば、Orca から外して写しを消してから読み込ませる', async ($, on) => {
    const clock = mock.clock(on)
    stubEngine(on)
    const calls = recordRuns(on, { hasOld: true })
    await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
    await clock.advance(0)
    const old = '/home/u/.claude/nt-developer/orca/statusline-panel'
    const unload = calls.indexOf(`orca plugin dev unload ${old} --json`)
    const remove = calls.indexOf(`rm -rf ${old}`)
    const load = calls.findIndex(c => c.startsWith('orca plugin dev load'))
    expect(unload >= 0 && unload < remove && remove < load).toBe(true)
  })

  test('改名する前のパネルが無ければ外さない', async ($, on) => {
    const clock = mock.clock(on)
    stubEngine(on)
    const calls = recordRuns(on, {})
    await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
    await clock.advance(0)
    expect(calls.filter(c => c.startsWith('orca plugin dev unload') || c.startsWith('rm '))).toEqual([])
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

  test('WSL で改名する前のパネルが残っていれば、Windows の Orca からも外す', async ($, on) => {
    const clock = mock.clock(on)
    stubEngine(on)
    const calls = recordRuns(on, { hasOrca: false, hasOld: true, env: { WSL_DISTRO_NAME: 'Ubuntu' } })
    await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
    await clock.advance(0)
    expect(calls).toContain(`${EXE} plugin dev unload ${UNC} --json`)
    expect(calls).toContain('rm -rf /home/u/.claude/nt-developer/orca/statusline-panel')
  })

  test('設定フォルダの plugins の外から読んだ版では読み込ませない', async ($, on) => {
    const clock = mock.clock(on)
    stubEngine(on)
    const outside = recordRuns(on, { env: { CLAUDE_CONFIG_DIR: '/home/u/.claude' } })
    await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
    await clock.advance(0)
    expect(outside.filter(c => c.startsWith('rsync') || c.startsWith('orca plugin'))).toEqual([])
  })

  test('中で起動した claude では読み込ませない', async ($, on) => {
    const clock = mock.clock(on)
    stubEngine(on)
    const calls = recordRuns(on, { env: { CLAUDE_CODE_SESSION_ID: 'parent' } })
    await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
    await clock.advance(0)
    expect(calls.filter(c => c.startsWith('rsync') || c.startsWith('orca plugin'))).toEqual([])
  })
})
