import type { On } from 'claude-code'
import { describe, expect, mock, test, type Engine } from 'claude-code/testing'
import { stripDetails } from './search'

const CONFIG = '/home/u/.claude/plugin-release-watch.json'
const CONFIG_BODY = JSON.stringify({ watch: { owner: 'o', repo: 'w' }, target: { owner: 'o', repo: 't', path: '/code/t' }, label: 'l' })

type Result = { value: { exitCode: number; stdout: string; stderr: string; isStdoutTruncated: boolean; isStderrTruncated: boolean } }

const ok = (stdout: string): Result => ({ value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
const fail = (stderr: string): Result => ({ value: { exitCode: 1, stdout: '', stderr, isStdoutTruncated: false, isStderrTruncated: false } })

type Options = { config?: string; hits?: Record<string, number[]>; searchFails?: boolean }

/**
 * 番号から Issue の中身を作る。
 */
function issue(number: number): Record<string, unknown> {
  return {
    number,
    title: `t${number}`,
    state: 'CLOSED',
    stateReason: 'NOT_PLANNED',
    body: `## 取り込み候補\n\n### 1. x\n\n<details>\n<summary>詳細</summary>\n\n- 長い比較\n\n</details>\n\n## 追記\n\n見送り${number}`,
    comments: [{ body: 'こちらで済んでいる' }, { body: ' ' }],
  }
}

/**
 * 設定ファイル・gh search issues（語ごとの当たり）・gh issue view に答え、実行したコマンドと登録した道具を返す。
 */
function setUp(on: On, { config = CONFIG_BODY, hits = {}, searchFails = false }: Options = {}): { ran: string[]; registered: string[] } {
  const ran: string[] = []
  const registered: string[] = []
  mock.env(on, { HOME: '/home/u' })
  on('fs.exists', ($, e) => ({ value: config !== '' && e.path === CONFIG }))
  on('fs.read', ($, e) => {
    if (config === '' || e.path !== CONFIG) throw new Error('ENOENT')

    return { value: config } as never
  })
  on('process.run', ($, e) => {
    const argv = [...e.argv]
    ran.push(argv.join(' '))
    if (argv[1] === 'search') return searchFails ? fail('HTTP 403') : ok(JSON.stringify((hits[argv.at(-1) ?? ''] ?? []).map(number => ({ number }))))

    return ok(JSON.stringify(issue(Number(argv[3]))))
  })
  on('tool.register', ($, e) => {
    registered.push(e.name)

    return { value: { tool: e.name } } as never
  })
  on('tool.call', () => ({ result: '' }) as never)

  return { ran, registered }
}

async function call($: Engine, keywords?: unknown): Promise<string> {
  return String((await $.tool.call({ tool: 'mcp__nt-setup__issue_history', keywords } as never)).result)
}

describe('issue_history', () => {
  test('語ごとに起票先の全 Issue を探し、重ならない Issue の折りたたみを落とした本文とコメントを返す', async ($, on) => {
    const { ran } = setUp(on, { hits: { 探索役: [1309, 1399], 並列: [1399, 1660] } })
    const result = JSON.parse(await call($, ['探索役', ' 並列 ', ''])) as { number: number; stateReason: string; body: string; comments: string[] }[]

    expect(ran.slice(0, 2)).toEqual([
      'gh search issues -R o/t --match title,body,comments --limit 5 --json number -- 探索役',
      'gh search issues -R o/t --match title,body,comments --limit 5 --json number -- 並列',
    ])
    expect(result.map(r => r.number)).toEqual([1309, 1399, 1660])
    expect(result[0]?.stateReason).toBe('NOT_PLANNED')
    expect(result[0]?.body).toBe('## 取り込み候補\n\n### 1. x\n\n## 追記\n\n見送り1309')
    expect(result[0]?.comments).toEqual(['こちらで済んでいる'])
  })

  test('当たりは全部で10件までにする', async ($, on) => {
    setUp(on, { hits: { a: [1, 2, 3, 4, 5], b: [6, 7, 8, 9, 10], c: [11, 12] } })

    expect((JSON.parse(await call($, ['a', 'b', 'c'])) as unknown[]).length).toBe(10)
  })

  test('検索が失敗したら理由を返す', async ($, on) => {
    setUp(on, { searchFails: true })

    expect(await call($, ['a'])).toBe('「a」で Issue を探せなかった: HTTP 403')
  })

  test('語が無ければ gh を打たずに理由を返す', async ($, on) => {
    const { ran } = setUp(on)

    expect(await call($)).toContain('keywords')
    expect(ran).toEqual([])
  })

  test('設定に起票先が無ければ gh を打たずに理由を返す', async ($, on) => {
    const { ran } = setUp(on, { config: JSON.stringify({ label: 'l' }) })

    expect(await call($, ['a'])).toContain('target.owner・target.repo が揃っていない')
    expect(ran).toEqual([])
  })
})

/**
 * 人の見ていないセッションを開き、mod の開始の処理で道具を登録させる。
 */
async function start($: Engine, on: On): Promise<void> {
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('store.get', () => ({ value: undefined }))
  on('fs.list', () => ({ value: [] }))
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: false })
}

describe('登録', () => {
  test('監視の設定ファイルがあれば登録する', async ($, on) => {
    const { registered } = setUp(on)
    await start($, on)

    expect(registered).toContain('issue_history')
  })

  test('監視の設定ファイルが無ければ登録しない', async ($, on) => {
    const { registered } = setUp(on, { config: '' })
    await start($, on)

    expect(registered).not.toContain('issue_history')
  })
})

describe('折りたたみの除去', () => {
  test('「詳細」の折りたたみを全部落とし、外の文は残す', () => {
    const detail = '<details>\n<summary>詳細</summary>\n\n- 比較\n\n</details>'

    expect(stripDetails(`a\n\n${detail}\n\nb\n\n${detail}\n\nc`)).toBe('a\n\nb\n\nc')
  })

  test('ほかの summary の折りたたみは残す', () => {
    const body = 'a\n\n<details>\n<summary>採らなかった案</summary>\n\n- 捨てた理由\n\n</details>'

    expect(stripDetails(body)).toBe(body)
  })

  test('文中に書いた `<details>` から先を消さない', () => {
    const body = '`<details><summary>` での折りたたみに合わせる\n\n続きの文\n\n</details>'

    expect(stripDetails(body)).toBe(body)
  })
})
