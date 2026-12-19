import type { On } from 'claude-code'
import { describe, expect, test, type Engine } from 'claude-code/testing'
import { DELEGATED_AUTHOR, ran, stubEngine } from '../testing'
import { rewriteBashCommand } from './rewrite'

type Runner = (argv: readonly string[]) => ReturnType<typeof ran> | undefined

/** Bash の実行・git と gh・ファイル・作業ディレクトリに答える。runner が undefined を返したコマンドは失敗にする。 */
function gitEngine(on: On, runner: Runner = () => undefined, options: { files?: Record<string, string>; fail?: (command: string) => boolean; ran?: string[] } = {}) {
  stubEngine(on)
  on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('clock.now', () => ({ value: 1_000_000_000 }))
  on('fs.stat', () => ({ deny: 'ENOENT' }))
  on('fs.read', ($, e) => {
    const text = Object.entries(options.files ?? {}).find(([suffix]) => e.path.endsWith(suffix))?.[1]
    return text === undefined ? { deny: 'ENOENT' } : { value: text }
  })
  on('process.run', ($, e) => runner(e.argv) ?? ran('', 1))
  on('tool.call', ($, e) => {
    if (e.tool !== 'Bash') return { result: '' } as never
    const command = (e as { command: string }).command
    options.ran?.push(command)
    if (options.fail?.(command)) return { isError: true, result: 'Error', text: 'Error' } as never
    return { result: { stdout: '', stderr: '', interrupted: false } } as never
  })
}

async function denial($: Engine, command: string): Promise<string | undefined> {
  return (await $.tool.call({ tool: 'Bash', command } as never)).deny
}

function cases(title: string, expected: 'deny' | 'pass', commands: readonly string[], runner?: Runner) {
  test(title, async ($, on) => {
    gitEngine(on, runner)
    for (const command of commands) {
      for (const skill of ['commit', 'pr']) await $.tool.call({ tool: 'Skill', skill } as never)
      expect([command, (await denial($, command)) !== undefined]).toEqual([command, expected === 'deny'])
    }
  })
}

describe('データベースの作り直し', () => {
  cases('作り直しと中身を消す SQL は止める', 'deny', [
    'php artisan migrate:fresh',
    'docker compose exec app php artisan migrate:fresh --seed',
    'php artisan db:wipe',
    'mysql -u root -e "TRUNCATE TABLE users"',
    'psql -U postgres -c "DROP DATABASE app"',
    'mysql -u root -e "drop table users"',
    'php artisan db --execute="TRUNCATE users"',
    'mysql -u root -e "DROP TABLE users" && echo test_db',
  ])
  cases('test_db・読み取り・メッセージの中の語は止めない', 'pass', [
    'php artisan migrate:fresh --database=test_db',
    'mysql -u root test_db -e "TRUNCATE TABLE users"',
    'php artisan migrate',
    "grep -rn 'TRUNCATE' ./database",
    "git commit -m 'DROP TABLE を含む migration を削除した'",
    'mysql -u root -e "SELECT * FROM users LIMIT 10"',
  ])
})

describe('ワークツリーの作り方', () => {
  cases('git worktree add は止める', 'deny', [
    'git worktree add ../wt -b issue-1',
    'git -C /tmp/repo worktree add --detach /tmp/wt',
    '/usr/bin/git worktree add ../wt issue-1',
  ])
  cases('一覧・削除・ヘルプ・orca worktree create・本文の中の語は止めない', 'pass', [
    'orca worktree create --repo path:/r --name a',
    'git worktree list --porcelain',
    'git worktree remove ../wt',
    "orca worktree create --repo path:/r --name a --agent claude --prompt 'x'",
    'orca worktree create --help',
    "grep -rn 'git worktree add' ./docs",
    "git commit -m 'orca worktree create を直した'",
  ])
  test('git worktree add の拒否文は、worktree_start で作り、読むだけなら git archive で済むと案内する', async ($, on) => {
    gitEngine(on)
    const reason = (await denial($, 'git worktree add --detach /tmp/wt origin/main')) ?? ''
    expect([reason.includes('worktree_start'), reason.includes('git archive')]).toEqual([true, true])
  })
})

describe('シークレットの git add', () => {
  const FILES = {
    '/repo/.env': 'DB_PASSWORD=prod\n',
    '/repo/certs/key.pem': '-----BEGIN RSA PRIVATE KEY-----\nx\n',
    '/repo/config/.env.production': `GITHUB_TOKEN=ghp_${'a'.repeat(36)}\n`,
    '/repo/.env.test': 'DB_PASSWORD=secret\nAPP_KEY=base64:dummy\n',
    '/repo/.env.ci': `STRIPE_SECRET_KEY=sk_live_${'a'.repeat(24)}\n`,
    '/repo/.env.testing': `SERVICE_TOKEN=${'x9'.repeat(16)}\n`,
    '/repo/.env.example': 'API_KEY=\n',
    '/repo/certs/ca.pem': '-----BEGIN CERTIFICATE-----\nx\n',
  }

  /** ファイルの中身を持たせて、止めるかどうかを確かめる。 */
  function contentCases(title: string, expected: 'deny' | 'pass', commands: readonly string[]) {
    test(title, async ($, on) => {
      gitEngine(on, undefined, { files: FILES })
      for (const command of commands) {
        for (const skill of ['commit']) await $.tool.call({ tool: 'Skill', skill } as never)
        expect([command, (await denial($, command)) !== undefined]).toEqual([command, expected === 'deny'])
      }
    })
  }

  contentCases('秘密の値が入ったファイル・読めないファイルは止める', 'deny', [
    'git add .env',
    'git add certs/key.pem',
    'git add "config/.env.production"',
    'git add secrets.yml',
    'git add .env.ci',
    'git add .env.testing',
  ])
  contentCases('ダミーの値だけのファイル・公開用の証明書・パス無指定の -A・git add .・メッセージの中の語は止めない', 'pass', [
    'git add -A',
    'git add .',
    'git add .env.test',
    'git add .env.example',
    'git add certs/ca.pem',
    'git add config/secrets.yml.enc',
    'git add -A src/',
    "git commit -m 'git add . を止めた'",
    'git add src/app.ts',
  ])
  cases('追跡済みのシークレットは止めない', 'pass', ['git add .env'], argv => (argv.includes('ls-files') ? ran() : undefined))
})

const ME = 'me'
const COLLEAGUE = 'colleague-a'

/** レビューの状態。34 は引けない。31・32 は自分が Approve 済み、33 は自分の最新が COMMENTED。 */
const REVIEWS: Record<string, object> = {
  '31': { latestReviews: [{ author: { login: ME.toLowerCase() }, state: 'APPROVED' }], reviewRequests: [] },
  '32': { latestReviews: [{ author: { login: ME }, state: 'APPROVED' }], reviewRequests: [] },
  '33': { latestReviews: [{ author: { login: COLLEAGUE }, state: 'APPROVED' }, { author: { login: ME }, state: 'COMMENTED' }], reviewRequests: [] },
}

/** PR 12 は自分、20 はマージしてよい作成者、30 は dependabot、31〜34 は Renovate、40 は他人、42 は依存更新でない bot が作った PR として gh に答える。 */
const authors: Runner = argv => {
  if (argv.includes('user')) return ran(`${ME}\n`)
  const pr = argv[3] ?? ''
  const login = { '12': ME.toUpperCase(), '20': DELEGATED_AUTHOR.toUpperCase(), '30': 'app/dependabot', '31': 'app/pt-sample-db-renovate', '32': 'renovate[bot]', '33': 'app/pt-sample-db-renovate', '34': 'renovate[bot]', '40': COLLEAGUE, '42': 'app/copilot-swe-agent' }[pr]
  if (login === undefined) return undefined
  if (argv.includes('author')) return ran(`${login}\n`)
  const reviews = REVIEWS[pr]
  if (argv.includes('author,reviewDecision,reviewRequests,latestReviews,reviews') && reviews !== undefined) return ran(JSON.stringify({ author: { login }, ...reviews }))
  return undefined
}

/** 作成者に答えたうえで、止める・止めないかを確かめる。 */
function authorCases(title: string, expected: 'deny' | 'pass', commands: readonly string[], files: Record<string, string> = {}) {
  test(title, async ($, on) => {
    gitEngine(on, authors, { files })
    for (const command of commands) {
      for (const skill of ['commit', 'pr']) await $.tool.call({ tool: 'Skill', skill } as never)
      const reason = await denial($, command)
      expect([command, expected === 'deny' ? /マージしてよい作成者|GraphQL・curl/.test(reason ?? '') : reason === undefined]).toEqual([command, true])
    }
  })
}

describe('マージと pull', () => {
  cases('番号を省いたマージ・squash は止める', 'deny', [
    'gh pr merge --merge',
    'gh pr merge 12 --squash',
    'gh pr merge 12 -s',
    'gh -R o/r pr merge --merge',
    'gh --repo=o/r pr merge 12 --squash',
  ])
  authorCases('自分・マージしてよい作成者・dependabot・自分が Approve した Renovate の PR のマージと、マージでない呼び出しは止めない', 'pass', [
    'gh pr merge 12 --merge --delete-branch',
    'gh pr merge 31 --repo o/r --merge --admin',
    'gh pr merge 32 --merge',
    'gh -R o/r pr merge 12 --merge',
    'gh pr merge 20 --merge',
    'gh pr merge 30 --merge --auto',
    'gh pr merge 40 --disable-auto',
    'gh api repos/o/r/pulls/12/merge -X PUT -f merge_method=merge',
    'gh api repos/o/r/pulls/40/merge',
    'gh api repos/o/r/pulls/40',
    'gh pr view 40 --json author',
    'git pull --ff-only',
  ])
  authorCases('他人・依存更新でない bot・自分が Approve していない Renovate の PR のマージと、PR を特定できないマージは止める', 'deny', [
    'gh pr merge 40 --merge',
    'gh pr merge 42 --merge',
    'gh pr merge 33 --repo o/r --merge --admin',
    'gh pr merge 34 --merge',
    'gh pr merge 40 --merge --auto',
    'gh pr merge 41 --merge',
    'gh -R o/r pr merge 40 --merge',
    'gh api repos/o/r/pulls/40/merge -X PUT',
    'gh api -X PUT "repos/{owner}/{repo}/pulls/40/merge" -f merge_method=merge',
    "gh api graphql -f query='mutation { mergePullRequest(input: {pullRequestId: \"x\"}) { clientMutationId } }'",
    'curl -X PUT -H "Authorization: token x" https://api.github.com/repos/o/r/pulls/40/merge',
    'gh pr merge 12 --merge && gh pr merge 40 --merge',
    'gh pr merge 12 --merge; gh api repos/o/r/pulls/40/merge -X PUT',
    'gh pr merge 40 --disable-auto && gh pr merge 40 --merge',
    'gh api graphql --input /repo/merge.json',
    'gh api graphql -F query=@/repo/missing.graphql',
    'curl -d @/repo/merge.json https://api.github.com/graphql',
  ])
  authorCases('マージでない GraphQL の入力ファイルは止めない', 'pass', ['gh api graphql --input /repo/query.json'], {
    '/repo/merge.json': '{"query":"mutation { mergePullRequest(input: {}) { clientMutationId } }"}',
    '/repo/query.json': '{"query":"{ viewer { login } }"}',
  })
  authorCases('他人の PR へこちらでマージすると書いた投稿は止める', 'deny', [
    'gh pr review 40 --approve --body "問題ございませんでしたので、承認いたします。こちらでマージまで進めさせていただきます。"',
    'gh pr comment 40 --body "マージいたします。"',
    'gh pr comment 12 --body ok && gh pr comment 40 --body "マージいたします。"',
    'gh pr review 40 -R o/other --approve --body "こちらでマージいたします。"',
    'gh -R o/other pr comment 40 --body "マージいたします。"',
  ])
  authorCases('自分・マージしてよい作成者の PR への宣言と、相手に任せる文は止めない', 'pass', [
    'gh pr review 20 --approve --body "こちらでマージまで進めさせていただきます。"',
    'gh pr comment 12 --body "マージします。"',
    'gh pr review 40 --approve --body "修正後は再レビューを待たずマージしていただいて構いません。"',
    'gh pr review 40 --approve --body "マージまで進めていただけますでしょうか。"',
    'gh pr comment 40 --body "マージを進めてほしいです。"',
    'gh pr comment 40 --body "マージまで進めてくださると助かります。"',
    'gh pr comment 40 --body "マージを進めてよろしいでしょうか。"',
    'gh pr comment 40 --body "修正後にマージしますか？"',
  ])
  test('自分の PR への gh pr review は種類を問わず止め、会話のコメント・スレッドへの返信・他人の PR へのレビューは止めない', async ($, on) => {
    gitEngine(on, authors)
    for (const [command, denied] of [
      ['gh pr review 12 --comment --body-file /tmp/b.md', true],
      ['gh pr review 12 --approve', true],
      ['gh pr review 12 -r --body x', true],
      ['gh pr comment 40 --body ok && gh pr review 12 --comment --body x', true],
      ['gh pr comment 12 --body-file /tmp/b.md', false],
      ['gh api -X POST repos/o/r/pulls/12/comments/5/replies -F body=@/tmp/b.md', false],
      ['gh pr review 40 --comment --body x', false],
    ] as const) {
      const reason = (await denial($, command)) ?? ''
      expect([command, reason.includes('gh pr review を打つな')]).toEqual([command, denied])
    }
  })
  cases('未コミットの変更があれば pull を止める', 'deny', ['git pull'], argv => (argv.includes('status') ? ran(' M a.ts\n') : undefined))
})

describe('本体のチェックアウトでのブランチ作成', () => {
  const mainCheckout: Runner = argv => {
    const key = argv.slice(3).join(' ')
    if (key.includes('--git-common-dir') || key.includes('--git-dir')) return ran('/code/x/.git\n')
    return undefined
  }
  const enforce = (config: unknown) => ({ files: { '/code/x/claude.local.json': JSON.stringify(config) } })

  test('claude.local.json の worktree.enforce が true の本体では止める', async ($, on) => {
    gitEngine(on, mainCheckout, enforce({ worktree: { enforce: true } }))
    expect(await denial($, 'gh issue develop 1 --checkout')).toContain('x は本体のチェックアウトにブランチを切らない運用')
    expect(await denial($, 'gh issue develop 1 --list')).toBeUndefined()
  })

  test('worktree.enforce を書いていない本体では止めない', async ($, on) => {
    gitEngine(on, mainCheckout, enforce({ worktree: { baseBranch: 'main' } }))
    expect(await denial($, 'gh issue develop 1 --checkout')).toBeUndefined()
  })
})

describe('本体のチェックアウトでのコミットの切り替え', () => {
  const REFS = ['main', 'feature', 'abc1234', 'origin/main', 'HEAD~1']
  /** worktree が真ならワークツリー、偽なら本体として答える。今のブランチは main、remote だけにある feature2 はリモートのブランチとして引ける。 */
  const checkout =
    (worktree: boolean): Runner =>
    argv => {
      const key = argv.slice(3).join(' ')
      if (key.includes('--git-common-dir')) return ran('/code/x/.git\n')
      if (key.includes('--git-dir')) return ran(worktree ? '/code/x/.git/worktrees/w\n' : '/code/x/.git\n')
      if (key === 'symbolic-ref --short HEAD') return ran('main\n')
      if (key.startsWith('rev-parse --verify --quiet')) return REFS.some(r => key.endsWith(` ${r}^{commit}`)) ? ran('x\n') : undefined
      if (key.startsWith('for-each-ref')) return key.endsWith('/feature2') ? ran('refs/remotes/origin/feature2\n') : ran('')
      return undefined
    }

  cases(
    '本体で別のコミットへ切り替える形は止める',
    'deny',
    [
      'gh pr checkout 775 --detach -f',
      'gh -R o/r pr checkout 775',
      'git checkout feature',
      'git checkout -q abc1234',
      'git checkout HEAD~1',
      'git checkout feature2',
      'git checkout --detach',
      'git checkout --detach origin/main',
      'git checkout -',
      'git checkout -b issue-1 origin/main',
      'git switch feature',
      'git switch --detach origin/main',
      'git switch -d abc1234',
      'git switch -c issue-1 origin/main',
      'git switch --orphan empty',
      'git switch -',
      'git status && git -C /code/x checkout feature',
    ],
    checkout(false),
  )
  cases(
    '今のブランチ・ファイルの checkout・pull・開始点なしの作成・本文の中の語は止めない',
    'pass',
    [
      'git checkout main',
      'git switch main',
      'git checkout -- src/a.ts',
      'git checkout src/a.ts',
      'git checkout HEAD~1 -- src/a.ts',
      'git checkout -p src/a.ts',
      'git pull --ff-only',
      'git switch -c issue-1',
      'git checkout -b issue-1',
      'gh pr view 775',
      'gh pr diff 775',
      "git commit -m 'gh pr checkout を止めた'",
      "grep -rn 'git switch' ./docs",
    ],
    checkout(false),
  )
  cases('ワークツリーでの切り替えは止めない', 'pass', ['gh pr checkout 775 --detach -f', 'git checkout feature', 'git switch -c issue-1 origin/main'], checkout(true))

  const detached: Runner = argv => {
    const key = argv.slice(3).join(' ')
    if (key === 'symbolic-ref --short HEAD') return undefined
    if (key.startsWith('show-ref --verify --quiet refs/heads/')) return key.endsWith('/main') ? ran() : undefined
    return checkout(false)(argv)
  }
  cases('ブランチから外れた本体でも、ローカルのブランチ以外への切り替えは止める', 'deny', ['git checkout abc1234', 'gh pr checkout 775'], detached)
  cases('ブランチから外れた本体で、ローカルのブランチへ戻すのは止めない', 'pass', ['git checkout -q main', 'git switch main'], detached)

  /** develop・feature をローカルのブランチ、feature2 をリモートだけのブランチとして答える本体。 */
  const branches: Runner = argv => {
    const key = argv.slice(3).join(' ')
    if (key.startsWith('show-ref --verify --quiet refs/heads/')) return ['develop', 'feature'].some(b => key.endsWith(`/${b}`)) ? ran() : undefined
    if (key === 'rev-parse --verify --quiet develop^{commit}') return ran('x\n')

    return checkout(false)(argv)
  }

  /** 送り元を付けて入力し、各コマンドを止めるかを確かめる。 */
  function turnCases(title: string, prompt: string, origin: { kind: string; name?: string }, expected: readonly (readonly [string, boolean])[]) {
    test(title, async ($, on) => {
      gitEngine(on, branches)
      on('prompt.submit', ($, e) => ({ text: e.text }) as never)
      await $.prompt.submit({ text: prompt, origin } as never)
      for (const [command, denied] of expected) {
        expect([command, (await denial($, command)) !== undefined]).toEqual([command, denied])
      }
    })
  }

  turnCases('人が今のターンで名前を挙げたブランチへの切り替えだけを通す', '今プライマリが staging になってるから develop に変えようか。feature2 も', { kind: 'composer' }, [
    ['git checkout develop', false],
    ['git switch develop', false],
    ['git checkout feature2', false],
    ['git checkout feature', true],
    ['git checkout --detach develop', true],
    ['git switch -', true],
    ['gh pr checkout 775', true],
  ])
  turnCases('大文字で和文に続けて名前を挙げても通す', 'ブランチをちゃんと…Developにしてあげなきゃいけないんじゃないの', { kind: 'composer' }, [['git checkout develop', false]])
  turnCases('名前を含む別の語しか無い発言では止める', 'developer 向けの文を直して', { kind: 'composer' }, [['git checkout develop', true]])
  turnCases('mod が送った通知にブランチ名があっても止める', '本体は staging に居るため、develop の ref だけ追いつかせました', { kind: 'plugin', name: 'nt-developer' }, [
    ['git checkout develop', true],
  ])

  test('拒否文は、人が名前を挙げて頼めば通ると案内する', async ($, on) => {
    gitEngine(on, branches)
    expect(await denial($, 'git checkout develop')).toContain('切り替え先のブランチ名を挙げて頼んだとき')
  })

  test('worktree.use が false のリポジトリの本体では止めない', async ($, on) => {
    gitEngine(on, checkout(false), { files: { '/code/x/claude.local.json': JSON.stringify({ worktree: { use: false } }) } })
    expect(await denial($, 'gh pr checkout 775 --detach -f')).toBeUndefined()
    expect(await denial($, 'git checkout feature')).toBeUndefined()
  })
})

describe('PR の本文', () => {
  test('他リポジトリの参照は止め、自リポジトリとファイルのアンカーは止めない', async ($, on) => {
    gitEngine(on, argv => (argv.includes('get-url') ? ran('git@github.com:me/self.git\n') : undefined))
    await $.tool.call({ tool: 'Skill', skill: 'pr' } as never)
    await $.tool.call({ tool: 'Skill', skill: 'pr' } as never)
    expect(await denial($, 'gh issue comment 1 --body "other/repo#3 を見て"')).toContain('他リポジトリ')
    expect(await denial($, 'gh issue comment 1 --body "https://github.com/other/repo/pull/3"')).toContain('他リポジトリ')
    expect(await denial($, 'gh issue comment 1 --body "me/self#3 と docs/a.md#3"')).toBeUndefined()
  })

  test('PR 本文の Issue を閉じるキーワードは止め、閉じない参照は止めない', async ($, on) => {
    const files = { '/closes.md': '## 概要\nCloses #12', '/fixes.md': '修正: Resolves #3', '/refs.md': '## 対象チケット\n- #12 Issue のタイトル' }
    gitEngine(on, undefined, { files })
    const check = async (command: string) => {
      await $.tool.call({ tool: 'Skill', skill: 'pr' } as never)
      return denial($, command)
    }

    expect(await check('gh pr edit 2 --body-file /tmp/closes.md')).toContain('Closes #12')
    expect(await check('gh pr edit 1 --body-file /tmp/fixes.md')).toContain('Resolves #3')
    expect(await check('gh pr edit 2 --body-file /tmp/refs.md')).toBeUndefined()
  })

  test('本文に無いパスの --attach は止め、同じパスなら止めない', async ($, on) => {
    const files = { '/shot.md': '## 画面\n\n![前](/s/before-01.png)\n' }
    gitEngine(on, undefined, { files })
    const check = async (command: string) => {
      await $.tool.call({ tool: 'Skill', skill: 'pr' } as never)
      return denial($, command)
    }

    expect(await check("gh pr edit 1 --body-file /tmp/shot.md --attach '/s/before-01.png#前'")).toBeUndefined()
    expect(await check("gh pr edit 1 --body-file /tmp/shot.md --attach 'before-01.png#前'")).toContain('本文に無いパスの attach')
    expect(await check("gh pr edit 2 --body '![後](/s/after.png)' --attach /s/after.png")).toBeUndefined()
    expect(await check('gh pr edit 2 --body x --attach /s/after.png')).toContain('/s/after.png')
  })

  test('PR 本文の Slack の DM リンクは止め、箇条書きの多い節は止めない', async ($, on) => {
    const five = ['## 影響範囲', '- a', '- b', '- c', '- d', '- e'].join('\n')
    const split = ['## 影響範囲', '### 画面', '- a', '- b', '- c', '### API', '- d', '- e'].join('\n')
    const fencedFive = ['## 動作確認内容', '```', '- a', '- b', '- c', '- d', '- e', '```'].join('\n')
    const files = {
      '/dm.md': '## 仕様の根拠\n- https://acme.slack.com/archives/D0ABCDE1234/p1700000000000000',
      '/client-dm.md': '## 仕様の根拠\n- https://app.slack.com/client/T01234567/D0ABCDE1234',
      '/channel.md': '## 仕様の根拠\n- https://acme.slack.com/archives/C0ABCDE1234/p1700000000000000',
      '/five.md': five,
      '/split.md': split,
      '/four.md': ['## 影響範囲', '- a', '- b', '- c', '- d', '## 対象チケット', '- x'].join('\n'),
      '/fenced.md': fencedFive,
    }
    gitEngine(on, undefined, { files })
    const check = async (command: string) => {
      await $.tool.call({ tool: 'Skill', skill: 'pr' } as never)
      return denial($, command)
    }
    expect(await check('gh pr edit 2 --body-file /tmp/dm.md')).toContain('DM')
    expect(await check('gh pr edit 1 --body-file /tmp/client-dm.md')).toContain('DM')
    expect(await check('gh pr edit 2 --body-file /tmp/five.md')).toBeUndefined()
    expect(await check('gh pr edit 2 --body-file /tmp/channel.md')).toBeUndefined()
    expect(await check('gh pr edit 2 --body-file /tmp/split.md')).toBeUndefined()
    expect(await check('gh pr edit 2 --body-file /tmp/four.md')).toBeUndefined()
    expect(await check('gh pr edit 2 --body-file /tmp/fenced.md')).toBeUndefined()
    expect(await check('gh pr edit 1 --add-label gripe')).toBeUndefined()
  })

  test('PR・Issue への投稿の Gmail・Google Chat・Slack の DM のリンクは止め、公開の資料のリンクは止めない', async ($, on) => {
    gitEngine(on)
    const check = async (command: string) => {
      await $.tool.call({ tool: 'Skill', skill: 'pr' } as never)

      return denial($, command)
    }
    expect(await check('gh pr comment 1 --body "https://mail.google.com/mail/?authuser=a#all/1a1f7f4000394bb1 で決まった"')).toContain('Gmail')
    expect(await check('gh pr comment 1 --body "https://mail.google.com/chat/u/0/#chat/space/AAAAbbbbCCC"')).toContain('Google Chat')
    expect(await check('gh pr review 1 --comment --body "https://acme.slack.com/archives/D0ABCDE1234/p1700000000000000"')).toContain('DM')
    expect(await check('gh pr edit 1 --body "https://chat.google.com/room/AAAAbbbbCCC"')).toContain('Google Chat')
    expect(await check('gh pr comment 1 --body "https://app.notion.com/p/41e53dd4be0081c2b733ef3a5b597370 の方針"')).toBeUndefined()
    expect(await check('gh pr comment 1 --body "https://docs.google.com/document/d/docA1/edit"')).toBeUndefined()
  })

  test('コミットの Co-Authored-By は止める', async ($, on) => {
    gitEngine(on)
    await $.tool.call({ tool: 'Skill', skill: 'commit' } as never)
    expect(await denial($, 'git commit -m "x" -m "Co-Authored-By: Claude <a@b>"')).toContain('Co-Authored-By')
    expect(await denial($, 'grep -r Co-Authored-By .githooks')).toBeUndefined()
  })
})

describe('付け忘れのフラグ', () => {
  test('足りないフラグを区間の末尾に書き足す', () => {
    expect(rewriteBashCommand('orca worktree rm --worktree path:/w --json && ls').command).toBe('orca worktree rm --worktree path:/w --json --run-hooks && ls')
    expect(rewriteBashCommand('dbdocs build a.dbml --project w/n').command).toBe('dbdocs build a.dbml --project w/n --private')
  })

  test('リダイレクトがあれば、その前に書き足す', () => {
    expect(rewriteBashCommand('orca worktree rm --worktree path:/x --delete-branch --json 2>&1 | head -5').command).toBe('orca worktree rm --worktree path:/x --delete-branch --json --run-hooks 2>&1 | head -5')
    expect(rewriteBashCommand('dbdocs build a.dbml &> log && echo ok').command).toBe('dbdocs build a.dbml --private &> log && echo ok')
    expect(rewriteBashCommand('dbdocs build a.dbml >&2').command).toBe('dbdocs build a.dbml --private >&2')
  })

  test('付いているもの・ヘルプ・本文の中の語には書き足さない', () => {
    for (const c of ['gh pr create --title t', 'orca worktree rm --help', 'dbdocs build x --private', "git commit -m 'gh pr create'"]) {
      expect(rewriteBashCommand(c)).toEqual({ command: c, fixes: [] })
    }
  })

  test('書き足したコマンドで実行し、Claude に知らせる', async ($, on) => {
    const seen: string[] = []
    gitEngine(on, undefined, { ran: seen })
    const result = await $.tool.call({ tool: 'Bash', command: 'dbdocs build a.dbml' } as never)
    expect(seen).toEqual(['dbdocs build a.dbml --private'])
    expect(result.context?.join('\n')).toContain('--private')
  })
})
