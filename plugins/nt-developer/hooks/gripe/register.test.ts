import type { On } from 'claude-code'
import { describe, expect, mock, test, type Engine } from 'claude-code/testing'
import { ran, stubEngine } from '../testing'
import { requestName } from './register'

const HOME = '/home/u'
const REPO = `${HOME}/code/nt-kit`
const LAUNCH = { outcome: { kind: 'structured', handle: 'chat-1' }, prompt: { outcome: 'journaled' } }
const CREATED = JSON.stringify({ result: { worktree: { path: '/wt/gripe-1' }, launch: LAUNCH } })

/** orca と fs に答え、実行した orca の語と書いたファイルを返す。 */
function gripeEngine(on: On, options: { repos?: string[]; launch?: unknown } = {}) {
  mock.clock(on)
  mock.store(on)
  stubEngine(on)
  const runs: string[][] = []
  const written: Record<string, string> = {}
  on('env.get', ($, e) => ({ value: e.name === 'HOME' ? HOME : undefined }))
  on('fs.exists', ($, e) => ({ value: (options.repos ?? [REPO]).some(r => e.path === `${r}/.git`) }))
  on('fs.read', () => ({ value: '依頼:\n__REQUEST__\n' }))
  on('fs.write', ($, e) => {
    written[e.path] = e.text
    return { value: undefined }
  })
  on('process.run', ($, e) => {
    const argv = [...e.argv]
    runs.push(argv)
    const sub = argv.slice(1, 3).join(' ')
    if (sub === 'worktree create') return ran(JSON.stringify({ result: { worktree: { path: '/wt/gripe-1' }, launch: 'launch' in options ? options.launch : LAUNCH } }))
    return ran('{}')
  })
  on('tool.call', () => ({ result: '' }) as never)
  return { runs, written }
}

const submit = async ($: Engine, input: Record<string, unknown>) => String((await $.tool.call({ tool: 'mcp__nt-developer__gripe_submit', ...input } as never)).result)

describe('gripe_submit', () => {
  test('依頼の名前は JST の日時にする', () => {
    expect(requestName(Date.UTC(2026, 9, 18, 15, 4, 5))).toBe('gripe-20261019-000405')
  })

  test('依頼文を埋めた指示文を、Orca にワークツリーと一緒に起動させる Claude へ渡す', async ($, on) => {
    const { runs, written } = gripeEngine(on)
    const out = await submit($, { request: "## 何が不満か\n確認が多い'; touch pwn; #" })
    expect(out).toContain('ワークツリー: /wt/gripe-1')
    const [path, text] = Object.entries(written)[0] ?? []
    expect(path?.startsWith(`${HOME}/.claude/state/gripe/requests/gripe-`)).toBe(true)
    expect(text).toContain('確認が多い')
    const create = runs.find(a => a[1] === 'worktree' && a[2] === 'create') ?? []
    expect(create).toContain(`path:${REPO}`)
    expect(create.slice(create.indexOf('--agent'), create.indexOf('--prompt') + 2)).toEqual(['--agent', 'claude', '--model', 'opus', '--effort', 'medium', '--prompt', text])
    expect(create).not.toContain('--surface')
    expect(runs.filter(a => a[1] === 'terminal')).toEqual([])
  })

  const failures: [string, unknown][] = [
    ['Claude が起動しない', { outcome: {}, prompt: { outcome: 'journaled' } }],
    ['指示文が届かない', { outcome: { handle: 'chat-1' }, prompt: { outcome: 'not-delivered' } }],
    ['起動の結果が無い', undefined],
  ]
  const successes: [string, unknown][] = [
    ['ターミナルに指示文を渡した', { outcome: { kind: 'terminal', handle: 't1' }, prompt: { outcome: 'handed-to-terminal' } }],
    ['指示文の受け取りを確かめられない', { outcome: { kind: 'terminal', handle: 't1' }, prompt: { outcome: 'unconfirmed' } }],
  ]
  for (const [what, launch] of successes) {
    test(`${what}ならワークツリーを畳まない`, async ($, on) => {
      const { runs } = gripeEngine(on, { launch })
      expect(await submit($, { request: 'x' })).toContain('投げた:')
      expect(runs.some(a => a.join(' ').includes('orca worktree rm'))).toBe(false)
    })
  }

  for (const [what, launch] of failures) {
    test(`${what}ならワークツリーを畳む`, async ($, on) => {
      const { runs } = gripeEngine(on, { launch })
      expect(await submit($, { request: 'x' })).toContain('起動に失敗した')
      expect(runs.some(a => a.join(' ').includes('orca worktree rm'))).toBe(true)
    })
  }

  test('修正先が無ければ聞かせ、渡された修正先は保存して使う', async ($, on) => {
    const { runs } = gripeEngine(on, { repos: ['/src/plugins'] })
    expect(await submit($, { request: 'x' })).toContain('未設定')
    expect(await submit($, { request: 'x', repo: '/nope' })).toContain('見つからない')
    await submit($, { request: 'x', repo: '/src/plugins' })
    await submit($, { request: 'y' })
    expect(runs.filter(a => a[1] === 'worktree' && a[2] === 'create').map(a => a[4])).toEqual(['path:/src/plugins', 'path:/src/plugins'])
  })
})

/**
 * /app（origin は o/app）を開いたセッションで、修正先 REPO（origin は o/plugins）へ投げる場面に答える。
 *
 * answer は確認画面で選ぶ答え（undefined なら確認画面を閉じる）。聞かれた質問と orca の語を返す。
 */
function crossRepoEngine(on: On, answer: string | undefined, env: Record<string, string> = {}) {
  mock.clock(on)
  mock.store(on)
  stubEngine(on)
  const asked: string[] = []
  const orca: string[] = []
  const requests: string[] = []
  on('env.get', ($, e) => ({ value: e.name === 'HOME' ? HOME : env[e.name] }))
  on('session.cwd', () => ({ value: '/app' }))
  on('fs.exists', ($, e) => ({ value: e.path === `${REPO}/.git` }))
  on('fs.read', ($, e) => (e.path === '/app/docs/gripe body.md' ? { value: '## 何が不満か\n止まる' } : { value: '依頼:\n__REQUEST__\n' }))
  on('fs.write', ($, e) => {
    requests.push(e.text)
    return { value: undefined }
  })
  on('process.run', ($, e) => {
    const argv = e.argv.join(' ')
    if (e.argv[0] === 'orca') {
      orca.push(argv)
      if (argv.includes('worktree create')) return ran(CREATED)
      return ran(argv.includes('terminal create') ? JSON.stringify({ result: { terminal: { handle: 't1' } } }) : '{}')
    }
    const dir = e.argv[2] ?? ''
    const plugin = dir.startsWith(REPO) || dir.startsWith('/wt/plugins')
    if (argv.includes('--git-common-dir')) return ran(plugin ? `${REPO}/.git\n` : dir.startsWith('/other') ? '/other/.git\n' : '/app/.git\n')
    if (argv.includes('remote get-url')) return ran(plugin ? 'git@github.com:o/plugins.git\n' : 'git@github.com:o/app.git\n')
    return ran('')
  })
  on('tool.call', ($, e) => {
    const call = e as { tool: string; questions?: { question: string }[] }
    if (call.tool !== 'AskUserQuestion') return { result: '' } as never
    const question = call.questions?.[0]?.question ?? ''
    asked.push(question)
    if (answer === undefined) return { deny: '閉じた' } as never
    return { result: { questions: call.questions, answers: { [question]: answer } } } as never
  })
  return { asked, orca, requests }
}

const bashRun = async ($: Engine, command: string) => $.tool.call({ tool: 'Bash', command } as never)
const handoffRun = async ($: Engine, worktree: string) => $.tool.call({ tool: 'mcp__nt-developer__handoff', skill: 'plan', target: '直したいこと', worktree } as never)

describe('別リポジトリへの起票を gripe に差し替える', () => {
  test('プラグインのリポジトリへの gh issue create -R は、投げると答えたらコマンドと --body-file の中身を gripe に投げ、起票しなかったことを返す', async ($, on) => {
    const { asked, orca, requests } = crossRepoEngine(on, 'gripe で投げる')
    const command = `gh issue create -R 'o/plugins' --title t --body-file 'docs/gripe body.md'`
    const result = await bashRun($, command)
    expect(asked[0]).toContain('gripe で投げる？')
    expect(orca.some(a => a.startsWith('orca worktree create'))).toBe(true)
    expect(requests[0]).toContain(command)
    expect(requests[0]).toContain('止まる')
    expect(result.deny).toContain('Issue は起票せず')
    expect(result.deny).toContain('投げた: gripe-')
  })

  test('やめると答えたら、投げずに止める', async ($, on) => {
    const { orca } = crossRepoEngine(on, 'やめる')
    const result = await bashRun($, 'gh issue create --repo plugins --title t --body x')
    expect(result.deny).toContain('やめた')
    expect(orca).toEqual([])
  })

  test('無人実行では聞かずに、gripe skill を起動しろと止める', async ($, on) => {
    const { asked } = crossRepoEngine(on, 'gripe で投げる', { NT_UNATTENDED: '1' })
    const result = await bashRun($, 'gh issue create -R o/plugins --title t --body x')
    expect(asked).toEqual([])
    expect(result.deny).toContain('nt-developer:gripe を起動して')
  })

  test('確認画面を出せなければ、gripe skill を起動しろと止める', async ($, on) => {
    crossRepoEngine(on, undefined)
    expect((await bashRun($, 'gh issue create -R o/plugins --title t --body x')).deny).toContain('nt-developer:gripe を起動して')
  })

  test('プラグインでない別リポジトリへの起票は gripe に差し替えず、起票するかを聞く', async ($, on) => {
    const { asked, orca } = crossRepoEngine(on, 'やめる')
    const result = await bashRun($, 'gh issue create -R o/other --title t --body x')
    expect(asked).toHaveLength(1)
    expect(asked[0]).not.toContain('gripe')
    expect(orca).toEqual([])
    expect(result.deny).toContain('別リポジトリ（o/other）への起票をやめた')
  })

  test('今のリポジトリへの起票・繋がったコマンドは聞かない', async ($, on) => {
    const { asked } = crossRepoEngine(on, 'gripe で投げる')
    await bashRun($, 'gh issue create -R o/app --title t --body x')
    await bashRun($, 'gh issue create -R o/plugins --title t --body x && echo done')
    expect(asked).toEqual([])
  })
})

describe('別リポジトリへの handoff を gripe に差し替える', () => {
  test('プラグインのリポジトリへの handoff は、投げると答えたら gripe に投げる', async ($, on) => {
    const { asked, orca } = crossRepoEngine(on, 'gripe で投げる')
    const result = await handoffRun($, REPO)
    expect(asked[0]).toContain('plan を引き継ごうとしている')
    expect(String(result.result)).toContain('投げた: gripe-')
    expect(orca.some(a => a.startsWith('orca agent launch'))).toBe(false)
  })

  test('やめると答えたら起動しない', async ($, on) => {
    const { orca } = crossRepoEngine(on, 'やめる')
    expect((await handoffRun($, '/wt/plugins-1')).deny).toContain('やめた')
    expect(orca).toEqual([])
  })

  test('プラグインでない別リポジトリへの handoff は聞かずに止める', async ($, on) => {
    const { asked, orca } = crossRepoEngine(on, 'gripe で投げる')
    expect((await handoffRun($, '/other')).deny).toContain('違うリポジトリのワークツリー')
    expect([asked, orca]).toEqual([[], []])
  })

  test('同じリポジトリのワークツリーへの handoff は聞かずに起動する', async ($, on) => {
    const { asked, orca } = crossRepoEngine(on, 'gripe で投げる')
    await handoffRun($, '/app')
    expect(asked).toEqual([])
    expect(orca.some(a => a.startsWith('orca agent launch'))).toBe(true)
  })
})
