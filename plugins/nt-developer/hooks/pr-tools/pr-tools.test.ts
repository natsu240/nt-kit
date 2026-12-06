import type { On } from 'claude-code'
import { describe, expect, mock, test, type Engine } from 'claude-code/testing'
import { memoryFs, ran, stubEngine, stubRepo } from '../testing'
import { awaitingApproval, ciGuide, judgeRollup, ruleOnlyApproval } from './ci'
import { captureSection, mdGrowthNote, mdTotals, planTickets, titleWithLinearId, withTickets } from './create'
import { envKeys } from './prepare'

describe('CI の結果', () => {
  test('失敗・実行中・通った（commit status の PENDING は添える）を分ける', () => {
    expect(judgeRollup([{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE' }])?.result).toBe('Failed')
    expect(judgeRollup([{ __typename: 'StatusContext', context: 'ci', state: 'ERROR' }])?.result).toBe('Failed')
    expect(judgeRollup([{ __typename: 'CheckRun', name: 'test', status: 'IN_PROGRESS' }])).toBeUndefined()
    expect(
      judgeRollup([
        { __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SKIPPED' },
        { __typename: 'StatusContext', context: 'deploy', state: 'PENDING' },
      ]),
    ).toEqual({ result: 'Passed', pendingStatuses: ['deploy'] })
  })

  test('走り直した同じチェックの前の回の CANCELLED だけを数えず、失敗と最後の回の CANCELLED は数える', () => {
    const run = (conclusion: string, startedAt: string, workflowName = 'PR のブランチ') => ({ __typename: 'CheckRun', name: 'branch', workflowName, status: 'COMPLETED', conclusion, startedAt })

    expect(judgeRollup([run('CANCELLED', '2026-12-02T09:44:31+09:00'), run('SUCCESS', '2026-12-02T09:44:38+09:00')])?.result).toBe('Passed')
    expect(judgeRollup([run('FAILURE', '2026-12-02T09:44:31+09:00'), run('SUCCESS', '2026-12-02T09:44:38+09:00')])?.result).toBe('Failed')
    expect(judgeRollup([run('SUCCESS', '2026-12-02T09:44:31+09:00'), run('CANCELLED', '2026-12-02T09:44:38+09:00')])?.result).toBe('Failed')
    expect(judgeRollup([run('CANCELLED', '2026-12-02T09:44:31+09:00'), run('SUCCESS', '2026-12-02T09:44:38+09:00', 'CI')])?.result).toBe('Failed')
  })

  test('失敗と時間切れではマージさせない', () => {
    expect(ciGuide(1, { result: 'Failed', pendingStatuses: [] })).toContain('マージするな')
    expect(ciGuide(1, { result: 'Timeout', pendingStatuses: [] })).toContain('まだ終わっていない')
    expect(ciGuide(1, { result: 'Passed', pendingStatuses: ['deploy'] })).toContain('deploy')
  })

  test('人への依頼の項目も、ツールで実行できるなら自分で実行させる', () => {
    const guide = ciGuide(1, { result: 'Passed', pendingStatuses: [] })
    expect(guide).toContain('人への依頼として書かれた項目も、MCP は ToolSearch で、CLI は `command -v` で探して実行できるなら自分で実行しろ')
    expect(guide).not.toContain('人への依頼として書かれた項目は実行せず')
  })

  test('Approve 待ちの PR は CI が通ってもマージを案内せず、Approve 後に待ち直させる', () => {
    const guide = ciGuide(1, { result: 'Passed', pendingStatuses: ['deploy'] }, true)
    expect(guide).toContain('Approve が付くまでマージするな')
    expect(guide).toContain('mcp__nt-developer__ci_wait')
    expect(guide).not.toContain('mcp__nt-developer__pr_merge')
    expect(ciGuide(1, { result: 'Passed', pendingStatuses: [] }, false)).toContain('mcp__nt-developer__pr_merge（pr: 1）')
  })

  test('Approve が必須のリポジトリと、reviewer が付いて Approve がまだ無い PR を Approve 待ちにする', () => {
    const me = { login: 'me' }
    expect(awaitingApproval({ author: me, reviewDecision: 'REVIEW_REQUIRED' })).toBe(true)
    expect(awaitingApproval({ author: me, reviewDecision: 'CHANGES_REQUESTED' })).toBe(true)
    expect(awaitingApproval({ author: me, reviewDecision: '', reviewRequests: [{ login: 'reviewer-a' }], latestReviews: [] })).toBe(true)
    expect(awaitingApproval({ author: me, reviewDecision: '', reviewRequests: [], latestReviews: [{ author: { login: 'reviewer-a' }, state: 'COMMENTED' }] })).toBe(true)
    expect(awaitingApproval({ author: me, reviewDecision: '', reviewRequests: [], latestReviews: [{ author: { login: 'reviewer-a' }, state: 'APPROVED' }] })).toBe(false)
    expect(awaitingApproval({ author: me, reviewDecision: 'APPROVED', reviewRequests: [{ login: 'reviewer-a' }] })).toBe(false)
  })

  test('reviewer も自分以外のレビューも無い PR は待たせない', () => {
    expect(awaitingApproval({ author: { login: 'me' }, reviewDecision: null, reviewRequests: [], latestReviews: [{ author: { login: 'me' }, state: 'COMMENTED' }] })).toBe(false)
  })

  test('merge.admin なら Approve 必須のルールだけが残る PR を待たせず、reviewer 付きは待たせる', () => {
    const me = { login: 'me' }
    const ruleOnly = { author: me, reviewDecision: 'REVIEW_REQUIRED', reviewRequests: [], latestReviews: [] }
    expect(ruleOnlyApproval(ruleOnly)).toBe(true)
    expect(awaitingApproval(ruleOnly, true)).toBe(false)
    expect(awaitingApproval(ruleOnly, false)).toBe(true)
    expect(awaitingApproval({ ...ruleOnly, reviewRequests: [{ login: 'reviewer-a' }] }, true)).toBe(true)
    expect(awaitingApproval({ ...ruleOnly, latestReviews: [{ author: { login: 'reviewer-a' }, state: 'COMMENTED' }] }, true)).toBe(true)
    expect(awaitingApproval({ author: me, reviewDecision: 'CHANGES_REQUESTED', latestReviews: [{ author: { login: 'reviewer-a' }, state: 'CHANGES_REQUESTED' }] }, true)).toBe(true)
  })

  test('ci_wait は claude.local.json の merge.admin を読み、Approve 必須のルールだけならマージを案内する', async ($, on) => {
    stubEngine(on)
    on('env.get', ($, e) => ({ value: e.name === 'NT_UNATTENDED' ? '1' : undefined }))
    on('session.cwd', () => ({ value: '/repo' }))
    memoryFs(on, new Map([['/repo/claude.local.json', JSON.stringify({ merge: { admin: true } })]]))
    on('process.run', ($, e) => {
      const argv = e.argv.join(' ')
      if (argv.includes('--show-toplevel')) return ran('/repo\n')
      if (argv.includes('--git-common-dir')) return ran('/repo/.git\n')
      if (argv.includes('pr checks')) return ran('no checks reported')
      if (argv.includes('reviewRequests')) return ran(JSON.stringify({ author: { login: 'me' }, reviewDecision: 'REVIEW_REQUIRED', reviewRequests: [], latestReviews: [] }))
      return ran('')
    })
    const result = await $.tool.call({ tool: 'mcp__nt-developer__ci_wait', pr: 7 } as never)
    expect(String(result.result)).toContain('mcp__nt-developer__pr_merge（pr: 7）')
    expect(String(result.result)).not.toContain('Approve が付くまでマージするな')
  })

  test('裏の ci_wait は届かなければ待ち直すよう返し、届けられなかったら toast と待ち直しの指示を送る', async ($, on) => {
    const toasts = stubEngine(on)
    const clock = mock.clock(on)
    on('env.get', () => ({ value: undefined }))
    on('session.cwd', () => ({ value: '/repo' }))
    on('fs.list', () => ({ value: [] }))
    on('process.run', ($, e) => {
      const argv = e.argv.join(' ')
      if (argv.includes('--show-toplevel')) return ran('/repo\n')
      if (argv.includes('statusCheckRollup')) return ran('<html>')
      return ran('')
    })
    const prompts: string[] = []
    on('prompt.submit', ($, e) => {
      prompts.push(e.text)
      return { text: e.text } as never
    })
    const result = await $.tool.call({ tool: 'mcp__nt-developer__ci_wait', pr: 7 } as never)
    expect(String(result.result)).toContain('全部終わっていればマージせず mcp__nt-developer__ci_wait（pr: 7）で待ち直せ。まだ走っていれば待ち直さずに待て')
    await clock.advance(1)
    expect(toasts.some(t => t.includes('PR #7 の CI 待ちの結果を届けられなかった'))).toBe(true)
    expect(prompts.at(-1)).toContain('マージせず mcp__nt-developer__ci_wait（pr: 7）で待ち直せ')
  })

  test('ci_wait は PR のレビューの状態を引き、Approve 待ちならマージを案内しない', async ($, on) => {
    stubEngine(on)
    on('env.get', ($, e) => ({ value: e.name === 'NT_UNATTENDED' ? '1' : undefined }))
    on('session.cwd', () => ({ value: '/repo' }))
    on('fs.list', () => ({ value: [] }))
    on('process.run', ($, e) => {
      const argv = e.argv.join(' ')
      if (argv.includes('--show-toplevel')) return ran('/repo\n')
      if (argv.includes('pr checks')) return ran('no checks reported')
      if (argv.includes('reviewRequests')) return ran(JSON.stringify({ author: { login: 'me' }, reviewDecision: '', reviewRequests: [{ login: 'reviewer-a' }], latestReviews: [] }))
      return ran('')
    })
    const result = await $.tool.call({ tool: 'mcp__nt-developer__ci_wait', pr: 7 } as never)
    expect(String(result.result)).toContain('Approve が付くまでマージするな')
    expect(String(result.result)).not.toContain('mcp__nt-developer__pr_merge')
  })
})

describe('PR の準備', () => {
  test('追加した差分から環境変数のキーを拾う', () => {
    const diff = ['+++ b/.env.example', '+API_KEY=xxx', '+++ b/app/a.ts', "+const u = process.env.BASE_URL", "+$x = env('DB_HOST');", '-OLD=1'].join('\n')
    expect(envKeys(diff)).toEqual(['API_KEY', 'BASE_URL', 'DB_HOST'])
  })
})

describe('マージ済みの PR があるブランチ', () => {
  /** headRef のコミットが sha で、マージ済みの PR #4083（head は abc）が引けるときの mode と、PR の検索に使ったコマンド。 */
  async function prepareMerged($: Engine, on: On, sha: string, input: Record<string, unknown>, headRef: string): Promise<{ mode: string; pr: { number: number } | null; lists: string[] }> {
    stubEngine(on)
    memoryFs(on, new Map())
    const lists: string[] = []
    on('session.cwd', () => ({ value: '/repo' }))
    on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
    on('process.run', ($, e) => {
      const argv = e.argv.join(' ')
      if (argv.includes('--show-toplevel') || argv.includes('--git-dir')) return ran('/repo\n')
      if (argv.includes('pr list --head')) {
        lists.push(argv)
        return ran(JSON.stringify({ number: 4083, state: 'MERGED', author: { login: 'me' }, baseRefName: 'staging', headRefOid: 'abc' }))
      }

      if (argv.endsWith(`rev-parse ${headRef}`)) return ran(`${sha}\n`)
      if (argv.includes('symbolic-ref --quiet')) return ran('feature\n')
      if (argv.includes('rev-list --count')) return ran('0\n')
      return ran('')
    })
    const r = await $.tool.call({ tool: 'mcp__nt-developer__pr_prepare', ...input } as never)

    return { ...(JSON.parse(String(r.result)) as { mode: string; pr: { number: number } | null }), lists }
  }

  const reused = { base: 'staging', head: 'develop-shared' }

  test('使い回しの head へマージ後にコミットが積まれていれば、古い PR を使わずに作る', async ($, on) => {
    const { mode, pr } = await prepareMerged($, on, 'def', reused, 'origin/develop-shared')
    expect(mode).toBe('create')
    expect(pr).toBeNull()
  })

  test('使い回しの head が動いていなければ merged を返す', async ($, on) => {
    const { mode, pr } = await prepareMerged($, on, 'abc', reused, 'origin/develop-shared')
    expect(mode).toBe('merged')
    expect(pr?.number).toBe(4083)
  })

  test('今のブランチは HEAD と比べ、動いていれば作る', async ($, on) => {
    expect((await prepareMerged($, on, 'def', {}, 'HEAD')).mode).toBe('create')
  })

  test('今のブランチの HEAD が動いていなければ merged を返し、base を問わず PR を探す', async ($, on) => {
    const { mode, lists } = await prepareMerged($, on, 'abc', {}, 'HEAD')
    expect(mode).toBe('merged')
    expect(lists[0]).toContain('(map(select(.state == "OPEN")) + .)[0]')
  })

  test('base を渡したら open の PR は base を問わず拾い、それ以外の PR だけ base で絞る', async ($, on) => {
    const { lists } = await prepareMerged($, on, 'abc', reused, 'origin/develop-shared')
    expect(lists[0]).toContain('(map(select(.state == "OPEN")) + map(select(.baseRefName == "staging")))[0]')
  })
})

describe('PR を作る前の base の取り込み', () => {
  test('作るときに base から遅れていれば取り込み、--head を渡したら取り込まない', async ($, on) => {
    stubEngine(on)
    memoryFs(on, new Map())
    const pulls: string[] = []
    on('session.cwd', () => ({ value: '/repo' }))
    on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
    on('clock.now', () => ({ value: 0 }))
    on('process.run', ($, e) => {
      const argv = e.argv.join(' ')
      if (argv.includes('--show-toplevel') || argv.includes('--git-dir')) return ran('/repo\n')
      if (argv.includes('symbolic-ref --quiet')) return ran('feature\n')
      if (argv.includes('symbolic-ref --short refs/remotes/origin/HEAD')) return ran('origin/main\n')
      if (argv.includes('rev-list --count')) return ran(pulls.length > 0 ? '0\n' : '2\n')
      if (argv.includes('pull --no-rebase')) {
        pulls.push(argv)
        return ran()
      }

      return ran('')
    })
    const prepare = async (input: Record<string, unknown>) => JSON.parse(String((await $.tool.call({ tool: 'mcp__nt-developer__pr_prepare', ...input } as never)).result)) as Record<string, unknown>
    const created = await prepare({ base: 'main' })
    expect(pulls).toHaveLength(1)
    expect(created.base_sync).toContain('取り込んだ')
    expect(created.behind_base).toBe(0)
    pulls.length = 0
    expect((await prepare({ base: 'main', head: 'other' })).base_sync).toBeUndefined()
    expect(pulls).toEqual([])
  })
})

describe('環境変数の共有', () => {
  test('差分が新しい環境変数を読むときだけ、共有の指示を返す', async ($, on) => {
    stubEngine(on)
    memoryFs(on, new Map())
    let diff = '+++ b/a.ts\n+const x = process.env.API_KEY\n'
    on('session.cwd', () => ({ value: '/repo' }))
    on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
    on('process.run', ($, e) => {
      const argv = e.argv.join(' ')
      if (argv.includes('--show-toplevel') || argv.includes('--git-dir')) return ran('/repo\n')
      if (argv.includes('symbolic-ref --quiet')) return ran('feature\n')
      if (argv.includes('rev-list --count')) return ran('0\n')
      if (/diff origin\/main\.\.\.HEAD$/.test(argv)) return ran(diff)
      return ran('')
    })
    const prepare = async () => JSON.parse(String((await $.tool.call({ tool: 'mcp__nt-developer__pr_prepare', base: 'main' } as never)).result)) as Record<string, unknown>
    const withKey = await prepare()
    expect(withKey.env_keys).toEqual(['API_KEY'])
    expect(withKey.env_note).toContain('チームに共有してください')
    diff = '+++ b/a.ts\n+const x = 1\n'
    expect((await prepare()).env_note).toBeUndefined()
  })
})

describe('PR の編集', () => {
  async function edit($: Engine, on: On, author: string, input: Record<string, unknown>): Promise<{ edits: string[]; result: Record<string, unknown> }> {
    stubEngine(on)
    memoryFs(on, new Map())
    const edits: string[] = []
    on('session.cwd', () => ({ value: '/repo' }))
    on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
    on('agent.list', () => ({ value: [] as never }))
    on('process.run', ($, e) => {
      const argv = e.argv.join(' ')
      if (argv.includes('--show-toplevel') || argv.includes('--git-dir')) return ran('/repo\n')
      if (argv.includes('api user')) return ran('me\n')
      if (argv.includes('pr view 5')) {
        return ran(JSON.stringify({ number: 5, state: 'OPEN', author: { login: author }, baseRefName: 'main', labels: [{ name: 'bug' }], assignees: [] }))
      }

      if (argv.includes('pr edit')) {
        edits.push(argv)
        return ran()
      }

      return ran('')
    })
    on('tool.call', { tool: 'Skill' }, () => ({ result: '' }) as never)
    await $.tool.call({ tool: 'Skill', skill: 'pr' } as never)
    const r = await $.tool.call({ tool: 'mcp__nt-developer__pr_prepare', pr: 5, ...input } as never)

    return { edits, result: JSON.parse(String(r.result)) as Record<string, unknown> }
  }

  test('自分の PR なら、無い assignee・label だけを足す', async ($, on) => {
    const { edits, result } = await edit($, on, 'me', { labels: ['bug', 'docs'] })
    expect(edits).toEqual(['gh pr edit 5 --add-assignee @me --add-label docs'])
    expect(result.edited).toContain('足した')
  })

  test('他人の PR は承認されるまで足さない', async ($, on) => {
    expect((await edit($, on, 'other', { labels: ['docs'] })).edits).toEqual([])
  })

  test('他人の PR でも承認されたら足す', async ($, on) => {
    expect((await edit($, on, 'other', { labels: ['docs'], edit_approved: true })).edits).toHaveLength(1)
  })
})

const CONFIG = { worktree: { baseBranch: 'develop', name: 'issue-<番号>' } }

async function prepareBase($: Engine, input: Record<string, unknown> = {}): Promise<{ base: string; base_candidates: string[] }> {
  const r = await $.tool.call({ tool: 'mcp__nt-developer__pr_prepare', ...input } as never)
  return JSON.parse(String(r.result)) as { base: string; base_candidates: string[] }
}

const baseSync = ($: Engine) => $.tool.call({ tool: 'mcp__nt-developer__base_sync' } as never)

describe('比較元をワークツリーの元ブランチから決める', () => {
  test('PR の準備は今のブランチの branch.<名前>.base を base にし、候補を返さない', async ($, on) => {
    stubRepo(on, { config: CONFIG, bases: { feature: 'refs/remotes/origin/staging' }, refs: ['staging', 'develop'] })
    expect(await prepareBase($)).toMatchObject({ base: 'staging', base_candidates: [] })
  })

  test('PR の準備で head を渡したら head の元ブランチを使う', async ($, on) => {
    stubRepo(on, { config: CONFIG, bases: { feature: 'refs/remotes/origin/staging', 'dev-x': 'develop' }, refs: ['staging', 'develop'] })
    expect((await prepareBase($, { head: 'dev-x' })).base).toBe('develop')
  })

  test('PR の準備で base を渡したらそれを優先する', async ($, on) => {
    stubRepo(on, { config: CONFIG, bases: { feature: 'refs/remotes/origin/staging' }, refs: ['staging'] })
    expect((await prepareBase($, { base: 'main' })).base).toBe('main')
  })

  test('取り込みは branch.<名前>.base が origin にあればそれを使う', async ($, on) => {
    stubRepo(on, { config: CONFIG, bases: { feature: 'refs/remotes/origin/staging' }, refs: ['staging'] })
    expect((await baseSync($)).result).toContain('origin/staging から遅れていない')
  })

  test('取り込みは origin に無い値を使わず設定値に戻る', async ($, on) => {
    stubRepo(on, { config: CONFIG, bases: { feature: 'abc1234' } })
    expect((await baseSync($)).result).toContain('origin/develop から遅れていない')
  })

  test('取り込みは branch.<名前>.base が無ければ設定値を使う', async ($, on) => {
    stubRepo(on, { config: CONFIG })
    expect((await baseSync($)).result).toContain('origin/develop から遅れていない')
  })
})

describe('PR の作成', () => {
  test('本文に他リポジトリの参照があれば、push も作成もせずに止める', async ($, on) => {
    stubEngine(on)
    const runs: string[] = []
    on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
    on('session.cwd', () => ({ value: '/repo' }))
    on('clock.now', () => ({ value: 1 }))
    on('fs.write', () => ({ value: undefined }))
    on('fs.read', ($, e) => (e.path.endsWith('.md') ? { value: 'other/repo#3 を参照' } : { deny: 'ENOENT' }))
    on('process.run', ($, e) => {
      runs.push(e.argv.join(' '))
      return e.argv.includes('--show-toplevel') ? ran('/repo\n') : ran('')
    })
    on('tool.call', () => ({ result: '' }) as never)
    await $.tool.call({ tool: 'Skill', skill: 'pr' } as never)
    const result = await $.tool.call({ tool: 'mcp__nt-developer__pr_create', title: 't', body: 'other/repo#3 を参照', base: 'main' } as never)
    expect(String(result.result)).toContain('他リポジトリ')
    expect(runs.some(r => r.includes(' push ') || r.includes('pr create'))).toBe(false)
  })

  test('本文に無いパスの attach なら push も作成もせずに止め、同じパスなら作る', async ($, on) => {
    stubEngine(on)
    const runs: string[] = []
    on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
    on('session.cwd', () => ({ value: '/repo' }))
    on('clock.now', () => ({ value: 1 }))
    on('fs.write', () => ({ value: undefined }))
    on('fs.read', () => ({ deny: 'ENOENT' }))
    on('process.run', ($, e) => {
      const argv = e.argv.join(' ')
      runs.push(argv)
      if (argv.includes('--show-toplevel')) return ran('/repo\n')
      if (argv.includes('symbolic-ref')) return ran('feature\n')
      if (argv.includes('pr create')) return ran('https://github.com/o/r/pull/7\n')
      return ran('')
    })
    on('tool.call', () => ({ result: '' }) as never)
    await $.tool.call({ tool: 'Skill', skill: 'pr' } as never)
    const create = (path: string) => $.tool.call({ tool: 'mcp__nt-developer__pr_create', title: 't', body: `![前](${path})`, base: 'main', attach: ['/s/before-01.png#前'] } as never)
    expect(String((await create('before-01.png')).result)).toContain('何も書いていない')
    expect(runs.some(r => r.includes(' push ') || r.includes('pr create'))).toBe(false)
    await create('/s/before-01.png')
    expect(runs.some(r => r.includes('pr create') && r.includes('--attach'))).toBe(true)
  })

  /** ブランチ branch で PR 7 を作り、Issue の ID の問い合わせを fails 回だけ失敗させて issues を紐付ける。 */
  async function createLinking($: Engine, on: On, branch: string, issues: number[], fails: number) {
    stubEngine(on)
    const runs: string[] = []
    let failures = 0
    on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
    on('session.cwd', () => ({ value: '/repo' }))
    on('clock.now', () => ({ value: 1 }))
    on('fs.write', () => ({ value: undefined }))
    on('fs.read', () => ({ deny: 'ENOENT' }))
    on('process.run', ($, e) => {
      const argv = e.argv.join(' ')
      runs.push(argv)
      if (argv.includes('--show-toplevel')) return ran('/repo\n')
      if (argv.includes('symbolic-ref')) return ran(`${branch}\n`)
      if (argv.includes('pr create')) return ran('https://github.com/o/r/pull/7\n')
      if (argv.startsWith('gh pr view 7 --json id')) return ran('PR_7\n')
      if (argv.includes('title,url')) return ran('', 1)
      if (argv.startsWith('gh issue view')) return failures++ < fails ? ran('', 1, 'HTTP 502') : ran('I_1\n')
      return ran('')
    })
    on('tool.call', () => ({ result: '' }) as never)
    await $.tool.call({ tool: 'Skill', skill: 'pr' } as never)
    const result = await $.tool.call({ tool: 'mcp__nt-developer__pr_create', title: 't', body: '本文', base: 'main', issues } as never)
    return { message: String(result.result), mutations: runs.filter(r => r.startsWith('gh api graphql')).length }
  }

  test('Issue の紐付けに失敗しても、やり直して紐付けば何も知らせない', async ($, on) => {
    const { message, mutations } = await createLinking($, on, 'issue-5', [5], 2)
    expect(mutations).toBe(1)
    expect(message).not.toContain('紐付けられなかった')
  })

  test('最後まで紐付けられなくても止めず、ブランチの Issue はマージ後に閉じ、それ以外は手で閉じるよう知らせる', async ($, on) => {
    const { message, mutations } = await createLinking($, on, 'issue-5', [5, 6], 99)
    expect(mutations).toBe(0)
    expect(message).toContain('HTTP 502')
    expect(message).not.toContain('報告して止まれ')
    expect(message).toContain('#5 はマージ後の後始末がブランチから引いて閉じる')
    expect(message).toContain('#6 はブランチから引けない')
  })

  test('ブランチ名の Issue の状態を In review へ進める', async ($, on) => {
    stubEngine(on)
    const sets: string[] = []
    on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
    on('session.cwd', () => ({ value: '/repo' }))
    on('clock.now', () => ({ value: 1 }))
    on('fs.write', () => ({ value: undefined }))
    on('fs.read', () => ({ deny: 'ENOENT' }))
    const statuses = [
      { id: 'P', name: 'In progress', category: { key: 'started' } },
      { id: 'R', name: 'In review', category: { key: 'started' } },
    ]
    on('process.run', ($, e) => {
      const argv = e.argv.join(' ')
      if (argv.includes('--show-toplevel')) return ran('/repo\n')
      if (argv.includes('symbolic-ref')) return ran('issue-5\n')
      if (argv.includes('remote get-url')) return ran('git@github.com:o/r.git\n')
      if (argv.includes('pr create')) return ran('https://github.com/o/r/pull/7\n')
      if (argv.includes('planningStatuses')) return ran(JSON.stringify({ data: { repository: { planningStatuses: { nodes: statuses }, issue: { id: 'I_5', status: { id: 'P' } } } } }))
      if (argv.includes('setIssueStatus')) sets.push(argv)
      return ran('')
    })
    on('tool.call', () => ({ result: '' }) as never)
    await $.tool.call({ tool: 'Skill', skill: 'pr' } as never)
    const result = await $.tool.call({ tool: 'mcp__nt-developer__pr_create', title: 't', body: '本文', base: 'main' } as never)
    expect(sets).toHaveLength(1)
    expect(sets[0]).toContain('status=R')
    expect(String(result.result)).toContain('Issue #5 の状態を In review にした')
  })

})

describe('PR 本文の対象チケット', () => {
  const own = { n: 5, line: '- [#5 計画](https://github.com/o/r/issues/5)' }

  test('なし の1行だけなら置き換え、ほかの節は変えない', () => {
    const body = '## 影響範囲\n\nA\n\n## 対象チケット\n\nなし（チケットの無い作業）\n\n## 懸念点\n\nB\n'
    expect(withTickets(body, [own])).toBe('## 影響範囲\n\nA\n\n## 対象チケット\n\n- [#5 計画](https://github.com/o/r/issues/5)\n\n## 懸念点\n\nB\n')
  })

  test('既に載っている Issue は足さず、載っていない Issue は末尾に足す', () => {
    const listed = '## 対象チケット\n\n- [#5 計画](https://github.com/o/r/issues/5)\n'
    expect(withTickets(listed, [own])).toBe(listed)
    expect(withTickets('## 対象チケット\n\n- https://github.com/o/r/issues/5\n', [own])).toBe('## 対象チケット\n\n- https://github.com/o/r/issues/5\n')
    expect(withTickets('## 対象チケット\n\n- [#55 別](https://github.com/o/r/issues/55)', [own])).toBe('## 対象チケット\n\n- [#55 別](https://github.com/o/r/issues/55)\n- [#5 計画](https://github.com/o/r/issues/5)')
  })

  test('節が無ければ本文の末尾に節を足し、入れる Issue が無ければ変えない', () => {
    expect(withTickets('## 変更概要\n\nA\n', [own])).toBe('## 変更概要\n\nA\n\n## 対象チケット\n\n- [#5 計画](https://github.com/o/r/issues/5)\n')
    expect(withTickets('## 対象チケット\n\nなし（チケットの無い作業）\n', [])).toBe('## 対象チケット\n\nなし（チケットの無い作業）\n')
  })

  test('pr_create はブランチの Issue を本文に入れて PR を作る', async ($, on) => {
    stubEngine(on)
    const files = new Map<string, string>()
    memoryFs(on, files)
    on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
    on('session.cwd', () => ({ value: '/repo' }))
    on('clock.now', () => ({ value: 1 }))
    on('process.run', ($, e) => {
      const argv = e.argv.join(' ')
      if (argv.includes('--show-toplevel')) return ran('/repo\n')
      if (argv.includes('symbolic-ref')) return ran('issue-5\n')
      if (argv.includes('title,url')) return ran(JSON.stringify({ title: '計画', url: 'https://github.com/o/r/issues/5' }))
      if (argv.includes('pr create')) return ran('https://github.com/o/r/pull/7\n')
      return ran('')
    })
    on('tool.call', () => ({ result: '' }) as never)
    await $.tool.call({ tool: 'Skill', skill: 'pr' } as never)
    await $.tool.call({ tool: 'mcp__nt-developer__pr_create', title: 't', body: '## 対象チケット\n\nなし（チケットの無い作業）\n', base: 'main' } as never)
    expect(files.get('/home/u/.claude/state/pr-create/1.md')).toContain('- [#5 計画](https://github.com/o/r/issues/5)')
    expect(files.get('/home/u/.claude/state/pr-create/1.md')).not.toContain('なし')
  })
})

describe('PR のタイトル', () => {
  test('Linear の ID がタイトルに無ければ先頭に付け、あれば付けない', () => {
    expect(titleWithLinearId('直す', 'ABC-12')).toBe('[ABC-12] 直す')
    expect(titleWithLinearId('[abc-12] 直す', 'ABC-12')).toBe('[abc-12] 直す')
    expect(titleWithLinearId('直す', '')).toBe('直す')
    expect(titleWithLinearId('直す', undefined)).toBe('直す')
  })
})

describe('計画から作る PR 本文の節', () => {
  const PLAN = [
    '## 画面テスト結果',
    '',
    '| 場所と操作 | 変更前 | 変更後 | 違い |',
    '|---|---|---|---|',
    '| 一覧を開く | ![前](https://x/a.png) | ![後](https://x/b.png) |  |',
    '',
    '## 参照',
    '',
    '- **チケット（Linear）**: [AB-1 直す](https://linear.app/t/AB-1)（付記）',
    '- **元にした仕様**: [仕様](https://example.com/spec)',
  ].join('\n')

  test('参照節のチケットのリンクだけを拾い、対象チケット節に無ければ足す', () => {
    const tickets = planTickets(PLAN)
    expect(tickets).toEqual([{ url: 'https://linear.app/t/AB-1', line: '- [AB-1 直す](https://linear.app/t/AB-1)' }])
    expect(withTickets('## 対象チケット\n\nなし（無い）\n', tickets)).toContain('- [AB-1 直す](https://linear.app/t/AB-1)')
    expect(withTickets('## 対象チケット\n\n- [AB-1](https://linear.app/t/AB-1)\n', tickets)).not.toContain('AB-1 直す')
  })

  test('画面テスト結果の表から、番号付きの前後の表を畳んだ節を作る', () => {
    expect(captureSection(PLAN)).toContain('<summary>実装前後のキャプチャ（1 件）</summary>')
    expect(captureSection(PLAN)).toContain('| 1 | 一覧を開く | ![前](https://x/a.png) | ![後](https://x/b.png) |')
    expect(captureSection('## 参照\n')).toBeUndefined()
  })

})

describe('PR で増えた md の知らせ', () => {
  test('毎回読む md と plugins 配下の残りの md を分けて数え、ほかのファイルは数えない', () => {
    const tree = [
      '100644 blob a1\t   10\tCLAUDE.md',
      '100644 blob a2\t   20\t.claude/rules/x.md',
      '100644 blob a3\t   30\tplugins/p/output-styles/ja.md',
      '100644 blob a4\t   40\tplugins/p/skills/s/SKILL.md',
      '100644 blob a5\t   50\tREADME.md',
      '100644 blob a6\t   60\tplugins/p/hooks/a.ts',
    ].join('\n')
    expect(mdTotals(tree)).toEqual({ always: 60, other: 40 })
  })

  test('増えた区分だけを、前後のバイト数と増えた量で知らせる', () => {
    const note = mdGrowthNote({ always: 100, other: 500 }, { always: 120, other: 400 })
    expect(note).toContain('毎回読む mdは 100 → 120 バイト（+20）')
    expect(note).not.toContain('plugins 配下')
  })

  test('どの区分も増えていなければ知らせない', () => {
    expect(mdGrowthNote({ always: 100, other: 500 }, { always: 100, other: 450 })).toBeUndefined()
  })
})
