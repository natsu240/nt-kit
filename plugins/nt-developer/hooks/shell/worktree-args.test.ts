import type { On } from 'claude-code'
import { describe, expect, test, type Engine } from 'claude-code/testing'
import { memoryFs, ran, stubEngine, stubRepo } from '../testing'

const isolate = ($: Engine, from: string, name: string) => $.vcs.isolate({ name, from, for: 'session', base: 'fresh' })

/** worktree_start でワークツリーと新しい会話を作る。 */
const start = ($: Engine, name: string, prompt = '要約') => $.tool.call({ tool: 'mcp__nt-developer__worktree_start', name, prompt } as never)

const CREATED = '{"ok":true,"result":{"worktree":{"path":"/w/x"}}}'

/** orca worktree create の --repo から親・エージェントの指定の手前までと、決めたブランチ。断ったら message。 */
type Built = { ok: true; args: string[]; branch: string } | { ok: false; message: string }

async function built($: Engine, _from: string, name: string, orca: string[]): Promise<Built> {
  const r = await start($, name)
  if (r.deny !== undefined) return { ok: false, message: r.deny }
  const argv = (orca.at(-1) ?? '').split(' ')
  const end = argv.findIndex(a => a === '--parent-worktree' || a === '--agent')
  return { ok: true, args: argv.slice(argv.indexOf('create') + 1, end), branch: /ブランチ (\S+)）/.exec(String(r.result))?.[1] ?? '' }
}

import { fillWorktreeName, pickLabelRule, sortVersionBranches, unparentedCreate } from './worktree-args'

describe('worktree.name を埋める', () => {
  test('label を <名前> に差し込む', () => {
    expect(fillWorktreeName('dev-yamada-<名前>', 'keisei-matsudo')).toBe('dev-yamada-keisei-matsudo')
  })

  test('label が接頭辞で始まっていれば削ってから差し込む', () => {
    expect(fillWorktreeName('dev-yamada-<名前>', 'dev-yamada-keisei-matsudo')).toBe('dev-yamada-keisei-matsudo')
  })

  test('<名前> が先頭なら label をそのまま使う', () => {
    expect(fillWorktreeName('<名前>', 'abc')).toBe('abc')
  })
})

const CONFIG = { worktree: { baseBranch: 'develop', name: 'dev-yamada-<名前>' } }

describe('worktree_start で作るワークツリーと会話', () => {
  const answer = (argv: readonly string[]) => (argv[0] === 'orca' ? ran(CREATED) : undefined)

  test('Orca のワークツリーとチャットの会話を作り、設定の name に連番を付けたブランチで要約を渡す', async ($, on) => {
    const orca: string[] = []
    stubRepo(on, { config: CONFIG, refs: ['dev-yamada-a'], orca, answer: argv => { if (argv[0] === 'orca') orca.push(argv.join(' ')); return answer(argv) } })
    const r = await start($, 'a', '決めたこと')
    expect(String(r.result)).toContain('/w/x')
    expect(String(r.result)).toContain('dev-yamada-a-2')
    expect(orca.at(-1)).toContain('--name dev-yamada-a-2 --base-branch develop --parent-worktree path:/repo --agent claude --surface chat --prompt 決めたこと')
  })

  test('repo に別のリポジトリを渡すと、そのリポジトリにそこの設定で作り、そこの本体を親にする', async ($, on) => {
    const orca: string[] = []
    stubRepo(on, {
      config: CONFIG,
      files: { '/other/claude.local.json': JSON.stringify({ worktree: { baseBranch: 'origin/main', name: '<名前>' } }) },
      answer: argv => {
        if (argv[0] === 'orca') orca.push(argv.join(' '))
        if (argv[2]?.startsWith('/other') && argv.includes('--git-common-dir')) return ran('/other/.git\n')
        return answer(argv)
      },
    })
    const r = await $.tool.call({ tool: 'mcp__nt-developer__worktree_start', name: 'b', prompt: '要約', repo: '/other/sub' } as never)
    expect(r.deny).toBeUndefined()
    expect(orca.at(-1)).toContain('--repo path:/other --name b --base-branch origin/main --parent-worktree path:/other --agent claude')
  })

  test('repo が git のリポジトリでなければ断る', async ($, on) => {
    stubRepo(on, { config: CONFIG, answer: argv => (argv[2] === '/nowhere' ? ran('', 128) : answer(argv)) })
    const r = await $.tool.call({ tool: 'mcp__nt-developer__worktree_start', name: 'b', prompt: '要約', repo: '/nowhere' } as never)
    expect(r.deny).toContain('git のリポジトリではない')
  })

  test('名前か要約が空なら断る', async ($, on) => {
    stubRepo(on, { config: CONFIG, answer })
    expect((await start($, 'a', ' ')).deny).toContain('prompt に')
  })

  test('<名前> 以外の差し込み口が残る name は、<名前> だけの形に直すよう断る', async ($, on) => {
    stubRepo(on, { config: { worktree: { baseBranch: 'main', name: 'issue-<番号>' } }, answer })
    expect((await start($, 'x')).deny).toContain('<名前> だけを使う形に直せ')
  })

  test('orca が作れなければ断る', async ($, on) => {
    stubRepo(on, { config: CONFIG, answer: argv => (argv[0] === 'orca' ? ran('{"ok":false}') : undefined) })
    expect((await start($, 'a')).deny).toContain('orca worktree create が失敗した')
  })

  test('この会話で作ったワークツリーが残っているうちの2回目は、その会話へ渡すよう断り、separate: true なら作る', async ($, on) => {
    const orca: string[] = []
    stubRepo(on, { config: CONFIG, files: { '/w/x/.git': '' }, answer: argv => { if (argv[0] === 'orca') orca.push(argv.join(' ')); return answer(argv) } })
    expect((await start($, 'a')).deny).toBeUndefined()
    const second = await start($, 'b')
    expect(second.deny).toContain('この会話で作った /w/x（ブランチ dev-yamada-a）の会話がまだ動いている')
    expect(second.deny).toContain('separate: true')
    expect(orca).toHaveLength(1)
    const separate = await $.tool.call({ tool: 'mcp__nt-developer__worktree_start', name: 'b', prompt: '要約', separate: true } as never)
    expect(separate.deny).toBeUndefined()
    expect(orca).toHaveLength(2)
  })

  test('作ったワークツリーのフォルダが無くなっていれば、2回目も作る', async ($, on) => {
    const orca: string[] = []
    stubRepo(on, { config: CONFIG, answer: argv => { if (argv[0] === 'orca') orca.push(argv.join(' ')); return answer(argv) } })
    expect((await start($, 'a')).deny).toBeUndefined()
    expect((await start($, 'b')).deny).toBeUndefined()
    expect(orca).toHaveLength(2)
  })

  test('作ったワークツリーは再開で戻るよう会話と一緒に残す', async ($, on) => {
    const lasts = new Map<string, unknown>()
    stubRepo(on, { config: CONFIG, answer })
    on('state.set', async ($, e, next) => {
      lasts.set(e.key, e.lasts)
      return next(e)
    })
    await start($, 'a')
    expect(lasts.get('startedWorktrees')).toBe('transcript')
  })

  test('worktree の設定があるリポジトリの EnterWorktree は、worktree_start へ案内して断る', async ($, on) => {
    stubRepo(on, { config: CONFIG, answer })
    expect((await isolate($, '/repo', 'a')).deny).toContain('worktree_start')
  })
})

/** $.store を表で答え、送ったメッセージを積む。delivered が偽なら届かなかったことにする。 */
function stubParent(on: On, store: Map<string, unknown>, sent: { to: unknown; text: string }[], delivered = true): void {
  on('store.keys', () => ({ value: [...store.keys()] }))
  on('store.get', ($, e) => ({ value: store.get(e.key) }))
  on('store.set', ($, e) => {
    store.set(e.key, e.value)
    return { value: undefined }
  })
  on('store.delete', ($, e) => {
    store.delete(e.key)
    return { value: undefined }
  })
  on('tool.call', { tool: 'AskUserQuestion' }, () => ({ result: 'ユーザーに聞いた' }) as never)
  on('session.send', ($, e) => {
    sent.push({ to: e.to, text: e.text })
    return delivered ? { isDelivered: true } : { isDelivered: false, reason: 'gone' }
  })
}

const QUESTION = { questions: [{ question: 'どちらにする?', header: '方式', multiSelect: false, options: [{ label: 'A', description: '速い' }, { label: 'B', description: '安い' }] }] }

const ask = ($: Engine, extra: Record<string, unknown> = {}) => $.tool.call({ tool: 'AskUserQuestion', ...QUESTION, ...extra } as never)

describe('ワークツリーの会話の質問を親の会話へ回す', () => {
  test('worktree_start で作ったワークツリーのパスに、作った会話の ID を残し、フォルダが無くなった記録は消す', async ($, on) => {
    const store = new Map<string, unknown>([['worktreeParent:/gone', 'old']])
    stubRepo(on, { config: CONFIG, answer: argv => (argv[0] === 'orca' ? ran(CREATED) : undefined) })
    stubParent(on, store, [])
    expect((await start($, 'a')).deny).toBeUndefined()
    expect([...store]).toEqual([['worktreeParent:/w/x', 's1']])
  })

  test('親が残したワークツリーの会話の質問は、親へ送って止める', async ($, on) => {
    const sent: { to: unknown; text: string }[] = []
    stubRepo(on, { config: CONFIG })
    stubParent(on, new Map([['worktreeParent:/repo', 'parent-1']]), sent)
    const r = await ask($)
    expect(r.deny).toContain('このワークツリーを作った会話へ送った')
    expect(sent).toHaveLength(1)
    expect(sent[0]?.to).toEqual('parent-1')
    expect(sent[0]?.text).toContain('1. どちらにする?')
    expect(sent[0]?.text).toContain('  - A：速い')
    expect(sent[0]?.text).toContain('送り主へ SendMessage で答えを返せ')
  })

  test('親へ届かなければ止めず、ユーザーに聞かせる', async ($, on) => {
    const sent: { to: unknown; text: string }[] = []
    stubRepo(on, { config: CONFIG })
    stubParent(on, new Map([['worktreeParent:/repo', 'parent-1']]), sent, false)
    const r = await ask($)
    expect(sent).toHaveLength(1)
    expect(r.result).toBe('ユーザーに聞いた')
  })

  test('worktree_start で作っていないワークツリーの質問は送らない', async ($, on) => {
    const sent: { to: unknown; text: string }[] = []
    stubRepo(on, { config: CONFIG })
    stubParent(on, new Map([['worktreeParent:/other', 'parent-1']]), sent)
    const r = await ask($)
    expect(sent).toEqual([])
    expect(r.result).toBe('ユーザーに聞いた')
  })

  test('サブエージェントの質問は送らない', async ($, on) => {
    const sent: { to: unknown; text: string }[] = []
    stubRepo(on, { config: CONFIG })
    stubParent(on, new Map([['worktreeParent:/repo', 'parent-1']]), sent)
    expect((await ask($, { agentId: 'a1' })).result).toBe('ユーザーに聞いた')
    expect(sent).toEqual([])
  })
})

describe('label ごとの決まり', () => {
  const worktree = {
    name: 'issue-<番号>',
    baseBranch: 'main',
    labelRules: [
      { prefix: 'hotfix-', name: 'hotfix-me-<名前>', baseBranch: 'origin/staging' },
      { name: '<版>-me-<名前>', baseBranch: 'origin/<版>' },
    ],
  }

  test('最初に当たった決まりを使い、当たった接頭辞を label から削る', () => {
    expect(pickLabelRule(worktree, 'hotfix-foo')).toEqual({ name: 'hotfix-me-<名前>', baseBranch: 'origin/staging', label: 'foo' })
    expect(pickLabelRule(worktree, 'foo')).toEqual({ name: '<版>-me-<名前>', baseBranch: 'origin/<版>', label: 'foo' })
  })

  test('label が無い・決まりが無ければ worktree.name と baseBranch', () => {
    expect(pickLabelRule(worktree, undefined)).toEqual({ name: 'issue-<番号>', baseBranch: 'main' })
    expect(pickLabelRule({ name: 'x-<名前>', baseBranch: 'main' }, 'foo')).toEqual({ name: 'x-<名前>', baseBranch: 'main', label: 'foo' })
  })

  test('版のブランチを数字の大きい順に並べ、型に当たらないものは外す', () => {
    expect(sortVersionBranches(['dev-1.2.10', 'dev-1.2.9', 'dev-1.3.0', 'dev-1.3.0-me', 'develop'], /^dev-(\d+)\.(\d+)\.(\d+)$/)).toEqual(['dev-1.3.0', 'dev-1.2.10', 'dev-1.2.9'])
  })
})

describe('label ごとの決まりで組み立てる', () => {
  const config = {
    worktree: {
      baseBranch: 'origin/staging',
      name: 'hotfix-me-<名前>',
      labelRules: [
        { prefix: 'hotfix-', name: 'hotfix-me-<名前>', baseBranch: 'origin/staging' },
        { name: '<版>-me-<名前>', baseBranch: 'origin/<版>' },
      ],
      versionBranch: { pattern: '^dev-(\\d+)\\.(\\d+)\\.(\\d+)$', releaseBranch: 'master' },
    },
    branchCleanup: { deletePatterns: ['^dev-\\d+\\.\\d+\\.\\d+-[a-z]+-[a-z0-9][a-z0-9-]*$', '^hotfix-[a-z]+-[a-z0-9][a-z0-9-]*$'] },
  }

  /** origin に heads があり、released の版はリリース済み、ancestorOnly の版は master に取り込まれているがマージ済み PR は無いとして答える。prListFails なら gh pr list を失敗させる。 */
  function repo(on: On, heads: string[], released: string[], ancestorOnly: string[] = [], local: Record<string, unknown> = config, prListFails = false): string[] {
    const orca: string[] = []
    stubEngine(on)
    memoryFs(on, new Map([['/main/claude.local.json', JSON.stringify(local)]]))
    on('session.cwd', () => ({ value: '/wt' }))
    on('process.run', ($, e) => {
      const args = e.argv.join(' ')
      if (e.argv[0] === 'orca') {
        orca.push(args)
        return ran(CREATED)
      }
      if (args.includes('--git-common-dir')) return ran('/main/.git\n')
      if (args.includes('ls-remote --heads origin')) return ran(heads.map(h => `0000\trefs/heads/${h}`).join('\n'))
      if (args.includes('remote get-url')) return ran('')
      const ancestor = /--is-ancestor origin\/(\S+)/.exec(args)?.[1]
      if (ancestor !== undefined) return ran('', released.includes(ancestor) || ancestorOnly.includes(ancestor) ? 0 : 1)
      const head = /pr list --head (\S+)/.exec(args)?.[1]
      if (head !== undefined) return prListFails ? ran('', 1) : ran(released.includes(head) ? '1\n' : '0\n')
      if (args.includes('show-ref')) return ran('', 1)

      return ran('')
    })

    return orca
  }

  test('hotfix- の label は staging から hotfix-<姓>-<残り> を作る', async ($, on) => {
    const orca = repo(on, ['dev-1.2.3'], [])
    expect(await built($, '/wt', 'hotfix-foo', orca)).toEqual({ ok: true, args: ['--repo', 'path:/main', '--name', 'hotfix-me-foo', '--base-branch', 'origin/staging'], branch: 'hotfix-me-foo' })
  })

  test('それ以外は進行中の版から作る。最大の版がリリース済みなら次の未リリースの版を選ぶ', async ($, on) => {
    const orca = repo(on, ['dev-1.2.4', 'dev-1.2.5', 'dev-1.2.3'], ['dev-1.2.5', 'dev-1.2.3'])
    expect(await built($, '/wt', 'foo', orca)).toEqual({ ok: true, args: ['--repo', 'path:/main', '--name', 'dev-1.2.4-me-foo', '--base-branch', 'origin/dev-1.2.4'], branch: 'dev-1.2.4-me-foo' })
  })

  test('master に取り込まれていてもマージ済み PR が無い版（作ったばかり）は進行中とみなす', async ($, on) => {
    const orca = repo(on, ['dev-1.2.5', 'dev-1.2.4'], [], ['dev-1.2.5'])
    expect(await built($, '/wt', 'foo', orca)).toEqual({ ok: true, args: ['--repo', 'path:/main', '--name', 'dev-1.2.5-me-foo', '--base-branch', 'origin/dev-1.2.5'], branch: 'dev-1.2.5-me-foo' })
  })

  test('PR を問い合わせられなければ、リリース済みの版を選ばず問い合わせの失敗として断る', async ($, on) => {
    const orca = repo(on, ['dev-1.2.5'], ['dev-1.2.5'], [], config, true)
    expect(await built($, '/wt', 'foo', orca)).toMatchObject({ ok: false, message: expect.stringContaining('問い合わせられなかった') })
  })

  test('versionBranch.pattern が正規表現として読めなければ断る', async ($, on) => {
    const orca = repo(on, ['dev-1.2.5'], [], [], { ...config, worktree: { ...config.worktree, versionBranch: { pattern: '(', releaseBranch: 'master' } } })
    expect(await built($, '/wt', 'foo', orca)).toMatchObject({ ok: false, message: expect.stringContaining('正規表現として読めない') })
  })

  test('進行中の版が無ければ断る', async ($, on) => {
    const orca = repo(on, ['dev-1.2.3'], ['dev-1.2.3'])
    expect(await built($, '/wt', 'foo', orca)).toMatchObject({ ok: false, message: expect.stringContaining('リリースされていない版のブランチが無い') })
  })

  for (const label of ['Foo', 'foo_bar', '日本語', 'hotfix-']) {
    test(`削除の型に当たらない名前になる label（${label}）は断る`, async ($, on) => {
      const orca = repo(on, ['dev-1.2.3'], [])
      expect(await built($, '/wt', label, orca)).toMatchObject({ ok: false, message: expect.stringContaining('のどれにも当たらず') })
    })
  }

  test('labelRules も deletePatterns も無いリポジトリは今までどおり', async ($, on) => {
    const orca = repo(on, [], [], [], { worktree: { baseBranch: 'origin/develop', name: 'dev-me-<名前>' } })
    expect(await built($, '/wt', 'Foo_x', orca)).toEqual({ ok: true, args: ['--repo', 'path:/main', '--name', 'dev-me-Foo_x', '--base-branch', 'origin/develop'], branch: 'dev-me-Foo_x' })
  })
})

describe('別のリポジトリへの orca worktree create の親', () => {
  const REPOS = '{"ok":true,"result":{"repos":[{"id":"r-1","path":"/other","displayName":"other"},{"id":"r-0","path":"/repo","displayName":"repo"}]}}'

  /** /repo の会話から Bash でコマンドを流し、後ろへ回ったコマンドを返す。/other は別のリポジトリの本体、/other-wt はそのワークツリー。 */
  async function passed($: Engine, on: On, command: string): Promise<{ command: string | undefined; deny: string | undefined }> {
    stubRepo(on, {
      answer: argv => {
        const args = argv.join(' ')
        if (argv[0] === 'orca' && argv[1] === 'repo') return ran(REPOS)
        if ((args.includes('/other ') || args.includes('/other-wt ')) && args.includes('--git-common-dir')) return ran('/other/.git\n')
        return undefined
      },
    })
    let ran_: string | undefined
    on('tool.call', ($, e) => {
      ran_ = (e as { command?: string }).command
      return { result: { stdout: '', stderr: '', interrupted: false } } as never
    })
    const r = await $.tool.call({ tool: 'Bash', command } as never)
    return { command: ran_, deny: r.deny }
  }

  for (const [title, command, expected] of [
    ['path: で別のリポジトリを指せば、その本体を親にする', 'orca worktree create --repo path:/other --name x --json', "orca worktree create --parent-worktree 'path:/other' --repo path:/other --name x --json"],
    ['path: がワークツリーでも、その本体を親にする', 'orca worktree create --repo=path:/other-wt --name x', "orca worktree create --parent-worktree 'path:/other' --repo=path:/other-wt --name x"],
    ['id: で指せば Orca のリポジトリの一覧の本体を親にする', 'orca worktree create --repo id:r-1 --name x', "orca worktree create --parent-worktree 'path:/other' --repo id:r-1 --name x"],
    ['name: で指せば Orca のリポジトリの一覧の本体を親にする', 'cd /tmp && orca worktree create --repo name:other --name x --prompt "a b"', "cd /tmp && orca worktree create --parent-worktree 'path:/other' --repo name:other --name x --prompt \"a b\""],
    ['今のリポジトリを指せば触らない', 'orca worktree create --repo path:/repo --name x', 'orca worktree create --repo path:/repo --name x'],
    ['--repo が無ければ触らない', 'orca worktree create --name x', 'orca worktree create --name x'],
    ['--parent-worktree を付けていれば触らない', 'orca worktree create --repo path:/other --parent-worktree active --name x', 'orca worktree create --repo path:/other --parent-worktree active --name x'],
    ['--no-parent を付けていれば触らない', 'orca worktree create --repo path:/other --no-parent --name x', 'orca worktree create --repo path:/other --no-parent --name x'],
    ['Orca の一覧に無いリポジトリなら触らない', 'orca worktree create --repo name:nothing --name x', 'orca worktree create --repo name:nothing --name x'],
    ['クォートの中に書いただけなら触らない', "echo 'orca worktree create --repo path:/other'", "echo 'orca worktree create --repo path:/other'"],
  ] as const) {
    test(title, async ($, on) => {
      expect((await passed($, on, command)).command).toBe(expected)
    })
  }

  test('書き換える対象でも、Bash の検査で止まるコマンドは流さない', async ($, on) => {
    const r = await passed($, on, 'orca worktree create --repo path:/other --name x && git worktree add /tmp/y')
    expect(r.deny).toBeDefined()
    expect(r.command).toBeUndefined()
  })

  test('--repo の値と差し込む位置を取る', () => {
    expect(unparentedCreate('orca worktree create --repo path:/a --name x')).toEqual({ repo: 'path:/a', at: 20 })
    expect(unparentedCreate('orca worktree create --name x')).toBeUndefined()
  })
})
