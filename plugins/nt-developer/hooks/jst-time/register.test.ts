import { describe, expect, test, type Engine } from 'claude-code/testing'
import { memoryFs, ran, stubEngine } from '../testing'
import { callsApiCli, toJst } from './register'

const bash = async ($: Engine, command: string) => $.tool.call({ tool: 'Bash', command } as never)

describe('API の UTC の時刻を JST にする', () => {
  test('時刻を表すキーの値を同じ時刻の +09:00 にし、日付の繰り上がりと小数秒を保つ', () => {
    expect(toJst('{"createdAt": "2026-11-25T13:51:43Z"}')).toBe('{"createdAt": "2026-11-25T22:51:43+09:00"}')
    expect(toJst('"updated_at":"2026-12-31T20:00:00.123Z"')).toBe('"updated_at":"2027-01-01T05:00:00.123+09:00"')
    expect(toJst('"StartTime": "2026-11-25T13:51:43.000001+00:00"')).toBe('"StartTime": "2026-11-25T22:51:43.000001+09:00"')
    expect(toJst('"CreationDate": "2026-11-25T13:51:43+0000"')).toBe('"CreationDate": "2026-11-25T22:51:43+09:00"')
  })

  test('本文・差分・時刻でないキー・UTC 以外の時刻は変えない', () => {
    expect(toJst('"body": "ログ 2026-11-25T13:51:43Z を見た"')).toBe('"body": "ログ 2026-11-25T13:51:43Z を見た"')
    expect(toJst('"body": "2026-11-25T13:51:43Z"')).toBe('"body": "2026-11-25T13:51:43Z"')
    expect(toJst('+ deployed 2026-11-25T13:51:43Z')).toBe('+ deployed 2026-11-25T13:51:43Z')
    expect(toJst('"createdAt": "2026-11-25T13:51:43+09:00"')).toBe('"createdAt": "2026-11-25T13:51:43+09:00"')
  })

  test('gh・aws・curl をコマンドとして実行するときだけ対象にする', () => {
    expect(callsApiCli('gh pr view 1 --json createdAt')).toBe(true)
    expect(callsApiCli('AWS_PROFILE=dev aws logs tail g')).toBe(true)
    expect(callsApiCli('cd /x && curl -s https://example.com')).toBe(true)
    expect(callsApiCli('for i in 1 2; do gh run view $i; done')).toBe(true)
    expect(callsApiCli('cat a.json')).toBe(false)
    expect(callsApiCli('grep -n "gh pr view" a.md')).toBe(false)
    expect(callsApiCli('git log --format=%cI')).toBe(false)
  })

  test('gh の出力の stdout と stderr を書き換え、cat の出力は変えない', async ($, on) => {
    stubEngine(on)
    on('env.get', () => ({ value: undefined }))
    on('session.cwd', () => ({ value: '/repo' }))
    on('process.run', () => ran(''))
    const utc = '"createdAt":"2026-11-25T13:51:43Z"'
    const jst = '"createdAt":"2026-11-25T22:51:43+09:00"'
    on('tool.call', () => ({ result: { stdout: utc, stderr: utc, interrupted: false } }) as never)
    expect((await bash($, 'gh pr view 1 --json createdAt')).result).toEqual({ stdout: jst, stderr: jst, interrupted: false })
    expect((await bash($, 'cat a.json')).result).toEqual({ stdout: utc, stderr: utc, interrupted: false })
  })

  test('ファイルへ逃がした長い出力も書き換え、読めないファイルは放っておく', async ($, on) => {
    stubEngine(on)
    const files = new Map([['/tmp/out.txt', '"createdAt":"2026-11-25T13:51:43Z"']])
    memoryFs(on, files)
    on('env.get', () => ({ value: undefined }))
    on('session.cwd', () => ({ value: '/repo' }))
    on('process.run', () => ran(''))
    let path = '/tmp/out.txt'
    on('tool.call', () => ({ result: { stdout: '', stderr: '', interrupted: false, persistedOutputPath: path } }) as never)
    await bash($, 'gh api repos/o/r/issues')
    expect(files.get('/tmp/out.txt')).toBe('"createdAt":"2026-11-25T22:51:43+09:00"')
    path = '/tmp/missing.txt'
    expect((await bash($, 'gh api repos/o/r/issues')).result).toEqual({ stdout: '', stderr: '', interrupted: false, persistedOutputPath: '/tmp/missing.txt' })
    expect(files.has('/tmp/missing.txt')).toBe(false)
  })
})
