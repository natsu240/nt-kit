import type { On } from 'claude-code'
import { describe, expect, mock, test } from 'claude-code/testing'
import { memoryFs, ran, stubEngine } from '../testing'
import { composeUps } from './session'

const DIR = '/h/.claude/nt-developer/compose-up'

/**
 * Claude Code の pid を 100、生きている別のプロセスを 200 とするエンジン。compose のプロジェクト名は `-p` か実行場所の末尾、otel は otel、既にあるプロジェクトは existing。実行したコマンドを返す。
 */
function sessionEngine(on: On, files: Map<string, string>, existing: string[] = []): string[][] {
  stubEngine(on)
  memoryFs(on, files)
  const runs: string[][] = []
  on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/h' : undefined }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('process.run', ($, e) => {
    const argv = [...e.argv]
    runs.push(argv)
    if (argv[0] === 'sh' && argv[2] === 'echo $PPID') return ran('100\n')
    if (argv[0] === 'kill') return ran('', argv[2] === '200' ? 0 : 1)
    if (argv[0] === 'rm') {
      files.delete(argv[2] ?? '')
      return ran('')
    }
    if (argv[0] === 'git') return argv.includes('--show-toplevel') ? ran('/repo\n') : ran('/repo/.git\n')
    if (argv.includes('ls')) return ran(JSON.stringify(existing.map(Name => ({ Name }))))
    if (argv.includes('config')) {
      const p = argv.indexOf('-p')
      const dir = argv[argv.indexOf('--project-directory') + 1] ?? e.init?.cwd ?? ''
      return ran(JSON.stringify({ name: p > 0 ? argv[p + 1] : dir.split('/').pop() }))
    }
    return ran('')
  })
  on('tool.call', () => ({ result: { stdout: '', stderr: '', interrupted: false } }) as never)
  on('session.end', () => ({ sessionId: '[REDACTED]' }) as never)
  return runs
}

/** 切り離して走らせた down に渡したプロジェクト名。 */
const downs = (runs: string[][]) => runs.filter(a => a[0] === 'sh' && (a[2] ?? '').includes('setsid') && (a[4] ?? '').includes('down')).map(a => a.slice(5))

describe('会話が compose up したプロジェクトの片付け', () => {
  test('up より前の大域オプションを読み、up 以外と compose 以外は読まない', () => {
    expect(composeUps('cd /a && docker compose -f x.yaml --project-directory /b up -d')).toEqual([['-f', 'x.yaml', '--project-directory', '/b']])
    expect(composeUps('docker-compose -p app up')).toEqual([['-p', 'app']])
    expect(composeUps('docker compose -p up down')).toEqual([])
    expect(composeUps('docker compose ps; docker run up')).toEqual([])
    expect(composeUps('echo "docker compose up"')).toEqual([])
  })

  test('Bash で up したプロジェクトを記録し、終わりに down する', async ($, on) => {
    const files = new Map<string, string>()
    const runs = sessionEngine(on, files)
    await $.tool.call({ tool: 'Bash', command: 'docker compose -p app up -d && docker compose --project-directory /w/web up -d' } as never)
    expect(JSON.parse(files.get(`${DIR}/100.json`) ?? '{}')).toEqual({ projects: ['app', 'web'] })
    await $.session.end({ reason: 'exit' } as never)
    expect(downs(runs)).toEqual([['app', 'web']])
    expect(files.has(`${DIR}/100.json`)).toBe(false)
  })

  test('生きている別のプロセスが up したもの・otel は止めず、死んだプロセスの記録は消す', async ($, on) => {
    const files = new Map([
      [`${DIR}/100.json`, JSON.stringify({ projects: ['app', 'shared', 'otel'] })],
      [`${DIR}/200.json`, JSON.stringify({ projects: ['shared'] })],
      [`${DIR}/300.json`, JSON.stringify({ projects: ['app'] })],
    ])
    const runs = sessionEngine(on, files)
    await $.session.end({ reason: 'exit' } as never)
    expect(downs(runs)).toEqual([['app']])
    expect([...files.keys()]).toEqual([`${DIR}/200.json`])
  })

  test('死んだプロセスの記録のプロジェクトも、生きている別のプロセスが使っていなければ down してから記録を消す', async ($, on) => {
    const files = new Map([
      [`${DIR}/200.json`, JSON.stringify({ projects: ['shared'] })],
      [`${DIR}/300.json`, JSON.stringify({ projects: ['left', 'shared', 'otel'] })],
      [`${DIR}/broken.json`, 'x'],
    ])
    const runs = sessionEngine(on, files)
    await $.session.end({ reason: 'exit' } as never)
    expect(downs(runs)).toEqual([['left']])
    expect([...files.keys()]).toEqual([`${DIR}/200.json`])
    const detachAt = runs.findIndex(a => (a[4] ?? '').includes('down'))
    expect(runs.findIndex(a => a[0] === 'rm' && a[2] === `${DIR}/300.json`)).toBeGreaterThan(detachAt)
  })

  test('他の片付けが終わらなくても、down は先に走らせる', async ($, on) => {
    const files = new Map([[`${DIR}/100.json`, JSON.stringify({ projects: ['app'] })]])
    const clock = mock.clock(on, { now: 0 })
    const runs = sessionEngine(on, files)
    on('state.get', () => new Promise<never>(() => undefined))
    void $.session.end({ reason: 'exit' } as never)
    await clock.advance(0)
    expect(downs(runs)).toEqual([['app']])
  })

  test('/clear では down せず、記録を同じプロセスに残す', async ($, on) => {
    const files = new Map([[`${DIR}/100.json`, JSON.stringify({ projects: ['app'] })]])
    const runs = sessionEngine(on, files)
    await $.session.end({ reason: 'clear' } as never)
    expect(downs(runs)).toEqual([])
    expect(files.has(`${DIR}/100.json`)).toBe(true)
  })

  test('up しなかった会話は何も down しない', async ($, on) => {
    const runs = sessionEngine(on, new Map())
    await $.tool.call({ tool: 'Bash', command: 'docker compose ps' } as never)
    await $.session.end({ reason: 'exit' } as never)
    expect(downs(runs)).toEqual([])
  })

  test('会話を始めたら、本体のリポジトリの compose を裏で up して記録する', async ($, on) => {
    const files = new Map<string, string>()
    const clock = mock.clock(on, { now: 0 })
    const runs = sessionEngine(on, files)
    await $.session.start({ cwd: '/repo/sub', surface: 'terminal', isInteractive: true })
    await clock.advance(0)
    expect(runs.find(a => a[0] === 'sh' && (a[4] ?? '').includes('up -d'))).toBeDefined()
    expect(JSON.parse(files.get(`${DIR}/100.json`) ?? '{}')).toEqual({ projects: ['repo'] })
  })

  test('既にあるプロジェクトは会話を始めても up も記録もしない', async ($, on) => {
    const files = new Map<string, string>()
    const clock = mock.clock(on, { now: 0 })
    const runs = sessionEngine(on, files, ['repo'])
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
    await clock.advance(0)
    expect(runs.some(a => a[0] === 'sh' && (a[4] ?? '').includes('up -d'))).toBe(false)
    expect(files.size).toBe(0)
  })
})
