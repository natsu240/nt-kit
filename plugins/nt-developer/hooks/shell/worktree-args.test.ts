import type { On } from 'claude-code'
import { describe, expect, test, type Engine } from 'claude-code/testing'
import { memoryFs, pause, ran, stubEngine, stubRepo } from '../testing'
import { fillWorktreeName, formatArgs, parseArgs, pickLabelRule, sortVersionBranches, type WorktreeArgs } from './worktree-args'

describe('worktree.name を埋める', () => {
  test('label を <名前> に差し込む', () => {
    expect(fillWorktreeName('dev-yamada-<名前>', { label: 'keisei-matsudo' })).toBe('dev-yamada-keisei-matsudo')
  })

  test('label が接頭辞で始まっていれば削ってから差し込む', () => {
    expect(fillWorktreeName('dev-yamada-<名前>', { label: 'dev-yamada-keisei-matsudo' })).toBe('dev-yamada-keisei-matsudo')
  })

  test('issue を <番号> に差し込む', () => {
    expect(fillWorktreeName('issue-<番号>', { issue: 12 })).toBe('issue-12')
  })

  test('<名前> が先頭なら label をそのまま使う', () => {
    expect(fillWorktreeName('<名前>', { label: 'abc' })).toBe('abc')
  })
})

describe('引数の1行', () => {
  test('空白を含む引数だけをクォートし、同じ配列に戻せる', () => {
    const args = ['--repo', 'path:/Users/x/My Projects/repo', '--name', "a'b c", '--base-branch', 'main']
    expect(formatArgs(args)).toBe(`--repo 'path:/Users/x/My Projects/repo' --name 'a'\\''b c' --base-branch main`)
    expect(parseArgs(formatArgs(args))).toEqual(args)
  })
})

const CONFIG = { worktree: { baseBranch: 'develop', name: 'dev-yamada-<名前>' } }

const worktreeArgs = ($: Engine, input: Record<string, unknown>) => $.tool.call({ tool: 'mcp__nt-developer__worktree_args', ...input } as never)

describe('worktree_args の引数を組み立てる', () => {
  test('設定の name は今どおり連番を付ける', async ($, on) => {
    stubRepo(on, { config: CONFIG, refs: ['dev-yamada-a'] })
    expect((await worktreeArgs($, { label: 'a' })).result).toContain('--name dev-yamada-a-2 ')
  })

  test('worktree.use が false なら断る', async ($, on) => {
    stubRepo(on, { config: { worktree: { use: false } } })
    expect((await worktreeArgs($, { label: 'x' })).deny).toContain('worktree.use が false')
  })

  test('issue を渡すと、作るブランチの git 設定に Issue の番号を書く', async ($, on) => {
    const git: string[] = []
    stubRepo(on, { config: CONFIG, git })
    await worktreeArgs($, { label: 'a', issue: 7 })
    expect(git).toContain('git -C /repo config branch.dev-yamada-a.issue 7')
  })

  test('issue を渡さなければ、作るブランチの git 設定から前の Issue の番号を消す', async ($, on) => {
    const git: string[] = []
    stubRepo(on, { config: CONFIG, git })
    await worktreeArgs($, { label: 'a' })
    expect(git).toContain('git -C /repo config --unset branch.dev-yamada-a.issue')
  })

  test('<番号> を label で埋めようとしたら、Issue を作って番号を渡すよう案内する', async ($, on) => {
    stubRepo(on, { config: { worktree: { baseBranch: 'main', name: 'issue-<番号>' } } })
    expect((await worktreeArgs($, { label: 'x' })).deny).toContain('gh issue create で作ってその番号を渡せ')
  })
})

describe('handoff の新しいワークツリー', () => {
  test('worktree_args をツールとして呼んで組み立てた引数で作る', async ($, on) => {
    const orca: string[] = []
    stubRepo(on, { config: CONFIG, orca })
    const r = await $.tool.call({ tool: 'mcp__nt-developer__handoff', skill: 'plan', target: 't', new_worktree: true, label: 'x', issue: 3 } as never)
    expect(String(r.result)).toContain('ワークツリーを作って plan を起動させた: /w/x')
    expect(orca[0]).toContain('--name dev-yamada-x --base-branch develop --issue 3')
    expect(orca[0]).not.toContain('--agent')
    expect(orca[1]).toContain('orca agent launch --agent claude --worktree path:/w/x')
  })

  const RUNNER = '/w/x/.git/orca/setup-runner.sh'
  const WAIT = 'setupAgentStartupPolicy: wait-for-setup\n'

  /**
   * /w/x にセットアップの runner があり、pgrep は running 回だけ走っていると答え、終わった後のタブの tail に exit を出す。
   *
   * セットアップのタブの tail は最後の行だけで、runner を打った行は --cursor で先頭から読んだときだけ返す。orca・git は受けたコマンドを積む。
   */
  function setupRepo(on: On, opts: { exit?: string; running?: number; orcaYaml?: string }): { orca: string[]; git: string[] } {
    const orca: string[] = []
    const git: string[] = []
    let running = opts.running ?? 2
    let sent = false
    const terminal = (terminal: unknown) => ran(JSON.stringify({ ok: true, result: { terminal } }))
    const answer = (args: readonly string[]) => {
      const argv = args.join(' ')
      if (argv.includes('--git-path orca/setup-runner.sh')) return ran(`${RUNNER}\n`)
      if (args[0] === 'pgrep') return ran('', running-- > 0 ? 0 : 1)
      if (!argv.startsWith('orca terminal')) return undefined

      orca.push(argv)
      if (argv.startsWith('orca terminal list')) return ran(JSON.stringify({ ok: true, result: { terminals: [{ handle: 'other' }, { handle: 'setup' }] } }))
      if (argv.startsWith('orca terminal read --terminal other')) return terminal({ tail: ['$'] })
      if (argv.includes('--cursor')) return terminal({ tail: [`bash '${RUNNER}'`, 'npm install'] })

      if (argv.startsWith('orca terminal send')) {
        sent = true
        return ran('{"ok":true}')
      }

      return terminal({ tail: ['done', ...(sent && opts.exit !== undefined ? [`__NK_SETUP_EXIT__:${opts.exit}`] : [])], oldestCursor: 0 })
    }
    const files = { [RUNNER]: '', ...(opts.orcaYaml === undefined ? {} : { '/w/x/orca.yaml': opts.orcaYaml }) }
    stubRepo(on, { config: CONFIG, orca, git, files, answer })

    return { orca, git }
  }

  const handoffNew = ($: Engine) => $.tool.call({ tool: 'mcp__nt-developer__handoff', skill: 'plan', target: 't', new_worktree: true, label: 'x', issue: 3 } as never)

  /** 後ろで走る起動か持ち主への通知が終わるまで待つ。 */
  async function settled(orca: string[], git: string[]): Promise<void> {
    for (let i = 0; i < 200 && !orca.some(a => a.startsWith('orca agent launch')) && !git.some(a => a.startsWith('mv ')); i++) await pause(10)
  }

  test('wait-for-setup なら作ったらすぐ返し、セットアップが終了コード0で終わってから起動する', async ($, on) => {
    const { orca, git } = setupRepo(on, { exit: '0', orcaYaml: WAIT })
    const r = await handoffNew($)
    expect(String(r.result)).toContain('セットアップが終わってから plan の Claude を起動する')
    await settled(orca, git)
    const send = orca.findIndex(a => a.startsWith('orca terminal send --terminal setup'))
    expect(send).toBeGreaterThan(-1)
    expect(orca.findIndex(a => a.startsWith('orca agent launch'))).toBeGreaterThan(send)
  })

  test('セットアップが失敗したら起動せず、持ち主に知らせる', async ($, on) => {
    const { orca, git } = setupRepo(on, { exit: '2', orcaYaml: WAIT })
    await handoffNew($)
    await settled(orca, git)
    expect(orca.some(a => a.startsWith('orca agent launch'))).toBe(false)
    expect(git.some(a => a.startsWith('mv /home/u/.claude/state/owner-notify/queue/.'))).toBe(true)
  })

  test('終了コードを読めなければ起動せず、持ち主に知らせる', async ($, on) => {
    const { orca, git } = setupRepo(on, { orcaYaml: WAIT })
    await handoffNew($)
    await settled(orca, git)
    expect(orca.some(a => a.startsWith('orca agent launch'))).toBe(false)
    expect(git.some(a => a.startsWith('mv /home/u/.claude/state/owner-notify/queue/.'))).toBe(true)
  })

  test('wait-for-setup でないリポジトリはセットアップがあっても待たずに起動する', async ($, on) => {
    const { orca } = setupRepo(on, { exit: '0' })
    const r = await handoffNew($)
    expect(String(r.result)).toContain('起動させた: /w/x')
    expect(orca.some(a => a.startsWith('orca terminal'))).toBe(false)
  })

  test('wait-for-setup でもセットアップの無いリポジトリはタブを探さずに起動する', async ($, on) => {
    const orca: string[] = []
    const git: string[] = []
    stubRepo(on, { config: CONFIG, orca, git, files: { '/w/x/orca.yaml': WAIT } })
    await handoffNew($)
    await settled(orca, git)
    expect(orca.some(a => a.startsWith('orca terminal'))).toBe(false)
    expect(orca.some(a => a.startsWith('orca agent launch'))).toBe(true)
  })

  test('worktree_args が断ったら作らずにその理由を返す', async ($, on) => {
    const orca: string[] = []
    stubRepo(on, { config: { worktree: { use: false } }, orca })
    const r = await $.tool.call({ tool: 'mcp__nt-developer__handoff', skill: 'plan', target: 't', new_worktree: true, issue: 3 } as never)
    expect(String(r.result)).toContain('worktree.use が false')
    expect(orca).toEqual([])
  })

  test('implement は計画の skill を起動していなければ作らず、起動していれば作る', async ($, on) => {
    const orca: string[] = []
    stubRepo(on, { config: CONFIG, orca })
    on('tool.call', { tool: 'Skill' }, () => ({ result: '' }) as never)
    const call = () => $.tool.call({ tool: 'mcp__nt-developer__handoff', skill: 'implement', target: 't', new_worktree: true, label: 'x', issue: 3 } as never)
    expect(String((await call()).result)).toContain('nt-developer:plan')
    expect(orca).toEqual([])
    await $.tool.call({ tool: 'Skill', skill: 'nt-developer:implement' } as never)
    expect(String((await call()).result)).toContain('起動させた: /w/x')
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
  function repo(on: On, heads: string[], released: string[], ancestorOnly: string[] = [], local: Record<string, unknown> = config, prListFails = false) {
    stubEngine(on)
    memoryFs(on, new Map([['/main/claude.local.json', JSON.stringify(local)]]))
    on('session.cwd', () => ({ value: '/wt' }))
    on('process.run', ($, e) => {
      const args = e.argv.join(' ')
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
  }

  /** worktree_args ツールを呼び、返った結果を worktreeArgs の形に戻す。 */
  async function call($: Engine, label: string): Promise<WorktreeArgs> {
    const r = await worktreeArgs($, { label })
    return r.deny === undefined ? { ok: true, args: parseArgs(String(r.result)) } : { ok: false, message: r.deny }
  }

  test('hotfix- の label は staging から hotfix-<姓>-<残り> を作る', async ($, on) => {
    repo(on, ['dev-1.2.3'], [])
    expect(await call($, 'hotfix-foo')).toEqual({ ok: true, args: ['--repo', 'path:/main', '--name', 'hotfix-me-foo', '--base-branch', 'origin/staging'] })
  })

  test('それ以外は進行中の版から作る。最大の版がリリース済みなら次の未リリースの版を選ぶ', async ($, on) => {
    repo(on, ['dev-1.2.4', 'dev-1.2.5', 'dev-1.2.3'], ['dev-1.2.5', 'dev-1.2.3'])
    expect(await call($, 'foo')).toEqual({ ok: true, args: ['--repo', 'path:/main', '--name', 'dev-1.2.4-me-foo', '--base-branch', 'origin/dev-1.2.4'] })
  })

  test('master に取り込まれていてもマージ済み PR が無い版（作ったばかり）は進行中とみなす', async ($, on) => {
    repo(on, ['dev-1.2.5', 'dev-1.2.4'], [], ['dev-1.2.5'])
    expect(await call($, 'foo')).toEqual({ ok: true, args: ['--repo', 'path:/main', '--name', 'dev-1.2.5-me-foo', '--base-branch', 'origin/dev-1.2.5'] })
  })

  test('PR を問い合わせられなければ、リリース済みの版を選ばず問い合わせの失敗として断る', async ($, on) => {
    repo(on, ['dev-1.2.5'], ['dev-1.2.5'], [], config, true)
    expect(await call($, 'foo')).toMatchObject({ ok: false, message: expect.stringContaining('問い合わせられなかった') })
  })

  test('versionBranch.pattern が正規表現として読めなければ断る', async ($, on) => {
    repo(on, ['dev-1.2.5'], [], [], { ...config, worktree: { ...config.worktree, versionBranch: { pattern: '(', releaseBranch: 'master' } } })
    expect(await call($, 'foo')).toMatchObject({ ok: false, message: expect.stringContaining('正規表現として読めない') })
  })

  test('進行中の版が無ければ断る', async ($, on) => {
    repo(on, ['dev-1.2.3'], ['dev-1.2.3'])
    expect(await call($, 'foo')).toMatchObject({ ok: false, message: expect.stringContaining('リリースされていない版のブランチが無い') })
  })

  for (const label of ['Foo', 'foo_bar', '日本語', 'hotfix-']) {
    test(`削除の型に当たらない名前になる label（${label}）は断る`, async ($, on) => {
      repo(on, ['dev-1.2.3'], [])
      expect(await call($, label)).toMatchObject({ ok: false, message: expect.stringContaining('のどれにも当たらず') })
    })
  }

  test('labelRules も deletePatterns も無いリポジトリは今までどおり', async ($, on) => {
    repo(on, [], [], [], { worktree: { baseBranch: 'origin/develop', name: 'dev-me-<名前>' } })
    expect(await call($, 'Foo_x')).toEqual({ ok: true, args: ['--repo', 'path:/main', '--name', 'dev-me-Foo_x', '--base-branch', 'origin/develop'] })
  })
})
