import type { On } from 'claude-code'
import { describe, expect, mock, test, type Engine } from 'claude-code/testing'
import { DELEGATED_AUTHOR, ran, stubEngine } from '../testing'
import { openAfterMergeItems } from '../shell/pr-body'

type World = { files: Record<string, string>; dirs: Set<string>; runs: string[]; remoteHeads?: string[]; orcaFails?: string[]; dirty?: boolean; issue?: string; ahead?: string; ps?: string; toplevel?: string; automationRuns?: unknown[] }

/** 本体のチェックアウト /main と、そのワークツリー /wt を作る。world.issue があればブランチを Issue #7 に紐付け、その本文を返す。 */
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
      if (args.includes('--show-toplevel')) return ran(`${world.toplevel ?? '/wt'}\n`)
      if (args.includes('--git-common-dir')) return ran('/main/.git\n')
      if (args === 'symbolic-ref --short HEAD') return ran('feature/ABC-1-x\n')
      if (args === 'config --get branch.feature/ABC-1-x.issue') return ran(world.issue === undefined ? '' : '7\n')
      if (args.startsWith('status --porcelain') && world.dirty === true) return ran(' M a.ts\n?? .orca/shots/x.png\n')
      if (args.startsWith('rev-list --count HEAD --not ')) return ran(world.ahead === undefined ? '' : `${world.ahead}\n`)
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
      if (argv[1] === 'automations' && argv[2] === 'runs') return ran(JSON.stringify({ ok: true, result: { runs: world.automationRuns ?? [] } }))
      return ran(argv[2] === 'ps' ? (world.ps ?? '{"ok":true,"result":{"worktrees":[{"path":"/wt","liveTerminalCount":1}]}}') : '{"ok":true,"result":{}}')
    }
    return ran('')
  })
}

/** 呼び出し元の環境変数を外し、切り離した処理で /wt を畳んだか。 */
const foldedWt = (runs: string[]) =>
  runs.some(r => r.includes("setsid") && r.includes(" sh env -u ORCA_TERMINAL_HANDLE -u ORCA_PANE_KEY -u ORCA_AGENT_SESSION_ID orca worktree rm") && r.includes('--run-hooks') && r.endsWith('WORKTREE=/wt PROJECT='))

/** 切り離した処理で /wt を、未コミットの変更ごと消す --force を付けて畳んだか。 */
const forceFoldedWt = (runs: string[]) => foldedWt(runs) && runs.some(r => r.includes('orca worktree rm --worktree "path:$WORKTREE" --force --run-hooks'))

/** 自分の PR 12 として gh に答え、マージは成功させてマージ済みと答える。 */
const myPr = (args: string) => {
  if (/^pr view 12 (-R \S+ )?--json author/.test(args) || args.startsWith('api user')) return 'me'
  if (args.startsWith('pr view 12 --json state')) return 'MERGED'
  return args.startsWith('pr merge 12') ? '' : undefined
}

const bash = (stdout: string, gitOperation?: unknown) => ({ result: { stdout, stderr: '', interrupted: false, ...(gitOperation ? { gitOperation } : {}) } })

/** Bash に流れたコマンドを world.runs に残して答える。 */
function recordBash(on: On, world: World) {
  on('tool.run', ($, e) => {
    if (e.tool === 'Bash') world.runs.push((e as { command?: string }).command ?? '')
    return bash('') as never
  })
}

async function runBash($: Engine, command: string) {
  return $.tool.call({ tool: 'Bash', command } as never)
}

/** tool.call の検査と書き換えを飛ばし、tool.run から流す。tool.run で足した知らせは $.tool.call の答えに残らないので、知らせを見るときに使え。 */
async function runAllowed($: Engine, command: string) {
  return $.tool.run({ tool: 'Bash', command } as never)
}

/** Bash の結果と知らせを1つの文にする。差し替えたマージは結果の stdout に、流したコマンドへの知らせは context に載る。 */
function shown(result: { result?: unknown; context?: readonly string[] }): string {
  return [(result.result as { stdout?: string } | undefined)?.stdout ?? '', ...(result.context ?? [])].join('\n')
}

describe('マージの実行', () => {
  const reviewing = (): World => ({ files: {}, dirs: new Set(), runs: [] as string[] })

  test('gh pr merge はマージコミット方式でマージし、後始末を裏で始める', async ($, on) => {
    const world = reviewing()
    repoEngine(on, world, myPr)
    recordBash(on, world)
    await $.tool.call({ tool: 'Skill', skill: 'review' } as never)
    const result = await runBash($, 'gh pr merge 12 --delete-branch')
    expect(world.runs).toContain('gh pr merge 12 --merge --delete-branch')
  })

  for (const [title, config, review, expected] of [
    ['merge.admin で Approve 必須のルールだけなら --admin を付ける', { merge: { admin: true } }, { reviewDecision: 'REVIEW_REQUIRED', reviewRequests: [], latestReviews: [] }, 'gh pr merge 12 --merge --admin'],
    ['merge.admin でも reviewer 付きなら --admin を付けない', { merge: { admin: true } }, { reviewDecision: 'REVIEW_REQUIRED', reviewRequests: [{ login: 'reviewer-a' }], latestReviews: [] }, 'gh pr merge 12 --merge'],
    ['merge.admin が無ければ --admin を付けない', {}, { reviewDecision: 'REVIEW_REQUIRED', reviewRequests: [], latestReviews: [] }, 'gh pr merge 12 --merge'],
  ] as const) {
    test(`gh pr merge は ${title}`, async ($, on) => {
      const world = reviewing()
      world.files['/main/claude.local.json'] = JSON.stringify(config)
      repoEngine(on, world, args => (args.startsWith('pr view 12 --json author,reviewDecision') ? JSON.stringify({ author: { login: 'me' }, ...review }) : myPr(args)))
      recordBash(on, world)
      await $.tool.call({ tool: 'Skill', skill: 'review' } as never)
      await runBash($, 'gh pr merge 12')
      expect(world.runs.filter(r => r.startsWith('gh pr merge'))).toEqual([expected])
    })
  }

  for (const [title, command, config, expected] of [
    ['merge.admin で --admin が要るなら、cd とつないだマージにも --admin を足して流す', 'cd /main && gh pr merge 12 --merge', { merge: { admin: true } }, 'cd /main && gh pr merge 12 --admin --merge'],
    ['--admin を自分で付けたつないだマージはそのまま流す', 'cd /main && gh pr merge 12 --merge --admin', { merge: { admin: true } }, 'cd /main && gh pr merge 12 --merge --admin'],
    ['merge.admin が無ければつないだマージはそのまま流す', 'cd /main && gh pr merge 12 --merge', {}, 'cd /main && gh pr merge 12 --merge'],
  ] as const) {
    test(title, async ($, on) => {
      const world = reviewing()
      world.files['/main/claude.local.json'] = JSON.stringify(config)
      repoEngine(on, world, args => (args.startsWith('pr view 12 --json author,reviewDecision') ? JSON.stringify({ author: { login: 'me' }, reviewDecision: 'REVIEW_REQUIRED', reviewRequests: [], latestReviews: [] }) : myPr(args)))
      recordBash(on, world)
      await $.tool.call({ tool: 'Skill', skill: 'review' } as never)
      const result = await runBash($, command)
      expect(result.deny).toBeUndefined()
      expect(world.runs).toContain(expected)
    })
  }

  /** claude.local.json に deletePatterns を書き、PR 12 の head を branch として gh pr merge でマージする。fork なら head を別のリポジトリにし、viewFails なら head の問い合わせを失敗させる。 */
  async function mergeWithCleanup($: Engine, on: On, branch: string, remoteHeads: string[], patterns: string[] = ['^dev-[a-z]+-.+$'], fork = false, viewFails = false) {
    const world = { ...reviewing(), remoteHeads }
    world.files['/main/claude.local.json'] = JSON.stringify({ branchCleanup: { deletePatterns: patterns } })
    const head = JSON.stringify({ headRefName: branch, headRepository: { name: 'r' }, headRepositoryOwner: { login: fork ? 'someone' : 'o' }, isCrossRepository: fork })
    const answer = (args: string) => {
      if (args.startsWith('pr view 12 --json headRefName,headRepository')) return viewFails ? undefined : head
      return args.startsWith('api -X DELETE') ? '' : myPr(args)
    }
    repoEngine(on, world, answer)
    on('tool.run', () => bash('') as never)
    await $.tool.call({ tool: 'Skill', skill: 'review' } as never)
    const result = await runAllowed($, 'gh pr merge 12 --merge')
    return { deletes: world.runs.filter(r => r.startsWith('gh api -X DELETE')), result: shown(result) }
  }

  test('gh pr merge の後、deletePatterns に当たり origin に残る head のリモートブランチを消す', async ($, on) => {
    const { deletes, result } = await mergeWithCleanup($, on, 'dev-yamada-foo', ['dev-yamada-foo'])
    expect(deletes).toEqual(['gh api -X DELETE repos/o/r/git/refs/heads/dev-yamada-foo'])
    expect(result).toContain('リモートブランチ dev-yamada-foo を消しました')
  })

  for (const [title, branch, remote, patterns] of [
    ['型に当たらない', 'develop', ['develop'], undefined],
    ['origin に既に無い', 'dev-yamada-foo', [], undefined],
    ['正規表現が壊れている', 'dev-yamada-foo', ['dev-yamada-foo'], ['(']],
  ] as const) {
    test(`gh pr merge の後でも、${title}ならリモートブランチを消さず何も言わない`, async ($, on) => {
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

  test('書き換えた gh pr merge も Bash の検査で止め、マージしない', async ($, on) => {
    const world = reviewing()
    repoEngine(on, world, args => (args.startsWith('pr view 40 --json author') ? 'someone' : myPr(args)))
    recordBash(on, world)
    await $.tool.call({ tool: 'Skill', skill: 'review' } as never)
    const result = await runBash($, 'gh pr merge 40')
    expect(result.deny ?? '').toContain('他人の PR はマージするな')
    expect(world.runs.some(r => r.startsWith('gh pr merge'))).toBe(false)
  })

  test('gh が成功してもマージキューに積まれただけなら、後始末しない', async ($, on) => {
    const world = reviewing()
    repoEngine(on, world, args => (args.startsWith('pr view 12 --json state') ? 'OPEN' : myPr(args)))
    on('tool.run', () => bash('') as never)
    await $.tool.call({ tool: 'Skill', skill: 'review' } as never)
    const result = await runAllowed($, 'gh pr merge 12 --merge')
    expect(shown(result)).toContain('まだマージされていない')
  })

  test('マージに失敗したら、失敗の結果として返す', async ($, on) => {
    const world = reviewing()
    repoEngine(on, world, myPr)
    on('tool.run', ($, e) => (e.tool === 'Bash' ? { isError: true, result: 'merge failed', text: 'merge failed' } : bash('')) as never)
    await $.tool.call({ tool: 'Skill', skill: 'review' } as never)
    const viaBash = await runBash($, 'gh pr merge 12 --merge')
    expect(viaBash.isError).toBe(true)
    expect(viaBash.result).toBe('merge failed')
  })

  test('後ろの mod が gh pr merge を拒否したら、その拒否文を返し、後始末しない', async ($, on) => {
    const world = reviewing()
    repoEngine(on, world, myPr)
    on('tool.call', ($, e) => (e.tool === 'Bash' ? { deny: '後ろの mod が止めた' } : bash('')) as never)
    await $.tool.call({ tool: 'Skill', skill: 'review' } as never)
    const viaBash = await runBash($, 'gh pr merge 12')
    expect(viaBash.deny).toBe('後ろの mod が止めた')
  })

  test('単独の gh pr merge はマージコミット方式に書き換えて後ろの hook へ回し、後始末する', async ($, on) => {
    const world = reviewing()
    repoEngine(on, world, myPr)
    const ran: string[] = []
    on('tool.run', ($, e) => {
      if (e.tool === 'Bash') ran.push((e as { command?: string }).command ?? '')
      return bash('') as never
    })
    const result = await runBash($, 'gh pr merge 12')
    expect(ran).toEqual(['gh pr merge 12 --merge'])
    expect(world.runs.some(r => r.startsWith('gh pr merge'))).toBe(false)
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
      on('tool.run', () => bash('') as never)
      await $.tool.call({ tool: 'Skill', skill: 'review' } as never)
      const result = await runAllowed($, 'gh pr merge 12 --merge')
      expect(runs.includes('git -C /main merge origin/develop')).toBe(expected)
      expect(shown(result).includes('現在のブランチのまま origin/develop を取り込みました')).toBe(expected)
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
      on('tool.run', () => bash('') as never)
      await $.tool.call({ tool: 'Skill', skill: 'review' } as never)
      const result = await runAllowed($, 'gh pr merge 12 --merge')
      expect(runs.includes('git -C /main switch staging')).toBe(expected)
      expect(runs.includes('git -C /main branch -d develop-shared')).toBe(expected)
      expect(shown(result).includes('ローカルブランチ develop-shared を削除しました')).toBe(expected)
      expect(shown(result).includes('develop-shared のまま切り替えず')).toBe(!expected)
    })
  }

  /** 他のコマンドと繋がったマージを流す。states は gh pr view の state の答えを順に返す。 */
  async function chained($: Engine, on: Parameters<typeof repoEngine>[0], states: (string | undefined)[]) {
    const world = reviewing()
    repoEngine(on, world, args => (args.startsWith('pr view 12 --json state') ? states.shift() : myPr(args)))
    on('tool.run', () => bash('') as never)
    return { world, result: await runAllowed($, 'gh pr merge 12 --merge && git log -1') }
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
  test('cd で別のリポジトリへ移ってつないだマージは、検査・問い合わせ・後始末を cd 先で行う', async ($, on) => {
    const world = reviewing()
    repoEngine(on, world, args => (args.startsWith('pr view 12 --json state') ? (world.runs.some(r => r.startsWith('cd /other')) ? 'MERGED' : 'OPEN') : myPr(args)))
    on('fs.stat', ($, e) => (e.path === '/other' ? { value: { kind: 'dir', size: 0, mtimeMs: 0, isLink: false } } : { deny: 'ENOENT' }))
    recordBash(on, world)
    const result = await runBash($, 'cd /other && gh pr merge 12 --merge')
    expect(result.deny).toBeUndefined()
    // gh は直前の git -C <場所> remote get-url origin で向けた先で走る。
    const ghAt = (prefix: string) => world.runs.flatMap((r, i) => (r.startsWith(prefix) ? [world.runs[i - 1]] : []))
    expect(ghAt('gh pr view 12 --json state')).toEqual(['git -C /other remote get-url origin', 'git -C /other remote get-url origin'])
    expect(ghAt('gh pr view 12 --json headRefName')).toEqual(['git -C /other remote get-url origin'])
  })
})

describe('マージ後の判定', () => {
  test('「マージ後にやること」の未チェックだけを数える', () => {
    const body = '## 動作確認内容\n\n- [ ] x\n\n## マージ後にやること\n\n- [ ] a\n- [x] b\n- [ ] c\n\n## 懸念点\n\n- [ ] d\n'
    expect(openAfterMergeItems(body)).toBe(2)
    expect(openAfterMergeItems('## 動作確認内容\n- [ ] a\n')).toBe(0)
  })

  /** 自分の PR 12 のワークツリー /wt。orca worktree ps は /wt を端末が繋がったワークツリーとして返す。 */
  function mergedWorld(extra: Record<string, string> = {}): World {
    return { files: { ...extra }, dirs: new Set(), runs: [] }
  }

  /** 本文が body の自分の PR 12 として gh に答える。 */
  const prWithBody = (body: string) => (args: string) => (args.startsWith('pr view 12 --json author,body') ? `me\n${body}` : myPr(args))
  const unattended = { NT_UNATTENDED: '1' }

  /** 無人の実行で gh pr merge を流し、マージ後の判定の文を返す。 */
  async function merge($: Engine): Promise<string> {
    return shown(await runAllowed($, 'gh pr merge 12 --merge'))
  }

  test('deploy を持つリポジトリで未チェックが残れば、このセッションで deploy_watch を呼んで確かめるよう返す', async ($, on) => {
    const world = mergedWorld({ '/main/claude.local.json': '{"deploy":{"workflow":"deploy.yml"}}' })
    repoEngine(on, world, prWithBody('## マージ後にやること\n\n- [ ] 本番で確かめる\n'), unattended)
    on('tool.run', () => bash('merged') as never)
    const message = await merge($)
    expect(message).toContain('未チェックが 1 件ある。このセッションで確かめろ')
    expect(message).toContain('mcp__nt-developer__deploy_watch を呼べ')
    expect(message).toContain('見るだけの確認は聞かずに自分で確かめろ')
    expect(message).toContain('確かめ終えたら、- [ ] が残っていても mcp__nt-developer__worktree_fold で畳め')
    expect(world.runs.some(r => r.startsWith('orca terminal create'))).toBe(false)
  })

  test('deploy を持つリポジトリで未チェックが無ければ確かめさせない', async ($, on) => {
    const world = mergedWorld({ '/main/claude.local.json': '{"deploy":{"workflow":"deploy.yml"}}' })
    repoEngine(on, world, prWithBody('## マージ後にやること\n\n- [x] 済み\n'), unattended)
    on('tool.run', () => bash('merged') as never)
    on('prompt.submit', ($, e) => ({ text: e.text }) as never)
    on('turn.complete', () => ({ text: '' }))
    const message = await merge($)
    expect(message).not.toContain('deploy_watch')
    expect(message).toContain('畳む')
  })

  test('deploy を持たないリポジトリでは未チェックが残ってもデプロイを待たせず、片付けさせて畳む', async ($, on) => {
    const world = mergedWorld()
    repoEngine(on, world, prWithBody('## マージ後にやること\n\n- [ ] 次の定期実行で確かめる\n'), unattended)
    on('tool.run', () => bash('merged') as never)
    on('prompt.submit', ($, e) => ({ text: e.text }) as never)
    on('turn.complete', () => ({ text: '' }))
    const message = await merge($)
    expect(message).toContain('デプロイは待たない')
    expect(message).toContain('未チェック 1 件')
    expect(message).toContain('確かめられない項目は - [ ] のまま残せ')
    expect(message).not.toContain('ユーザーに報告しろ')
    expect(message).not.toContain('deploy_watch')
    await $.prompt.submit({ text: '次' } as never)
    await $.turn.complete({ answer: '', reason: 'answer' } as never)
    expect(foldedWt(world.runs)).toBe(true)
  })

  test('CLAUDE.local.md の起動条件があれば、当たったときにこのセッションで起動させる', async ($, on) => {
    const world = mergedWorld({ '/main/CLAUDE.local.md': 'マージ後の確認は本番デプロイのときだけ回せ' })
    repoEngine(on, world, myPr, unattended)
    on('tool.run', () => bash('merged') as never)
    const message = await merge($)
    expect(message).toContain('当たればこのセッションで確かめろ')
    expect(message).toContain('mcp__nt-developer__worktree_fold を呼んでワークツリーを畳め')
  })

  test('未完が無ければ、次のターンの終わりに自分の端末が居るワークツリーでも畳む', async ($, on) => {
    const world = mergedWorld()
    repoEngine(on, world, myPr, unattended)
    on('tool.run', () => bash('merged') as never)
    on('prompt.submit', ($, e) => ({ text: e.text }) as never)
    on('turn.complete', () => ({ text: '' }))
    expect(await merge($)).toContain('畳む')
    await $.turn.complete({ answer: '', reason: 'answer' } as never)
    expect(world.runs.some(r => r.includes('worktree rm'))).toBe(false)
    await $.prompt.submit({ text: '次' } as never)
    await $.turn.complete({ answer: '', reason: 'answer' } as never)
    expect(foldedWt(world.runs)).toBe(true)
  })

  const automationRun = (status: string) => ({ id: 'run-1', automationId: 'auto-1', status, workspaceId: 'repo-1::/wt' })
  /** Orca が run-1 の終わりを記録するまで待ってから /wt を畳む、切り離した処理を始めたか。 */
  const foldedAfterRun = (runs: string[]) =>
    runs.some(r => r.includes('setsid') && r.includes('orca automations runs --id "$AUTOMATION" --json') && r.includes('completed|dispatch_failed') && r.includes('orca worktree rm') && r.includes('RUN=run-1 AUTOMATION=auto-1'))

  for (const [title, status, waits] of [
    ['automation の回で Orca がまだ終わりを記録していなければ、記録してから畳む', 'dispatched', true],
    ['automation の回でも Orca が終わりを記録していれば、待たずに畳む', 'completed', false],
  ] as const) {
    test(title, async ($, on) => {
      const world = { ...mergedWorld(), automationRuns: [automationRun(status), { ...automationRun('dispatched'), id: 'other', workspaceId: 'repo-1::/other' }] }
      repoEngine(on, world, myPr, unattended)
      on('tool.run', () => bash('merged') as never)
      on('prompt.submit', ($, e) => ({ text: e.text }) as never)
      on('turn.complete', () => ({ text: '' }))
      await merge($)
      await $.prompt.submit({ text: '次' } as never)
      await $.turn.complete({ answer: '', reason: 'answer' } as never)
      expect(foldedAfterRun(world.runs)).toBe(waits)
      expect(world.runs.some(r => r.includes('setsid') && r.includes('orca worktree rm --worktree "path:$WORKTREE" --force --run-hooks') && r.includes('WORKTREE=/wt'))).toBe(true)
    })
  }

  test('未コミットの変更・未追跡のファイルが残っていても、消すファイルを知らせて強制で畳む', async ($, on) => {
    const world = { ...mergedWorld(), dirty: true }
    repoEngine(on, world, myPr, unattended)
    on('tool.run', () => bash('merged') as never)
    on('prompt.submit', ($, e) => ({ text: e.text }) as never)
    on('turn.complete', () => ({ text: '' }))
    const message = await merge($)
    expect(message).toContain('このターンが終わったらこのワークツリー（/wt）を畳む')
    expect(message).toContain('未追跡のファイル 2 件（a.ts, .orca/shots/x.png）も消して畳む')
    await $.prompt.submit({ text: '次' } as never)
    await $.turn.complete({ answer: '', reason: 'answer' } as never)
    expect(forceFoldedWt(world.runs)).toBe(true)
  })

  for (const [title, orcaFails, expected] of [
    ['Orca の管理下で orca worktree rm が失敗しても、git worktree remove では消さない', ['rm'], false],
    ['Orca の管理外なら git worktree remove で畳む', ['show'], true],
  ] as const) {
    test(title, async ($, on) => {
      const world = { ...mergedWorld(), orcaFails: [...orcaFails] }
      repoEngine(on, world, myPr, unattended)
      on('tool.run', () => bash('merged') as never)
      on('prompt.submit', ($, e) => ({ text: e.text }) as never)
      on('turn.complete', () => ({ text: '' }))
      await merge($)
      await $.prompt.submit({ text: '次' } as never)
      await $.turn.complete({ answer: '', reason: 'answer' } as never)
      expect(world.runs.includes('git -C /main worktree remove --force /wt')).toBe(expected)
    })
  }

  test('対話の実行では、マージしたターンや先に入った人のターンでは畳まず、知らせのターンの終わりに畳む', async ($, on) => {
    const clock = mock.clock(on)
    const world = mergedWorld()
    repoEngine(on, world, myPr)
    on('tool.run', () => bash('merged') as never)
    const notices: string[] = []
    on('prompt.submit', ($, e) => {
      notices.push(e.text)
      return { text: e.text } as never
    })
    on('turn.start', ($, e) => ({ turnId: e.turnId }))
    on('turn.complete', () => ({ text: '' }))
    const folded = () => foldedWt(world.runs)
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

  /** 対話の実行で、本文が body の自分の PR 12 を deploy を持つリポジトリでマージする世界。送った判定の入力を notices に残す。submitFails なら送れない。 */
  function attendedMerge(on: On, body: { text: string }, submitFails = false) {
    const clock = mock.clock(on)
    const world = mergedWorld({ '/main/claude.local.json': '{"deploy":{"workflow":"deploy.yml"}}' })
    repoEngine(on, world, args => (args.startsWith('pr view 12 --json author,body') ? `me\n${body.text}` : myPr(args)))
    on('tool.run', () => bash('merged') as never)
    const notices: string[] = []
    on('prompt.submit', ($, e) => {
      if (submitFails) throw new Error('送れない')
      notices.push(e.text)
      return { text: e.text } as never
    })
    on('turn.start', ($, e) => ({ turnId: e.turnId }))
    on('turn.complete', () => ({ text: '' }))
    return { clock, notices }
  }

  test('対話の実行では、判定の入力が届くまでメインのツールの呼び出しを止め、サブエージェントは止めない', async ($, on) => {
    const { clock, notices } = attendedMerge(on, { text: '## マージ後にやること\n\n- [ ] 本番で確かめる\n' })
    await $.turn.start({ text: 'マージして', turnId: 't-1' } as never)
    expect(shown(await runAllowed($, 'gh pr merge 12 --merge'))).toContain('届くまでツールは使えない')
    await clock.advance(0)
    expect((await runBash($, 'gh pr edit 12 --body x')).deny).toBe('マージ後の判定を待っている。次の入力を待て')
    expect((await $.tool.call({ tool: 'Bash', command: 'git status', agentId: 'a1' } as never)).deny).toBeUndefined()
    await $.turn.complete({ answer: '', reason: 'answer' } as never)
    await clock.advance(0)
    expect(notices).toHaveLength(1)
    expect((await runBash($, 'git status')).deny).toBe('マージ後の判定を待っている。次の入力を待て')
    await $.turn.start({ text: `The nt-developer plugin sent a message:\n${notices[0]}`, turnId: 't-notice' } as never)
    expect((await runBash($, 'git status')).deny).toBeUndefined()
  })

  test('判定の入力を送れなければ、ツールを止めっぱなしにしない', async ($, on) => {
    const { clock } = attendedMerge(on, { text: '' }, true)
    await runBash($, 'gh pr merge 12 --merge')
    await clock.advance(0)
    await clock.settle()
    expect((await runBash($, 'git status')).deny).toBeUndefined()
  })

  test('中断で終わったターンでも、捨てられた判定の知らせを人の次の入力に添え、ツールの止めを解く', async ($, on) => {
    const clock = mock.clock(on)
    const world = mergedWorld({ '/main/claude.local.json': '{"deploy":{"workflow":"deploy.yml"}}' })
    repoEngine(on, world, args => (args.startsWith('pr view 12 --json author,body') ? 'me\n## マージ後にやること\n\n- [ ] 本番で確かめる\n' : myPr(args)))
    on('tool.run', () => bash('merged') as never)
    const contexts: string[] = []
    on('prompt.submit', ($, e) => {
      // 人が中断した後は、人が入力するまでプラグインの入力をホストが捨てる
      if (e.text !== '続けて') return { drop: 'the session was stopped and nobody has sent input since' } as never
      contexts.push(...(e.context ?? []))
      return { text: e.text } as never
    })
    on('turn.start', ($, e) => ({ turnId: e.turnId }))
    on('turn.complete', () => ({ text: '' }))
    await $.turn.start({ text: 'マージして', turnId: 't-1' } as never)
    await runAllowed($, 'gh pr merge 12 --merge')
    await clock.advance(0)
    await $.turn.complete({ answer: '', reason: 'aborted' } as never)
    await clock.advance(0)
    await clock.settle()
    expect((await runBash($, 'git status')).deny).toBeUndefined()
    await $.prompt.submit({ text: '続けて' } as never)
    expect(contexts.join('\n')).toContain('このセッションで確かめろ')
    await $.prompt.submit({ text: '続けて' } as never)
    expect(contexts).toHaveLength(1)
  })

  test('判定はメインのターンが終わってから本文を読み直して数え、その時点で未チェックが無ければ確かめさせず畳む側へ回す', async ($, on) => {
    const body = { text: '## マージ後にやること\n\n- [ ] 本番で確かめる\n' }
    const { clock, notices } = attendedMerge(on, body)
    await $.turn.start({ text: 'マージして', turnId: 't-1' } as never)
    await runBash($, 'gh pr merge 12 --merge')
    await clock.advance(0)
    expect(notices).toEqual([])
    body.text = '## マージ後にやること\n\n- [x] 本番で確かめる\n'
    await $.turn.complete({ answer: '', reason: 'answer' } as never)
    await clock.advance(0)
    expect(notices.join('\n')).not.toContain('deploy_watch')
    expect(notices.join('\n')).toContain('畳む')
    await $.turn.start({ text: `The nt-developer plugin sent a message:\n${notices[0]}`, turnId: 't-notice' } as never)
  })

  test('判定の入力を送るときに未チェックが残っていれば、確かめさせる', async ($, on) => {
    const { clock, notices } = attendedMerge(on, { text: '## マージ後にやること\n\n- [ ] 本番で確かめる\n' })
    await runBash($, 'gh pr merge 12 --merge')
    await clock.advance(0)
    expect(notices.join('\n')).toContain('このセッションで確かめろ')
    await $.turn.start({ text: `The nt-developer plugin sent a message:\n${notices[0]}`, turnId: 't-notice' } as never)
  })

  test('無人の実行では、マージの後もツールを止めない', async ($, on) => {
    const world = mergedWorld()
    repoEngine(on, world, myPr, unattended)
    on('tool.run', () => bash('merged') as never)
    on('turn.complete', () => ({ text: '' }))
    expect(await merge($)).toContain('PR #12 をマージした')
    expect((await runBash($, 'git status')).deny).toBeUndefined()
  })

  test('worktree_fold を呼んだターンの終わりに、呼び出し元の環境変数を外して今のワークツリーを畳む', async ($, on) => {
    const world = mergedWorld()
    repoEngine(on, world)
    on('turn.complete', () => ({ text: '' }))
    const r = await $.tool.call({ tool: 'mcp__nt-developer__worktree_fold' } as never)
    expect(String(r.result)).toContain('このターンが終わったら')
    expect(world.runs.some(r => r.includes('worktree rm'))).toBe(false)
    await $.turn.complete({ answer: '', reason: 'answer' } as never)
    expect(foldedWt(world.runs)).toBe(true)
  })

  test('worktree_fold は PR がマージされていなければ、未コミットの変更があるとき予約しない', async ($, on) => {
    const world = { ...mergedWorld(), dirty: true }
    repoEngine(on, world, args => (args.startsWith('pr view --json state') ? 'OPEN' : undefined))
    on('turn.complete', () => ({ text: '' }))
    const r = await $.tool.call({ tool: 'mcp__nt-developer__worktree_fold' } as never)
    expect(String(r.result)).toContain('PR はマージされていないので、畳む予約をしなかった')
    await $.turn.complete({ answer: '', reason: 'answer' } as never)
    expect(world.runs.some(r => r.includes('worktree rm'))).toBe(false)
  })

  test('worktree_fold は PR を確かめられなければ、未コミットの変更があるとき予約しない', async ($, on) => {
    const world = { ...mergedWorld(), dirty: true }
    repoEngine(on, world)
    on('turn.complete', () => ({ text: '' }))
    const r = await $.tool.call({ tool: 'mcp__nt-developer__worktree_fold' } as never)
    expect(String(r.result)).toContain('畳む予約をしなかった')
    await $.turn.complete({ answer: '', reason: 'answer' } as never)
    expect(world.runs.some(r => r.includes('worktree rm'))).toBe(false)
  })

  test('worktree_fold は PR がマージ済みなら、未コミットの変更があっても消すファイルを知らせて強制で畳む', async ($, on) => {
    const world = { ...mergedWorld(), dirty: true }
    repoEngine(on, world, args => (args.startsWith('pr view --json state') ? 'MERGED' : undefined))
    on('turn.complete', () => ({ text: '' }))
    const r = await $.tool.call({ tool: 'mcp__nt-developer__worktree_fold' } as never)
    expect(String(r.result)).toContain('このターンが終わったらこのワークツリー（/wt）を畳む')
    expect(String(r.result)).toContain('a.ts, .orca/shots/x.png')
    await $.turn.complete({ answer: '', reason: 'answer' } as never)
    expect(forceFoldedWt(world.runs)).toBe(true)
  })

  test('worktree_fold は PR がマージされていなければ、変更が無くても強制では畳まない', async ($, on) => {
    const world = mergedWorld()
    repoEngine(on, world, args => (args.startsWith('pr view --json state') ? 'OPEN' : undefined))
    on('turn.complete', () => ({ text: '' }))
    await $.tool.call({ tool: 'mcp__nt-developer__worktree_fold' } as never)
    await $.turn.complete({ answer: '', reason: 'answer' } as never)
    expect(foldedWt(world.runs)).toBe(true)
    expect(forceFoldedWt(world.runs)).toBe(false)
  })

  test('worktree_fold は本体のチェックアウトなら PR がマージ済みでも畳まない', async ($, on) => {
    const world = { ...mergedWorld(), dirty: true, toplevel: '/main' }
    repoEngine(on, world, args => (args.startsWith('pr view --json state') ? 'MERGED' : undefined))
    on('turn.complete', () => ({ text: '' }))
    const r = await $.tool.call({ tool: 'mcp__nt-developer__worktree_fold' } as never)
    expect(String(r.result)).toContain('本体のチェックアウトなので畳まない')
    await $.turn.complete({ answer: '', reason: 'answer' } as never)
    expect(world.runs.some(r => r.includes('worktree rm'))).toBe(false)
  })

  test('作成者が自分でなければ引き継がない', async ($, on) => {
    const world = mergedWorld({ '/main/claude.local.json': '{"deploy":{"workflow":"deploy.yml"}}' })
    repoEngine(on, world, args => {
      if (args.startsWith('pr view 12 --json author,body')) return `${DELEGATED_AUTHOR}\n## マージ後にやること\n\n- [ ] 本番で確かめる\n`
      return args.startsWith('pr view 12 --json author') ? DELEGATED_AUTHOR : myPr(args)
    }, unattended)
    on('tool.run', () => bash('merged') as never)
    const message = await merge($)
    expect(message).toContain('PR #12 をマージした')
    expect(message).not.toContain('deploy_watch')
  })
})

describe('PR を作らずに終わった worker のワークツリー', () => {
  const DONE = 'orca orchestration send --from orca_session_id:me --type worker_done --subject "一覧" --body "終わった" --task-id t --dispatch-id d --outcome succeeded'
  const alone = '{"ok":true,"result":{"worktrees":[{"path":"/wt","liveTerminalCount":0,"agents":[{"orcaSessionId":"me","state":"working"}]}]}}'
  const noPr = (args: string) => (args.startsWith('pr list --head feature/ABC-1-x --state open') ? '0' : undefined)
  const world = (over: Partial<World> = {}): World => ({ files: { '/main/claude.local.json': '{"worktree":{"baseBranch":"main"}}' }, dirs: new Set(), runs: [], ahead: '0', ps: alone, ...over })

  async function finish($: Engine, on: On, w: World, gh: (args: string) => string | undefined = noPr) {
    repoEngine(on, w, gh, { ORCA_AGENT_SESSION_ID: 'me' })
    on('tool.run', () => bash('') as never)
    on('turn.complete', () => ({ text: '' }))
    await runBash($, DONE)
    await $.turn.complete({ answer: '', reason: 'answer' } as never)
    return w.runs.some(r => r.includes('worktree rm'))
  }

  test('変更も PR も無ければ、worker_done を送ったターンの終わりに畳む', async ($, on) => {
    const w = world()
    expect(await finish($, on, w)).toBe(true)
    expect(foldedWt(w.runs)).toBe(true)
  })

  for (const [title, over] of [
    ['未コミットの変更がある', { dirty: true }],
    ['元ブランチに無いコミットがある', { ahead: '2' }],
    ['自分以外の会話が同じワークツリーで動いている', { ps: '{"ok":true,"result":{"worktrees":[{"path":"/wt","agents":[{"orcaSessionId":"me","state":"working"},{"orcaSessionId":"other","state":"working"}]}]}}' }],
    ['Orca に問い合わせられない', { orcaFails: ['ps'] }],
  ] as const) {
    test(`${title}なら畳まない`, async ($, on) => {
      expect(await finish($, on, world(over as Partial<World>))).toBe(false)
    })
  }

  test('開いている PR があれば畳まない', async ($, on) => {
    expect(await finish($, on, world(), args => (args.startsWith('pr list --head') ? '1' : undefined))).toBe(false)
  })

  test('PR を確かめられなければ畳まない', async ($, on) => {
    expect(await finish($, on, world(), () => undefined)).toBe(false)
  })

  test('worker_done でない send では畳まない', async ($, on) => {
    const w = world()
    repoEngine(on, w, noPr, { ORCA_AGENT_SESSION_ID: 'me' })
    on('tool.run', () => bash('') as never)
    on('turn.complete', () => ({ text: '' }))
    await runBash($, 'orca orchestration send --from x --type escalation --subject "worker_done を送る前に" --body b')
    await $.turn.complete({ answer: '', reason: 'answer' } as never)
    expect(w.runs.some(r => r.includes('worktree rm'))).toBe(false)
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
    on('tool.run', () => bash('') as never)
    await runBash($, 'git fetch origin')
    await clock.advance(0)
    await clock.settle()
    expect(deleted).toEqual(['gripe-a'])
    expect(toasts.join('\n')).toContain('一度も push されず')
  })

  test('cd で別のワークツリーへ移って fetch したら、cd 先で掃除する', async ($, on) => {
    const clock = mock.clock(on)
    stubEngine(on)
    const roots: string[] = []
    on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
    on('fs.exists', () => ({ value: false }))
    on('fs.read', () => ({ deny: 'ENOENT' }))
    on('fs.stat', ($, e) => (e.path === '/wt2' ? { value: { kind: 'dir', size: 0, mtimeMs: 0, isLink: false } } : { deny: 'ENOENT' }))
    on('session.cwd', () => ({ value: '/wt' }))
    on('process.run', ($, e) => {
      if (e.argv[0] === 'git') roots.push(e.argv[2] ?? '')
      return ran('')
    })
    on('tool.run', () => bash('') as never)
    await runBash($, 'cd /wt2; git fetch origin')
    const ran = roots.length
    await clock.advance(0)
    await clock.settle()
    const pruned = roots.slice(ran)
    expect(pruned.length).toBeGreaterThan(0)
    expect(pruned.every(root => root === '/wt2')).toBe(true)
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
    on('tool.run', ($, e) => {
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
      const result = await runAllowed($, 'gh pr merge 12 --merge')
      expect(w.closed).toEqual([...closed])
      if (closed.length > 0) expect(shown(result)).toContain('開いたままのものを閉じました')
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
      if (args.includes('--show-toplevel')) return ran(`${world.toplevel ?? '/wt'}\n`)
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

describe('畳む前にワークツリーの中で取り残されたプロセスを止める', () => {
  const VITE = 'node /gone/frontend/node_modules/.bin/vite --mode mock'

  /** マージ済みのブランチ gone-1 のワークツリー /gone の中で、PID 4242 の vite が取り残されている本体 /main として答える。kill したコマンドを返す。 */
  function strayEngine(on: On, cwd: string): { kills: string[]; toasts: string[] } {
    const kills: string[] = []
    const toasts = stubEngine(on)
    on('env.get', ($, e) => ({ value: e.name === 'NT_UNATTENDED' ? '1' : undefined }))
    on('session.cwd', () => ({ value: cwd }))
    on('fs.exists', () => ({ value: false }))
    on('fs.read', () => ({ deny: 'ENOENT' }))
    on('process.run', ($, e) => {
      const argv = e.argv[0] === 'env' ? e.argv.slice(e.argv.indexOf('orca')) : e.argv
      if (argv[0] === 'sh' && (argv[2] ?? '').includes('lsof')) return ran(`900\n501\n---\n 4242     1  4242   501 ${VITE}\n  900     1   900   501 sh\n---\n`)
      if (argv[0] === 'ps') return ran(kills.length === 0 ? `4242 ${VITE}\n` : '')
      if (argv[0] === 'kill') {
        kills.push(argv.join(' '))
        return ran('')
      }
      if (argv[0] === 'pwd') return ran(`${e.init?.cwd ?? ''}\n`)
      if (argv[0] === 'orca') {
        if (argv[2] === 'ps') return ran('{"ok":true,"result":{"worktrees":[]}}')
        return ran(argv[1] === 'automations' ? '{"ok":true,"result":{"runs":[]}}' : '{"ok":true,"result":{}}')
      }
      if (argv[0] === 'gh') {
        const args = argv.slice(1).join(' ')
        if (args.startsWith('pr view 12 --json baseRefName,headRefName')) return ran('{"baseRefName":"main","headRefName":"gone-1"}')
        if (args.startsWith('pr view --json state')) return ran('MERGED\n')
        const out = myPr(args)
        return out === undefined ? ran('', 1) : ran(out)
      }
      if (argv[0] !== 'git') return ran('')
      const args = argv.slice(3).join(' ')
      if (args.includes('--show-toplevel')) return ran(`${cwd}\n`)
      if (args.includes('--git-common-dir')) return ran('/main/.git\n')
      if (args === 'worktree list --porcelain') return ran('worktree /main\nbranch refs/heads/main\n\nworktree /gone\nbranch refs/heads/gone-1\n')
      if (args === 'branch --show-current' || args === 'symbolic-ref --short HEAD') return ran(cwd === '/main' ? 'main\n' : 'gone-1\n')
      if (args === 'branch -vv') return ran('  gone-1 abc [origin/gone-1: gone] x\n')
      if (args.startsWith('for-each-ref')) return ran('main\torigin/main\ngone-1\torigin/gone-1\n')
      if (args.startsWith('rev-list')) return ran('0\n')
      return ran('')
    })
    on('tool.run', () => bash('') as never)

    return { kills, toasts }
  }

  test('本体でマージして head のワークツリーを畳むとき、中の vite を止めて知らせる', async ($, on) => {
    const { kills } = strayEngine(on, '/main')
    await $.tool.call({ tool: 'Skill', skill: 'review' } as never)
    const result = await runAllowed($, 'gh pr merge 12 --merge')
    expect(kills).toEqual(['kill -TERM 4242'])
    expect(shown(result)).toContain(`PID 4242（${VITE}）`)
  })

  test('fetch の後に消えたブランチのワークツリーを畳むとき、中の vite を止めて知らせる', async ($, on) => {
    const clock = mock.clock(on)
    const { kills, toasts } = strayEngine(on, '/main')
    await runBash($, 'git fetch origin')
    await clock.advance(0)
    await clock.settle()
    expect(kills).toEqual(['kill -TERM 4242'])
    expect(toasts.join('\n')).toContain(`PID 4242（${VITE}）`)
  })

  test('worktree_fold で自分のワークツリーを畳むとき、中の vite を止めて知らせる', async ($, on) => {
    const { kills, toasts } = strayEngine(on, '/gone')
    on('turn.complete', () => ({ text: '' }))
    await $.tool.call({ tool: 'mcp__nt-developer__worktree_fold' } as never)
    expect(kills).toEqual([])
    await $.turn.complete({ answer: '', reason: 'answer' } as never)
    expect(kills).toEqual(['kill -TERM 4242'])
    expect(toasts.join('\n')).toContain(`PID 4242（${VITE}）`)
  })
})
