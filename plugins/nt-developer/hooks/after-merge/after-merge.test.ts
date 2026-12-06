import type { On } from 'claude-code'
import { describe, expect, mock, test, type Engine } from 'claude-code/testing'
import { DELEGATED_AUTHOR, ran, stubEngine } from '../testing'
import { openVerificationItems } from './judge'

type World = { files: Record<string, string>; dirs: Set<string>; runs: string[]; remoteHeads?: string[]; orcaFails?: string[]; dirty?: boolean; issue?: string }

/** 本体のチェックアウト /main と、そのワークツリー /wt を作る。world.issue があればブランチを Issue #7 に紐付け、その本文を計画として返す。 */
function repoEngine(on: On, world: World, gh: (args: string) => string | undefined = () => undefined, env: Record<string, string> = {}) {
  stubEngine(on)
  on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : env[e.name] }))
  on('session.cwd', () => ({ value: '/wt' }))
  on('fs.exists', ($, e) => ({ value: world.dirs.has(e.path) || world.files[e.path] !== undefined }))
  on('fs.read', ($, e) => {
    const text = world.files[e.path]
    return text === undefined ? { deny: 'ENOENT' } : { value: text }
  })
  on('fs.write', ($, e) => {
    world.files[e.path] = e.text
    return { value: undefined }
  })
  on('process.run', ($, e) => {
    const env = e.argv[0] === 'sh' ? Object.entries(e.init?.env ?? {}).map(([k, v]) => ` ${k}=${v}`).join('') : ''
    world.runs.push(e.argv.join(' ') + env)
    const argv = e.argv[0] === 'env' ? e.argv.slice(e.argv.indexOf('orca')) : e.argv
    if (argv[0] === 'git') {
      const args = argv.slice(3).join(' ')
      if (args.includes('--show-toplevel')) return ran('/wt\n')
      if (args.includes('--git-common-dir')) return ran('/main/.git\n')
      if (args === 'symbolic-ref --short HEAD') return ran('feature/ABC-1-x\n')
      if (args === 'config --get branch.feature/ABC-1-x.issue') return ran(world.issue === undefined ? '' : '7\n')
      if (args === 'status --porcelain' && world.dirty === true) return ran(' M a.ts\n')
      const lsRemote = /^ls-remote --heads origin refs\/heads\/(\S+)$/.exec(args)?.[1]
      if (lsRemote !== undefined) return ran(world.remoteHeads?.includes(lsRemote) ? `0000\trefs/heads/${lsRemote}\n` : '')
      return ran('')
    }
    if (argv[0] === 'gh') {
      if (world.issue !== undefined && argv.slice(1, 4).join(' ') === 'issue view 7') return ran(world.issue)
      const out = gh(argv.slice(1).join(' '))
      return out === undefined ? ran('', 1) : ran(out)
    }
    if (argv[0] === 'pwd') return ran(`${e.init?.cwd ?? ''}\n`)
    if (argv[0] === 'orca') {
      if (world.orcaFails?.includes(argv[2] ?? '')) return ran('{"ok":false}')
      return ran(argv[2] === 'ps' ? '{"ok":true,"result":{"worktrees":[{"path":"/wt","liveTerminalCount":1}]}}' : '{"ok":true,"result":{}}')
    }
    return ran('')
  })
}

/** 呼び出し元の環境変数を外し、切り離した処理で /wt を畳んだか。 */
const foldedWt = (runs: string[]) =>
  runs.some(r => r.startsWith("sh -c nohup sh -c 'env -u ORCA_TERMINAL_HANDLE -u ORCA_PANE_KEY -u ORCA_AGENT_SESSION_ID orca worktree rm") && r.includes('--run-hooks') && r.endsWith('WORKTREE=/wt PROJECT='))

/** 自分の PR 12 として gh に答え、マージは成功させてマージ済みと答える。 */
const myPr = (args: string) => {
  if (/^pr view 12 (-R \S+ )?--json author/.test(args) || args.startsWith('api user')) return 'me'
  if (args.startsWith('pr view 12 --json state')) return 'MERGED'
  return args.startsWith('pr merge 12') ? '' : undefined
}

const bash = (stdout: string, gitOperation?: unknown) => ({ result: { stdout, stderr: '', interrupted: false, ...(gitOperation ? { gitOperation } : {}) } })

/** Bash に流れたコマンドを world.runs に残して答える。 */
function recordBash(on: On, world: World) {
  on('tool.call', ($, e) => {
    if (e.tool === 'Bash') world.runs.push((e as { command?: string }).command ?? '')
    return bash('') as never
  })
}

async function runBash($: Engine, command: string) {
  return $.tool.call({ tool: 'Bash', command } as never)
}

/** Bash の結果と知らせを1つの文にする。差し替えたマージは結果の stdout に、流したコマンドへの知らせは context に載る。 */
function shown(result: { result?: unknown; context?: readonly string[] }): string {
  return [(result.result as { stdout?: string } | undefined)?.stdout ?? '', ...(result.context ?? [])].join('\n')
}

describe('マージの実行', () => {
  const reviewing = (): World => ({ files: {}, dirs: new Set(), runs: [] as string[] })

  test('pr_merge はマージコミット方式でマージし、後始末を裏で始める', async ($, on) => {
    const world = reviewing()
    repoEngine(on, world, myPr)
    recordBash(on, world)
    await $.tool.call({ tool: 'Skill', skill: 'review' } as never)
    const result = await $.tool.call({ tool: 'mcp__nt-developer__pr_merge', pr: 12, delete_branch: true } as never)
    expect(world.runs).toContain('gh pr merge 12 --merge --delete-branch')
    expect(String(result.result)).toContain('裏で始めた')
  })

  for (const [title, config, review, expected] of [
    ['merge.admin で Approve 必須のルールだけなら --admin を付ける', { merge: { admin: true } }, { reviewDecision: 'REVIEW_REQUIRED', reviewRequests: [], latestReviews: [] }, 'gh pr merge 12 --merge --admin'],
    ['merge.admin でも reviewer 付きなら --admin を付けない', { merge: { admin: true } }, { reviewDecision: 'REVIEW_REQUIRED', reviewRequests: [{ login: 'reviewer-a' }], latestReviews: [] }, 'gh pr merge 12 --merge'],
    ['merge.admin が無ければ --admin を付けない', {}, { reviewDecision: 'REVIEW_REQUIRED', reviewRequests: [], latestReviews: [] }, 'gh pr merge 12 --merge'],
  ] as const) {
    test(`pr_merge は ${title}`, async ($, on) => {
      const world = reviewing()
      world.files['/main/claude.local.json'] = JSON.stringify(config)
      repoEngine(on, world, args => (args.startsWith('pr view 12 --json author,reviewDecision') ? JSON.stringify({ author: { login: 'me' }, ...review }) : myPr(args)))
      recordBash(on, world)
      await $.tool.call({ tool: 'Skill', skill: 'review' } as never)
      await $.tool.call({ tool: 'mcp__nt-developer__pr_merge', pr: 12 } as never)
      expect(world.runs.filter(r => r.startsWith('gh pr merge'))).toEqual([expected])
    })
  }

  /** claude.local.json に deletePatterns を書き、PR 12 の head を branch として pr_merge でマージする。fork なら head を別のリポジトリにし、viewFails なら head の問い合わせを失敗させる。 */
  async function mergeWithCleanup($: Engine, on: On, branch: string, remoteHeads: string[], patterns: string[] = ['^dev-[a-z]+-.+$'], fork = false, viewFails = false) {
    const world = { ...reviewing(), remoteHeads }
    world.files['/main/claude.local.json'] = JSON.stringify({ branchCleanup: { deletePatterns: patterns } })
    const head = JSON.stringify({ headRefName: branch, headRepository: { name: 'r' }, headRepositoryOwner: { login: fork ? 'someone' : 'o' }, isCrossRepository: fork })
    const answer = (args: string) => {
      if (args.startsWith('pr view 12 --json headRefName,headRepository')) return viewFails ? undefined : head
      return args.startsWith('api -X DELETE') ? '' : myPr(args)
    }
    repoEngine(on, world, answer)
    on('tool.call', () => bash('') as never)
    await $.tool.call({ tool: 'Skill', skill: 'review' } as never)
    const result = await $.tool.call({ tool: 'mcp__nt-developer__pr_merge', pr: 12 } as never)
    return { deletes: world.runs.filter(r => r.startsWith('gh api -X DELETE')), result: String(result.result) }
  }

  test('pr_merge の後、deletePatterns に当たり origin に残る head のリモートブランチを消す', async ($, on) => {
    const { deletes, result } = await mergeWithCleanup($, on, 'dev-yamada-foo', ['dev-yamada-foo'])
    expect(deletes).toEqual(['gh api -X DELETE repos/o/r/git/refs/heads/dev-yamada-foo'])
    expect(result).toContain('リモートブランチ dev-yamada-foo を消しました')
  })

  for (const [title, branch, remote, patterns] of [
    ['型に当たらない', 'develop', ['develop'], undefined],
    ['origin に既に無い', 'dev-yamada-foo', [], undefined],
    ['正規表現が壊れている', 'dev-yamada-foo', ['dev-yamada-foo'], ['(']],
  ] as const) {
    test(`pr_merge の後でも、${title}ならリモートブランチを消さず何も言わない`, async ($, on) => {
      const { deletes, result } = await mergeWithCleanup($, on, branch, [...remote], patterns === undefined ? undefined : [...patterns])
      expect(deletes).toEqual([])
      expect(result).not.toContain('リモートブランチ')
    })
  }

  test('fork から出した PR は、型に当たっても消さない', async ($, on) => {
    const { deletes } = await mergeWithCleanup($, on, 'dev-yamada-foo', ['dev-yamada-foo'], undefined, true)
    expect(deletes).toEqual([])
  })

  test('head を問い合わせられなければ、消さずに手動で確かめるよう知らせる', async ($, on) => {
    const { deletes, result } = await mergeWithCleanup($, on, 'dev-yamada-foo', ['dev-yamada-foo'], undefined, false, true)
    expect(deletes).toEqual([])
    expect(result).toContain('head ブランチを確かめられず')
  })

  test('pr_merge は Bash と同じ検査で止め、マージしない', async ($, on) => {
    const world = reviewing()
    repoEngine(on, world, args => (args.startsWith('pr view 40 --json author') ? 'someone' : myPr(args)))
    recordBash(on, world)
    await $.tool.call({ tool: 'Skill', skill: 'review' } as never)
    const result = await $.tool.call({ tool: 'mcp__nt-developer__pr_merge', pr: 40 } as never)
    expect(String(result.result)).toContain('他人の PR はマージするな')
    expect(world.runs.some(r => r.startsWith('gh pr merge'))).toBe(false)
  })

  test('gh が成功してもマージキューに積まれただけなら、後始末しない', async ($, on) => {
    const world = reviewing()
    repoEngine(on, world, args => (args.startsWith('pr view 12 --json state') ? 'OPEN' : myPr(args)))
    on('tool.call', () => bash('') as never)
    await $.tool.call({ tool: 'Skill', skill: 'review' } as never)
    const result = await $.tool.call({ tool: 'mcp__nt-developer__pr_merge', pr: 12 } as never)
    expect(String(result.result)).toContain('まだマージされていない')
  })

  test('マージに失敗したら、失敗の結果として返す', async ($, on) => {
    const world = reviewing()
    repoEngine(on, world, myPr)
    on('tool.call', ($, e) => (e.tool === 'Bash' ? { isError: true, result: 'merge failed', text: 'merge failed' } : bash('')) as never)
    await $.tool.call({ tool: 'Skill', skill: 'review' } as never)
    const tool = await $.tool.call({ tool: 'mcp__nt-developer__pr_merge', pr: 12 } as never)
    const viaBash = await runBash($, 'gh pr merge 12 --merge')
    expect([tool.isError, viaBash.isError]).toEqual([true, true])
    expect(String(tool.result)).toContain('マージできなかった')
    expect(viaBash.result).toBe('merge failed')
  })

  test('後ろの mod が gh pr merge を拒否したら、単独の Bash でも pr_merge でもその拒否文を返し、後始末しない', async ($, on) => {
    const world = reviewing()
    repoEngine(on, world, myPr)
    on('tool.call', ($, e) => (e.tool === 'Bash' ? { deny: '後ろの mod が止めた' } : bash('')) as never)
    await $.tool.call({ tool: 'Skill', skill: 'review' } as never)
    const tool = await $.tool.call({ tool: 'mcp__nt-developer__pr_merge', pr: 12 } as never)
    const viaBash = await runBash($, 'gh pr merge 12')
    expect([tool.isError, String(tool.result)]).toEqual([true, '後ろの mod が止めた'])
    expect(viaBash.deny).toBe('後ろの mod が止めた')
  })

  test('pr_merge は確認を挟まない', async ($, on) => {
    const world = reviewing()
    repoEngine(on, world, myPr)
    on('tool.check', () => ({ decision: 'allow' }))
    expect((await $.tool.check({ tool: 'mcp__nt-developer__pr_merge', input: { pr: 12 } })).decision).toBe('allow')
  })

  test('単独の gh pr merge はマージコミット方式に書き換えて後ろの hook へ回し、後始末する', async ($, on) => {
    const world = reviewing()
    repoEngine(on, world, myPr)
    const ran: string[] = []
    on('tool.call', ($, e) => {
      if (e.tool === 'Bash') ran.push((e as { command?: string }).command ?? '')
      return bash('') as never
    })
    await $.tool.call({ tool: 'Skill', skill: 'implement' } as never)
    const result = await runBash($, 'gh pr merge 12')
    expect(ran).toEqual(['gh pr merge 12 --merge'])
    expect(world.runs.some(r => r.startsWith('gh pr merge'))).toBe(false)
    expect(shown(result)).toContain('裏で始めた')
  })

  for (const [title, protectedAnswer, expected] of [
    ['head が保護ブランチなら、base を取り込まない', 'true', false],
    ['head の保護状態を問い合わせられなければ、base を取り込まない', undefined, false],
    ['head が保護されていなければ、今まで通り base を取り込む', 'false', true],
  ] as const) {
    test(`本体で自動削除の無いリポジトリの PR を head に居たままマージしたとき、${title}`, async ($, on) => {
      const runs: string[] = []
      stubEngine(on)
      on('env.get', ($, e) => ({ value: e.name === 'NT_UNATTENDED' ? '1' : undefined }))
      on('session.cwd', () => ({ value: '/main' }))
      on('fs.exists', () => ({ value: false }))
      on('fs.read', () => ({ deny: 'ENOENT' }))
      on('process.run', ($, e) => {
        runs.push(e.argv.join(' '))
        if (e.argv[0] === 'gh') {
          const args = e.argv.slice(1).join(' ')
          if (args.startsWith('pr view 12 --json baseRefName,headRefName')) return ran('{"baseRefName":"develop","headRefName":"staging"}')
          if (args.startsWith('repo view --json deleteBranchOnMerge')) return ran('false\n')
          if (args.startsWith('api repos/{owner}/{repo}/branches/staging')) return protectedAnswer === undefined ? ran('', 1) : ran(`${protectedAnswer}\n`)
          const out = myPr(args)
          return out === undefined ? ran('', 1) : ran(out)
        }
        if (e.argv[0] !== 'git') return ran(e.argv[0] === 'orca' ? '{"ok":true,"result":{"worktrees":[]}}' : '')
        const args = e.argv.slice(3).join(' ')
        if (args.includes('--show-toplevel')) return ran('/main\n')
        if (args.includes('--git-common-dir')) return ran('/main/.git\n')
        if (args === 'worktree list --porcelain') return ran('worktree /main\nbranch refs/heads/staging\n')
        if (args === 'branch --show-current') return ran('staging\n')
        return ran('')
      })
      on('tool.call', () => bash('') as never)
      await $.tool.call({ tool: 'Skill', skill: 'review' } as never)
      const result = await $.tool.call({ tool: 'mcp__nt-developer__pr_merge', pr: 12 } as never)
      expect(runs.includes('git -C /main merge origin/develop')).toBe(expected)
      expect(String(result.result).includes('現在のブランチのまま origin/develop を取り込みました')).toBe(expected)
    })
  }

  for (const [title, remoteLeft, expected] of [
    ['GitHub に head が残るなら、base へ切り替えずローカルの head も消さない', true, false],
    ['GitHub の head が消えていれば、base へ切り替えてローカルの head を消す', false, true],
  ] as const) {
    test(`本体で自動削除のあるリポジトリの PR を head に居たままマージしたとき、${title}`, async ($, on) => {
      const runs: string[] = []
      stubEngine(on)
      on('env.get', ($, e) => ({ value: e.name === 'NT_UNATTENDED' ? '1' : undefined }))
      on('session.cwd', () => ({ value: '/main' }))
      on('fs.exists', () => ({ value: false }))
      on('fs.read', () => ({ deny: 'ENOENT' }))
      on('process.run', ($, e) => {
        runs.push(e.argv.join(' '))
        if (e.argv[0] === 'gh') {
          const args = e.argv.slice(1).join(' ')
          if (args.startsWith('pr view 12 --json baseRefName,headRefName')) return ran('{"baseRefName":"staging","headRefName":"develop-shared"}')
          if (args.startsWith('repo view --json deleteBranchOnMerge')) return ran('true\n')
          const out = myPr(args)
          return out === undefined ? ran('', 1) : ran(out)
        }
        if (e.argv[0] !== 'git') return ran(e.argv[0] === 'orca' ? '{"ok":true,"result":{"worktrees":[]}}' : '')
        const args = e.argv.slice(3).join(' ')
        if (args.includes('--show-toplevel')) return ran('/main\n')
        if (args.includes('--git-common-dir')) return ran('/main/.git\n')
        if (args === 'worktree list --porcelain') return ran('worktree /main\nbranch refs/heads/develop-shared\n')
        if (args === 'branch --show-current') return ran('develop-shared\n')
        if (args === 'ls-remote --heads origin refs/heads/develop-shared') return ran(remoteLeft ? '0000\trefs/heads/develop-shared\n' : '')
        return ran('')
      })
      on('tool.call', () => bash('') as never)
      await $.tool.call({ tool: 'Skill', skill: 'review' } as never)
      const result = await $.tool.call({ tool: 'mcp__nt-developer__pr_merge', pr: 12 } as never)
      expect(runs.includes('git -C /main switch staging')).toBe(expected)
      expect(runs.includes('git -C /main branch -d develop-shared')).toBe(expected)
      expect(String(result.result).includes('ローカルブランチ develop-shared を削除しました')).toBe(expected)
      expect(String(result.result).includes('develop-shared のまま切り替えず')).toBe(!expected)
    })
  }

  /** 他のコマンドと繋がったマージを流す。states は gh pr view の state の答えを順に返す。 */
  async function chained($: Engine, on: Parameters<typeof repoEngine>[0], states: (string | undefined)[]) {
    const world = reviewing()
    repoEngine(on, world, args => (args.startsWith('pr view 12 --json state') ? states.shift() : myPr(args)))
    on('tool.call', () => bash('') as never)
    await $.tool.call({ tool: 'Skill', skill: 'implement' } as never)
    return { world, result: await runBash($, 'gh pr merge 12 --merge && git log -1') }
  }

  test('繋がったマージは流した後に GitHub へ問い合わせ、マージされていれば後始末する', async ($, on) => {
    const { world, result } = await chained($, on, ['OPEN', 'MERGED'])
    expect(shown(result)).toContain('裏で始めた')
  })

  for (const [title, states] of [
    ['流す前からマージ済み', ['MERGED', 'MERGED']],
    ['流した後も未マージ', ['OPEN', 'OPEN']],
    ['流す前の問い合わせに失敗した', [undefined, 'MERGED']],
  ] as const) {
    test(`繋がったマージでも、${title}なら何もしない`, async ($, on) => {
      const { world, result } = await chained($, on, [...states])
        expect(shown(result)).toBe('')
    })
  }
})

describe('マージ後の判定', () => {
  test('「検証・完了条件」の未完だけを数える', () => {
    const body = '## 実装ステップ\n\n- [ ] Step 1\n\n## 検証・完了条件\n\n- [ ] a\n- [x] b\n- [ ] c\n\n### マージ前に Claude が実行する作業\n\n- [ ] d\n'
    expect(openVerificationItems(body)).toBe(2)
    expect(openVerificationItems('## 実装ステップ\n- [ ] a\n')).toBe(0)
  })

  test('「検証・完了条件」を小見出しで分けても、小見出しの下の未完を数える', () => {
    const issue = '## 検証・完了条件\n\n### 画面\n\n- [ ] 本番で x を 1 件確かめる\n\n### マージ前に Claude が実行する作業\n\n- [ ] d\n\n</details>\n\n## 今回やらないこと\n\n- [ ] e\n'
    const plans = '### 検証・完了条件\n\n#### 画面\n\n- [ ] 本番で x を 1 件確かめる\n\n#### マージ前に Claude が実行する作業\n\n- [ ] d\n\n### 今回やらないこと\n\n- [ ] e\n'
    expect([openVerificationItems(issue), openVerificationItems(plans)]).toEqual([1, 1])
  })

  const PLAN_OK = '## 決めたこと\n\n| 何 | 案 |\n|---|---|\n| a | b |\n\n確認テスト: 合格（2026-10-19）\n\n計画書レビュー: 合格（2026-10-19）\n\n'

  /** 自分の PR で、ブランチが Issue の計画に紐付いたワークツリー /wt。orca worktree ps は /wt を端末が繋がったワークツリーとして返す。 */
  function mergedWorld(plan: string, extra: Record<string, string> = {}): World {
    return {
      files: { ...extra },
      dirs: new Set(),
      issue: `${PLAN_OK}${plan}`,
      runs: [],
    }
  }
  const unattended = { NT_UNATTENDED: '1' }

  /** 無人の実行で gh pr merge を流し、マージ後の判定の文を返す。 */
  async function merge($: Engine): Promise<string> {
    await $.tool.call({ tool: 'Skill', skill: 'implement' } as never)
    return shown(await runBash($, 'gh pr merge 12 --merge'))
  }

  test('deploy を持つリポジトリで未完が残れば、引き継がずこのセッションで deploy-watch を始めるよう返す', async ($, on) => {
    const world = mergedWorld('## 検証・完了条件\n\n- [ ] 本番で確かめる\n', { '/main/claude.local.json': '{"deploy":{"workflow":"deploy.yml"}}' })
    repoEngine(on, world, myPr, unattended)
    on('tool.call', () => bash('merged') as never)
    const message = await merge($)
    expect(message).toContain('このセッションで Skill ツールの nt-developer:deploy-watch を対象 #7 で起動し')
    expect(world.runs.some(r => r.startsWith('orca terminal create'))).toBe(false)
  })

  test('deploy を持つリポジトリで未完が無くても、画面キャプチャを撮る計画なら deploy-watch を始めるよう返す', async ($, on) => {
    const world = mergedWorld('## 検証・完了条件\n\n- [x] 済み\n\n### 画面テストの記録\n\n画面キャプチャ: 撮る\n', { '/main/claude.local.json': '{"deploy":{"workflow":"deploy.yml"}}' })
    repoEngine(on, world, myPr, unattended)
    on('tool.call', () => bash('merged') as never)
    const message = await merge($)
    expect(message).toContain('デプロイ先で画面を開いて確かめる')
    expect(message).toContain('このセッションで Skill ツールの nt-developer:deploy-watch を対象 #7 で起動し')
    expect(message).not.toContain('未完が')
  })

  test('deploy を持つリポジトリで未完が無く、画面キャプチャが不要なら deploy-watch を始めさせない', async ($, on) => {
    const world = mergedWorld('## 検証・完了条件\n\n- [x] 済み\n\n### 画面テストの記録\n\n画面キャプチャ: 不要（呼ぶ画面が無い）\n', { '/main/claude.local.json': '{"deploy":{"workflow":"deploy.yml"}}' })
    repoEngine(on, world, myPr, unattended)
    on('tool.call', () => bash('merged') as never)
    on('prompt.submit', ($, e) => ({ text: e.text }) as never)
    on('turn.complete', () => ({ text: '' }))
    const message = await merge($)
    expect(message).not.toContain('Skill ツールの nt-developer:deploy-watch')
    expect(message).toContain('畳む')
  })

  test('deploy を持たないリポジトリでは未完が残っても deploy-watch を起動させず、未完を片付けさせて畳む', async ($, on) => {
    const world = mergedWorld('## 検証・完了条件\n\n- [ ] 次の定期実行で確かめる\n')
    repoEngine(on, world, myPr, unattended)
    on('tool.call', () => bash('merged') as never)
    on('prompt.submit', ($, e) => ({ text: e.text }) as never)
    on('turn.complete', () => ({ text: '' }))
    const message = await merge($)
    expect(message).toContain('deploy-watch は起動しない')
    expect(message).toContain('/skills/plan/SKILL.md の「書き方」節の基準に合わせ直せ')
    expect(message).not.toContain('Skill ツールの nt-developer:deploy-watch')
    await $.prompt.submit({ text: '次' } as never)
    await $.turn.complete({ answer: '', reason: 'answer' } as never)
    expect(foldedWt(world.runs)).toBe(true)
  })

  test('CLAUDE.local.md の起動条件があれば、当たったときにこのセッションで起動させる', async ($, on) => {
    const world = mergedWorld('## 検証・完了条件\n\n- [x] 済み\n', { '/main/CLAUDE.local.md': 'deploy-watch は本番デプロイのときだけ' })
    repoEngine(on, world, myPr, unattended)
    on('tool.call', () => bash('merged') as never)
    const message = await merge($)
    expect(message).toContain('このセッションで Skill ツールの nt-developer:deploy-watch')
    expect(message).toContain('mcp__nt-developer__worktree_fold を呼んでワークツリーを畳め')
    expect(message).not.toContain('mcp__nt-developer__handoff')
  })

  test('未完が無ければ、次のターンの終わりに自分の端末が居るワークツリーでも畳む', async ($, on) => {
    const world = mergedWorld('## 検証・完了条件\n\n- [x] 済み\n')
    repoEngine(on, world, myPr, unattended)
    on('tool.call', () => bash('merged') as never)
    on('prompt.submit', ($, e) => ({ text: e.text }) as never)
    on('turn.complete', () => ({ text: '' }))
    expect(await merge($)).toContain('畳む')
    await $.turn.complete({ answer: '', reason: 'answer' } as never)
    expect(world.runs.some(r => r.includes('worktree rm'))).toBe(false)
    await $.prompt.submit({ text: '次' } as never)
    await $.turn.complete({ answer: '', reason: 'answer' } as never)
    expect(foldedWt(world.runs)).toBe(true)
  })

  for (const [title, orcaFails, expected] of [
    ['Orca の管理下で orca worktree rm が失敗しても、git worktree remove では消さない', ['rm'], false],
    ['Orca の管理外なら git worktree remove で畳む', ['show'], true],
  ] as const) {
    test(title, async ($, on) => {
      const world = { ...mergedWorld('## 検証・完了条件\n\n- [x] 済み\n'), orcaFails: [...orcaFails] }
      repoEngine(on, world, myPr, unattended)
      on('tool.call', () => bash('merged') as never)
      on('prompt.submit', ($, e) => ({ text: e.text }) as never)
      on('turn.complete', () => ({ text: '' }))
      await merge($)
      await $.prompt.submit({ text: '次' } as never)
      await $.turn.complete({ answer: '', reason: 'answer' } as never)
      expect(world.runs.includes('git -C /main worktree remove /wt')).toBe(expected)
    })
  }

  test('対話の実行では、マージしたターンや先に入った人のターンでは畳まず、知らせのターンの終わりに畳む', async ($, on) => {
    const clock = mock.clock(on)
    const world = mergedWorld('## 検証・完了条件\n\n- [x] 済み\n')
    repoEngine(on, world, myPr)
    on('tool.call', () => bash('merged') as never)
    const notices: string[] = []
    on('prompt.submit', ($, e) => {
      notices.push(e.text)
      return { text: e.text } as never
    })
    on('turn.start', ($, e) => ({ turnId: e.turnId }))
    on('turn.complete', () => ({ text: '' }))
    const folded = () => foldedWt(world.runs)
    await $.tool.call({ tool: 'Skill', skill: 'implement' } as never)
    await runBash($, 'gh pr merge 12 --merge')
    await clock.advance(0)
    expect(notices.join('\n')).toContain('畳む')
    await $.turn.complete({ answer: '', reason: 'answer' } as never)
    expect(folded()).toBe(false)
    await $.prompt.submit({ text: 'まだ？' } as never)
    await $.turn.start({ text: 'まだ？', turnId: 't-human' } as never)
    await $.turn.complete({ answer: '', reason: 'answer' } as never)
    expect(folded()).toBe(false)
    await $.turn.start({ text: `The nt-developer plugin sent a message:\n${notices[0]}`, turnId: 't-notice' } as never)
    await $.turn.complete({ answer: '', reason: 'answer' } as never)
    expect(folded()).toBe(true)
  })

  test('worktree_fold を呼んだターンの終わりに、呼び出し元の環境変数を外して今のワークツリーを畳む', async ($, on) => {
    const world = mergedWorld('')
    repoEngine(on, world)
    on('turn.complete', () => ({ text: '' }))
    const r = await $.tool.call({ tool: 'mcp__nt-developer__worktree_fold' } as never)
    expect(String(r.result)).toContain('このターンが終わったら')
    expect(world.runs.some(r => r.includes('worktree rm'))).toBe(false)
    await $.turn.complete({ answer: '', reason: 'answer' } as never)
    expect(foldedWt(world.runs)).toBe(true)
  })

  test('worktree_fold は未コミットの変更があれば予約しない', async ($, on) => {
    const world = { ...mergedWorld(''), dirty: true }
    repoEngine(on, world)
    on('turn.complete', () => ({ text: '' }))
    const r = await $.tool.call({ tool: 'mcp__nt-developer__worktree_fold' } as never)
    expect(String(r.result)).toContain('未コミットの変更')
    await $.turn.complete({ answer: '', reason: 'answer' } as never)
    expect(world.runs.some(r => r.includes('worktree rm'))).toBe(false)
  })

  test('作成者が自分でなければ引き継がない', async ($, on) => {
    const world = mergedWorld('## 検証・完了条件\n\n- [ ] 本番で確かめる\n')
    repoEngine(on, world, args => (args.startsWith('pr view 12 --json author') ? DELEGATED_AUTHOR : myPr(args)), unattended)
    on('tool.call', () => bash('merged') as never)
    const message = await merge($)
    expect(message).toContain('PR #12 をマージした')
    expect(message).not.toContain('deploy-watch')
  })
})

describe('fetch・pull の後のブランチの掃除', () => {
  test('push していないブランチは、ワークツリーに無く、リモートに無いコミットも無いものだけを消す', async ($, on) => {
    const clock = mock.clock(on)
    const toasts = stubEngine(on)
    const deleted: string[] = []
    on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
    on('fs.exists', () => ({ value: false }))
    on('fs.read', () => ({ deny: 'ENOENT' }))
    on('session.cwd', () => ({ value: '/wt' }))
    on('process.run', ($, e) => {
      const args = e.argv.slice(3).join(' ')
      if (e.argv[0] !== 'git') return ran('')
      if (args.includes('--show-toplevel')) return ran('/wt\n')
      if (args.includes('--git-common-dir')) return ran('/main/.git\n')
      if (args === 'worktree list --porcelain') return ran('worktree /main\nbranch refs/heads/main\n\nworktree /wt\nbranch refs/heads/issue-1\n')
      if (args.startsWith('for-each-ref')) return ran('main\torigin/main\nissue-1\t\ngripe-a\t\nwip\t\npushed\t\ntracked\torigin/tracked\n')
      if (args.startsWith('show-ref')) return args.endsWith('refs/remotes/origin/pushed') ? ran('') : ran('', 1)
      if (args.startsWith('rev-list')) return ran(args.includes('refs/heads/wip') ? '2\n' : '0\n')
      if (args.startsWith('branch -d')) deleted.push(e.argv.at(-1) ?? '')
      return ran('')
    })
    on('tool.call', () => bash('') as never)
    await $.tool.call({ tool: 'Skill', skill: 'implement' } as never)
    await runBash($, 'git fetch origin')
    await clock.advance(0)
    await clock.settle()
    expect(deleted).toEqual(['gripe-a'])
    expect(toasts.join('\n')).toContain('一度も push されず')
  })
})

describe('マージした作業の Issue を閉じる', () => {
  type IssueWorld = { prState: string; head: string; linked: readonly number[]; issueState: string; mergedPr: string; closed: string[]; recorded?: string; branchGone?: boolean }
  const world = (over: Partial<IssueWorld> = {}): IssueWorld => ({ prState: 'MERGED', head: 'issue-5', linked: [], issueState: 'OPEN', mergedPr: '12', closed: [], ...over })

  /** 無人実行として、gh には world で答え、/main で origin から消えたブランチ world.head を畳める git に答える。 */
  function issueEngine(on: On, w: IssueWorld) {
    const toasts = stubEngine(on)
    on('env.get', ($, e) => ({ value: e.name === 'NT_UNATTENDED' ? '1' : undefined }))
    on('session.cwd', () => ({ value: '/wt' }))
    on('fs.exists', () => ({ value: false }))
    on('fs.read', () => ({ deny: 'ENOENT' }))
    on('process.run', ($, e) => {
      const args = e.argv.slice(1).join(' ')
      if (e.argv[0] === 'gh') {
        if (args === 'repo view --json nameWithOwner -q .nameWithOwner') return ran('o/r\n')
        if (args.startsWith('repo view o/r --json defaultBranchRef')) return ran('main\n')
        if (args.startsWith('pr view 12 --json state')) return ran(`${w.prState}\n`)
        if (args.startsWith('pr view 12 --json headRefName')) return ran(`${w.head}\n`)
        if (/^pr view 12 (-R \S+ )?--json author/.test(args) || args.startsWith('api user')) return ran('me')
        if (args.startsWith('pr view 12 -R o/r')) {
          const linked = w.linked.map(n => ({ number: n, url: `https://github.com/o/r/issues/${n}` }))
          return ran(JSON.stringify({ state: w.prState, baseRefName: 'main', headRefName: w.head, closingIssuesReferences: linked }))
        }
        if (args.startsWith(`pr list -R o/r --head ${w.head} --base main --state merged`)) return ran(`${w.mergedPr}\n`)
        if (args.startsWith('issue view')) return ran(`${w.issueState}\n`)
        if (!args.startsWith('issue close')) return ran('', 1)
        w.closed.push(e.argv[3] ?? '')
        return ran('')
      }
      if (e.argv[0] !== 'git') return ran(e.argv[0] === 'orca' ? '{"ok":true,"result":{"worktrees":[]}}' : '')
      const git = e.argv.slice(3).join(' ')
      if (git.includes('--show-toplevel')) return ran('/wt\n')
      if (git.includes('--git-common-dir')) return ran('/main/.git\n')
      if (git === 'branch -vv') return ran(`  ${w.head} abc [origin/${w.head}: gone] x\n`)
      if (git === 'worktree list --porcelain') return ran('worktree /main\nbranch refs/heads/main\n')
      if (git.startsWith('for-each-ref')) return ran('main\torigin/main\n')
      if (git.startsWith('rev-list')) return ran('0\n')
      if (git === `config --get branch.${w.head}.issue`) return w.recorded === undefined || w.branchGone ? ran('', 1) : ran(`${w.recorded}\n`)
      if (git === `branch -d ${w.head}`) w.branchGone = true
      return ran('')
    })
    on('tool.call', ($, e) => {
      // gh pr merge --delete-branch と同じく、マージで手元のブランチと git 設定が消える
      if (String((e as { command?: string }).command).includes('pr merge')) w.branchGone = true
      return bash('') as never
    })
    return toasts
  }

  for (const [title, over, closed] of [
    ['issue-<番号> のブランチの PR がマージ済みなら、紐付いていない Issue も閉じる', {}, ['5']],
    ['PR が未マージなら閉じない', { prState: 'OPEN' }, []],
    ['Issue が閉じ済みなら閉じ直さない', { issueState: 'CLOSED' }, []],
    ['ブランチ名が issue-<番号> でなければ紐付いた Issue だけを閉じる', { head: 'feature-5', linked: [9] }, ['https://github.com/o/r/issues/9']],
    ['ブランチ名の Issue が紐付いてもいれば1回だけ閉じる', { linked: [5] }, ['https://github.com/o/r/issues/5']],
    ['マージでブランチが消えても、マージ前に git 設定から引いた Issue を閉じる', { head: 'feature-5', recorded: '5' }, ['5']],
  ] as const) {
    test(`マージ後の後始末で、${title}`, async ($, on) => {
      const w = world(over)
      issueEngine(on, w)
      await $.tool.call({ tool: 'Skill', skill: 'review' } as never)
      const result = await $.tool.call({ tool: 'mcp__nt-developer__pr_merge', pr: 12 } as never)
      expect(w.closed).toEqual([...closed])
      if (closed.length > 0) expect(String(result.result)).toContain('開いたままのものを閉じました')
    })
  }

  for (const [title, over, closed] of [
    ['マージ済みの PR があれば Issue を閉じる', {}, ['5']],
    ['マージ済みの PR が無ければ閉じない', { mergedPr: '' }, []],
    ['ブランチ名が issue-<番号> でなければ閉じない', { head: 'feature-5' }, []],
    ['ブランチを消す前に git 設定から引いた Issue を閉じる', { head: 'feature-5', recorded: '5' }, ['5']],
  ] as const) {
    test(`fetch の後に消えたブランチを畳むとき、${title}`, async ($, on) => {
      const clock = mock.clock(on)
      const w = world(over)
      const toasts = issueEngine(on, w)
      await $.tool.call({ tool: 'Skill', skill: 'implement' } as never)
      await runBash($, 'git fetch origin')
      await clock.advance(0)
      await clock.settle()
      expect(w.closed).toEqual([...closed])
      expect(toasts.join('\n')).toContain('リモートで削除済みのローカルブランチを削除しました')
      if (closed.length > 0) expect(toasts.join('\n')).toContain('#5')
    })
  }
})

describe('デプロイ監視', () => {
  test('GitHub Actions の run を10分を超えて待ち、終わった結果を返す', async ($, on) => {
    stubEngine(on)
    let now = 0
    on('clock.now', () => ({ value: now }))
    on('env.get', ($, e) => ({ value: e.name === 'NT_UNATTENDED' ? '1' : undefined }))
    on('session.cwd', () => ({ value: '/wt' }))
    const views = ['in_progress ', 'in_progress ', 'completed failure']
    on('process.run', ($, e) => {
      const args = e.argv.join(' ')
      if (args.includes('--show-toplevel')) return ran('/wt\n')
      if (args.startsWith('gh pr view')) return ran('abc\n')
      if (args.startsWith('gh run list')) return ran('99\n')
      if (args.startsWith('gh run view')) return ran(views.shift() ?? '')
      if (e.argv[0] === 'sleep') now += 600_000
      return ran('')
    })
    const r = await $.tool.call({ tool: 'mcp__nt-developer__deploy_watch', pr: 12, kind: 'actions', workflow: 'deploy.yml', limit_sec: 3600 } as never)
    expect(r.result).toContain('result=Failed conclusion=failure run=99')
  })
})
