import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { PanelAnswer, SessionFile } from './protocol'
import * as main from './worker'

type Worker = Awaited<ReturnType<typeof mountWorker<typeof main>>>
type Host = ReturnType<typeof mockHost>

const file = (sessionId: string, fields: Partial<SessionFile>): SessionFile => ({
  sessionId,
  cwd: '/w/issue-1',
  branch: 'issue-1',
  startedAt: 0,
  updatedAt: Date.now(),
  panel: { context: { percent: 1, tokens: 1500, window: 200000 }, links: [] },
  ...fields,
})

/** プラグイン API（workspace.list・workspace.readContext）のワークスペースの ID。実機の `identity:wt2:local:<uuid>` と同じ形にする。 */
const ws = (n: number) => `identity:wt2:local:${n}`

const workspaces = [
  { id: 'home', kind: 'folder', name: 'home', path: '/w', branch: null, hostId: null },
  { id: ws(1), kind: 'worktree', name: 'issue-1', project: 'repo', path: '/w/issue-1', branch: 'issue-1', hostId: 'local' },
  { id: ws(2), kind: 'worktree', name: 'main', project: 'repo', path: '/w/main', branch: 'main', hostId: 'local' },
]

/** `orca worktree list --json` に出すワークツリー。実機と同じく ID は `<repoId>::<path>`、`identity.key` は workspace.list の ID から `identity:` を除いたものにする。`parent` は親のパス、`workspace` は workspace.list の ID。 */
type TreeRow = { path: string; workspace?: string; parent?: string; displayName?: string; branch?: string; projectId?: string; linkedPR?: number | null; linkedItems?: unknown[] }

const REPO = '0e87096a-0257-480c-aad0-ccffb18436cc'

const context = (workspaceId: string, terminals: { id: string; title?: string }[] = []) => ({ workspaceId, branch: 'issue-1', displayName: 'issue-1', terminals })

const writeSessions = (dir: string, files: Record<string, unknown>) => {
  mkdirSync(dir, { recursive: true })
  for (const [name, value] of Object.entries(files)) writeFileSync(join(dir, name), typeof value === 'string' ? value : JSON.stringify(value))
}

/** 偽の Orca の CLI が受けた引数を書き出すファイル。監視しているフォルダの外に置く。 */
const orcaLog = (dir: string) => `${dir}-orca.log`

/** 偽のコマンドが受けた引数を1行ずつ書いたファイルを読む。 */
const readArgsLog = (path: string): string[][] =>
  readFileSync(path, 'utf8')
    .split('\n')
    .filter(line => line !== '')
    .map(line => JSON.parse(line) as string[])

/** 偽の Orca の CLI が受けた引数の一覧。 */
const orcaCalls = (dir: string) => readArgsLog(orcaLog(dir))

/** `agent list --json` が返す、開いている Chat。 */
const chatAgents = (ids: readonly string[]) => ids.map(id => ({ orcaSessionId: id, kind: 'chat', agent: 'claude' }))

/**
 * セッションの JSON を置いたフォルダで worker を動かし、失敗しても監視を止めてフォルダを消す。`openChats`・`tree` を渡さなければ、Orca の CLI のその問い合わせは失敗する。`agyUsage`・`ghPrs` を渡さなければそれぞれの CLI は失敗する。
 *
 * `otherHosts` は、手元の一覧の対象外のホストとして Orca の CLI に返させる値。キーは `--environment` に渡す ID、値はそのホストで開いている Chat の ID。
 */
async function withWorker(
  files: Record<string, unknown>,
  results: Record<string, unknown>,
  body: (worker: Worker, host: Host, dir: string) => Promise<void>,
  openChats?: string[],
  tree?: TreeRow[],
  agyUsage?: string,
  ghPrs?: string,
  otherHosts: Record<string, string[]> = {},
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'nt-sessions-'))
  process.env.NT_STATUSLINE_SESSION_DIR = dir
  process.env.CLAUDE_CONFIG_DIR = dir
  const orca = join(dir, 'orca.mjs')
  const omittedHostIds = Object.keys(otherHosts).map(host => `runtime:${encodeURIComponent(host)}`)
  const local = { ok: true, result: { agents: [...chatAgents(openChats ?? []), { orcaSessionId: 'term', kind: 'terminal' }], hostScope: { omittedHostIds } } }
  const agentOutputs = { '': JSON.stringify(local), ...Object.fromEntries(Object.entries(otherHosts).map(([host, ids]) => [host, JSON.stringify({ ok: true, result: { agents: chatAgents(ids) } })])) }
  const rows = (tree ?? []).map(r => ({
    id: `${REPO}::${r.path}`,
    identity: r.workspace ? { key: r.workspace.replace(/^identity:/, ''), executionHostId: 'local' } : null,
    path: r.path,
    branch: r.branch ?? null,
    parentWorktreeId: r.parent ? `${REPO}::${r.parent}` : null,
    childWorktreeIds: [],
    displayName: r.displayName ?? '',
    projectId: r.projectId ?? null,
    linkedPR: r.linkedPR ?? null,
    linkedItems: r.linkedItems ?? [],
    isMainWorktree: false,
  }))
  const worktreeList = tree ? JSON.stringify({ ok: true, result: { worktrees: rows } }) : null
  // Windows は sh のスクリプトを起動できないので、偽の Orca の CLI は Node で動かす。
  writeFileSync(
    orca,
    [
      "import { appendFileSync } from 'node:fs'",
      'const args = process.argv.slice(2)',
      `appendFileSync(${JSON.stringify(orcaLog(dir))}, JSON.stringify(args) + '\\n')`,
      `const worktrees = ${JSON.stringify(worktreeList)}`,
      `const agents = ${JSON.stringify(openChats ? agentOutputs : null)}`,
      "const at = args.indexOf('--environment')",
      "const out = args[0] === 'worktree' ? worktrees : agents && (agents[at < 0 ? '' : args[at + 1]] ?? '')",
      'if (out === null) process.exit(1)',
      'process.stdout.write(out)',
    ].join('\n'),
  )
  process.env.NT_SESSIONS_ORCA = orca
  const agy = join(dir, 'agy')
  writeFileSync(join(dir, 'agy-usage.txt'), agyUsage ?? '')
  writeFileSync(agy, agyUsage === undefined ? '#!/bin/sh\nexit 1\n' : `#!/bin/sh\n[ "$1 $2" = 'usage --json' ] && cat '${join(dir, 'agy-usage.txt')}'\n`)
  chmodSync(agy, 0o755)
  process.env.NT_SESSIONS_AGY = agy
  const gh = join(dir, 'gh')
  writeFileSync(join(dir, 'gh-prs.txt'), ghPrs ?? '')
  writeFileSync(gh, ghPrs === undefined ? '#!/bin/sh\nexit 1\n' : `#!/bin/sh\n[ "$1 $2" = 'pr list' ] && cat '${join(dir, 'gh-prs.txt')}'\n`)
  chmodSync(gh, 0o755)
  process.env.NT_SESSIONS_GH = gh
  process.env.NT_SESSIONS_ORCA_DB = join(dir, 'agent-session-domain.db')
  process.env.NT_SESSIONS_AGY_SESSIONS_DIR = join(dir, 'agy-sessions')
  writeSessions(dir, files)

  const host = mockHost({ results: { 'workspace.list': { workspaces, truncated: false }, ...results } })
  const worker = await mountWorker(main, { host, events: ['workspace.changed', 'workspace.created'] })
  try {
    await body(worker, host, dir)
  } finally {
    await worker.deactivate()
    delete process.env.NT_SESSIONS_WSL
    rmSync(dir, { recursive: true, force: true })
    rmSync(orcaLog(dir), { force: true })
  }
}

/** 偽の `wsl.exe` を、監視している手元のフォルダの外の `home` に置く。`running` の distro が動いていることにし、ホームには `home` を、agy の利用枠には `agyOutput` を返す。受けた引数の一覧を返す関数を返す。worker を動かす前に呼べ。起動時の問い合わせが本物の WSL のホームを覚えてしまう。 */
function fakeWsl(running: string[], home: string, agyOutput = ''): () => string[][] {
  const log = join(home, 'wsl.log')
  const script = [
    "import { appendFileSync } from 'node:fs'",
    'const args = process.argv.slice(2)',
    `appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n')`,
    `const agy = String(args.at(-1)).includes('usage --json')`,
    `process.stdout.write(args[0] === '-l' ? ${JSON.stringify(running.map(r => `${r}\r\n`).join(''))} : agy ? ${JSON.stringify(agyOutput)} : ${JSON.stringify(`${home}\n`)})`,
  ].join('\n')
  const bin = join(home, 'wsl.mjs')
  writeFileSync(bin, script)
  process.env.NT_SESSIONS_WSL = bin

  return () => readArgsLog(log)
}

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

const wslSessionDir = (home: string) => join(home, '.claude', 'nt-developer', 'statusline')

test('フォーカス中のワークスペースのセッションだけを始めた順に並べ、同じブランチの別フォルダのセッションは出さない', async () => {
  const now = Date.now()
  const files = {
    'b.json': file('b', { workspaceId: ws(1), startedAt: 2, updatedAt: now - 1_000 }),
    'a.json': file('a', { workspaceId: ws(1), startedAt: 1, updatedAt: now - 10_000 }),
    'other.json': file('other', { workspaceId: ws(2), cwd: '/w/main', startedAt: 0, updatedAt: now }),
    'stale.json': file('stale', { workspaceId: ws(1), updatedAt: now - 10 * 60_000 }),
    'broken.json': '{',
  }

  await withWorker(files, { 'workspace.readContext': context(ws(1)) }, async worker => {
    const answer = await worker.request('panel.get')
    assert.deepEqual(
      answer.sessions.map(s => s.sessionId),
      ['a', 'b'],
    )
    assert.deepEqual(worker.refusals, [])
  })
})

test('セッションは cwd でなく ID でワークスペースに割り当て、ID の無いセッションはどこにも出さない', async () => {
  const files = {
    'none.json': file('none', { cwd: '/w/issue-1/plugins' }),
    'cli.json': file('cli', { workspaceId: `${REPO}::/w/issue-1`, cwd: '/somewhere/else' }),
  }
  for (const [focused, ids] of [
    [ws(1), ['cli']],
    ['home', []],
  ] as const) {
    await withWorker(files, { 'workspace.readContext': context(focused) }, async worker => {
      assert.deepEqual(
        (await worker.request('panel.get')).sessions.map(s => s.sessionId),
        ids,
      )
    })
  }
})

test('同じ Chat の中身は、更新が新しくても終わったものより動いているものを出す', async () => {
  const now = Date.now()
  const files = {
    'parent.json': file('parent', { workspaceId: ws(1), orcaSessionId: 'chat-5', updatedAt: now - 2_000 }),
    'nested.json': file('nested', { workspaceId: ws(1), orcaSessionId: 'chat-5', updatedAt: now - 500, endedAt: now - 500 }),
  }
  await withWorker(
    files,
    { 'workspace.readContext': context(ws(1)) },
    async worker => {
      assert.deepEqual(
        (await worker.request('panel.get')).sessions.map(s => [s.sessionId, s.stopped ?? false]),
        [['parent', false]],
      )
    },
    ['chat-5'],
  )
})

test('見出しは Orca のターミナル名、Chat のタブ名、リポジトリとブランチの順に選ぶ', async () => {
  const startedAt = new Date(2026, 10, 29, 9, 5).getTime()
  const files = {
    'a.json': file('a', { workspaceId: ws(1), terminalId: 't1', startedAt }),
    'b.json': file('b', { workspaceId: ws(1), terminalId: 'gone', startedAt: startedAt + 1 }),
    'c.json': file('c', { workspaceId: ws(1), terminalId: 't1', title: 'Chat のタブ', startedAt: startedAt + 2 }),
    'd.json': file('d', { workspaceId: ws(1), title: 'Chat のタブ', startedAt: startedAt + 3 }),
  }

  await withWorker(files, { 'workspace.readContext': context(ws(1), [{ id: 't1', title: '実装' }]) }, async worker => {
    const answer = await worker.request('panel.get')
    assert.deepEqual(
      answer.sessions.map(s => s.title),
      ['実装', 'repo / issue-1', '実装', 'Chat のタブ'],
    )
  })
})

test('利用枠は別のワークスペースも含めて、受け取った時刻が一番新しいセッションの値を使い、使用率が下がっていても選ぶ', async () => {
  const now = Date.now()
  const reset = now + 86_400_000
  const panel = (limits: Partial<SessionFile['panel']>) => ({ context: { percent: 1, tokens: 1, window: 200000 }, links: [], ...limits })
  const files = {
    'idle.json': file('idle', { workspaceId: ws(1), updatedAt: now, panel: panel({ fiveHour: { percent: 15 }, sevenDay: { percent: 99, resetsAt: reset } }) }),
    'old.json': file('old', { workspaceId: ws(1), updatedAt: now, limitsMeasuredAt: now - 60_000, panel: panel({ sevenDay: { percent: 70, resetsAt: reset } }) }),
    'new.json': file('new', { workspaceId: ws(2), cwd: '/w/main', updatedAt: now - 5_000, limitsMeasuredAt: now - 10_000, panel: panel({ sevenDay: { percent: 1, resetsAt: reset } }) }),
  }

  await withWorker(files, { 'workspace.readContext': context(ws(1)) }, async worker => {
    assert.deepEqual((await worker.request('panel.get')).limits, { fiveHour: { percent: 15 }, sevenDay: { percent: 1, resetsAt: reset } })
  })
})

test('利用枠を受け取った時刻がどのセッションにも無ければ、更新が新しいセッションの値を使う', async () => {
  const now = Date.now()
  const panel = (percent: number) => ({ context: { percent: 1, tokens: 1, window: 200000 }, fiveHour: { percent }, links: [] })
  const files = {
    'high.json': file('high', { workspaceId: ws(1), updatedAt: now - 5_000, panel: panel(90) }),
    'low.json': file('low', { workspaceId: ws(1), updatedAt: now, panel: panel(2) }),
  }

  await withWorker(files, { 'workspace.readContext': context(ws(1)) }, async worker => {
    assert.deepEqual((await worker.request('panel.get')).limits, { fiveHour: { percent: 2 } })
  })
})

test('ワークスペースを切り替えたら選び直してパネルへ送る', async () => {
  const files = { 'c.json': file('c', { workspaceId: ws(2), cwd: '/w/main' }) }
  await withWorker(files, { 'workspace.readContext': context(ws(2)) }, async worker => {
    await worker.emit('workspace.changed', { context: context(ws(2)) })
    const last = worker.posts.at(-1)
    assert.equal(last?.event, 'panel.changed')
    assert.equal((last?.payload as { sessions: { sessionId: string }[] }).sessions[0]?.sessionId, 'c')
  })
})

test('Chat が開いていれば、終わったか更新が止まったセッションを停止中で出し、同じ Chat は更新が新しい1つだけにする', async () => {
  const now = Date.now()
  const files = {
    'ended.json': file('ended', { workspaceId: ws(1), orcaSessionId: 'chat-1', startedAt: 1, updatedAt: now - 1_000, endedAt: now - 1_000 }),
    'old.json': file('old', { workspaceId: ws(1), orcaSessionId: 'chat-1', startedAt: 0, updatedAt: now - 60_000, endedAt: now - 60_000 }),
    'stale.json': file('stale', { workspaceId: ws(1), orcaSessionId: 'chat-2', startedAt: 2, updatedAt: now - 10 * 60_000 }),
    'closed.json': file('closed', { workspaceId: ws(1), orcaSessionId: 'chat-3', startedAt: 3, updatedAt: now - 1_000, endedAt: now - 1_000 }),
    'terminal.json': file('terminal', { workspaceId: ws(1), startedAt: 4, updatedAt: now - 1_000, endedAt: now - 1_000 }),
    'live.json': file('live', { workspaceId: ws(1), orcaSessionId: 'chat-4', startedAt: 5, updatedAt: now }),
  }

  await withWorker(
    files,
    { 'workspace.readContext': context(ws(1)) },
    async worker => {
      const answer = await worker.request('panel.get')
      assert.deepEqual(
        answer.sessions.map(s => [s.sessionId, s.stopped ?? false]),
        [
          ['ended', true],
          ['stale', true],
          ['live', false],
        ],
      )
    },
    ['chat-1', 'chat-2', 'chat-4'],
  )
})

test('Orca の CLI が失敗したら停止中のセッションを出さない', async () => {
  const files = { 'ended.json': file('ended', { workspaceId: ws(1), orcaSessionId: 'chat-1', endedAt: Date.now() }) }
  await withWorker(files, { 'workspace.readContext': context(ws(1)) }, async worker => {
    assert.deepEqual((await worker.request('panel.get')).sessions, [])
  })
})

const childWorkspaces = [
  ...workspaces,
  { id: ws(3), kind: 'worktree', name: 'child-a', project: 'repo', path: '/x/child-a', branch: 'child-a', hostId: 'local', status: { state: 'permission', unread: false, terminalCount: 1, lastActivityAt: null } },
  { id: ws(4), kind: 'worktree', name: 'child-b', project: 'repo', path: '/x/child-b', branch: 'child-b', hostId: 'local', status: { state: 'active', unread: false, terminalCount: 0, lastActivityAt: null } },
]

const tree: TreeRow[] = [
  { path: '/w/main', workspace: ws(2) },
  { path: '/x/child-a', workspace: ws(3), parent: '/w/main', displayName: '子A' },
  { path: '/x/child-b', workspace: ws(4), parent: '/w/main' },
  { path: '/w/issue-1', workspace: ws(1), parent: '/w' },
]

test('Orca の CLI が後から失敗しても、前に取れたワークツリーと Chat の一覧で出し続ける', async () => {
  const files = {
    'own.json': file('own', { workspaceId: ws(2), cwd: '/w/main' }),
    'child.json': file('child', { workspaceId: ws(3), cwd: '/x/child-a', orcaSessionId: 'chat-6', endedAt: Date.now() }),
  }
  await withWorker(
    files,
    { 'workspace.readContext': context(ws(2)), 'workspace.list': { workspaces: childWorkspaces, truncated: false } },
    async worker => {
      const shape = (answer: Awaited<ReturnType<typeof worker.request<'panel.get'>>>) => answer.children?.map(c => [c.workspaceId, c.sessions.map(s => s.sessionId)])
      const before = shape(await worker.request('panel.get'))
      writeFileSync(process.env.NT_SESSIONS_ORCA ?? '', '#!/bin/sh\nexit 1\n')
      await worker.emit('workspace.created', { workspaceId: ws(4), kind: 'worktree', path: '/x/child-b', branch: 'child-b' })
      assert.deepEqual(shape(await worker.request('panel.get')), before)
      assert.deepEqual(before, [
        [ws(3), ['child']],
        [ws(4), []],
      ])
    },
    ['chat-6'],
    tree,
  )
})

test('フォーカス中のワークスペースの子ワークツリーを、状態・PR・コンテキストとセッション付きで出す', async () => {
  const now = Date.now()
  const pr = { kind: 'pr', label: '#9', target: 'https://github.com/o/r/pull/9' } as const
  const files = {
    'own.json': file('own', { workspaceId: ws(2), cwd: '/w/main' }),
    'child.json': file('child', { workspaceId: ws(3), cwd: '/x/child-a', updatedAt: now, panel: { context: { percent: 42, tokens: 1000, window: 200000 }, links: [pr] } }),
    'older.json': file('older', { workspaceId: ws(3), cwd: '/x/child-a', startedAt: -1, updatedAt: now - 60_000, panel: { context: { percent: 10, tokens: 1000, window: 200000 }, links: [] } }),
  }

  await withWorker(
    files,
    { 'workspace.readContext': context(ws(2)), 'workspace.list': { workspaces: childWorkspaces, truncated: false } },
    async (worker, host) => {
      const answer = await worker.request('panel.get')
      assert.deepEqual(
        answer.sessions.map(s => s.sessionId),
        ['own'],
      )
      assert.deepEqual(
        answer.children?.map(c => [c.workspaceId, c.name, c.state, c.pr?.label, c.contextPercent, c.sessions.map(s => s.sessionId)]),
        [
          [ws(3), '子A', 'permission', '#9', 42, ['older', 'child']],
          [ws(4), 'child-b', undefined, undefined, undefined, []],
        ],
      )
      const listed = host.calls.find(c => c.method === 'workspace.list')
      assert.deepEqual(listed?.params, { includeStatus: true })
    },
    [],
    tree,
  )
})

test('子ワークツリーが無いか、Orca の CLI が失敗したら子ワークツリーを出さない', async () => {
  const files = { 'own.json': file('own', { workspaceId: ws(1) }) }
  for (const rows of [tree, undefined]) {
    await withWorker(
      files,
      { 'workspace.readContext': context(ws(1)) },
      async worker => {
        assert.equal((await worker.request('panel.get')).children, undefined)
      },
      [],
      rows,
    )
  }
})

test('子ワークツリーへの切り替えは、今出している子だけを開く', async () => {
  await withWorker(
    {},
    { 'workspace.readContext': context(ws(2)), 'workspace.list': { workspaces: childWorkspaces, truncated: false }, 'workspace.open': { opened: true } },
    async (worker, host) => {
      assert.deepEqual(await worker.request('workspace.open', { workspaceId: ws(3) }), { opened: true })
      assert.deepEqual(await worker.request('workspace.open', { workspaceId: ws(1) }), { opened: false })
      const opened = host.calls.filter(c => c.method === 'workspace.open').map(c => c.params)
      assert.deepEqual(opened, [{ workspaceId: ws(3) }])
    },
    [],
    tree,
  )
})

test('CLI の行に identity が無ければ、親も子もパスで workspace.list と突き合わせ、workspace.list の ID で切り替える', async () => {
  const files = { 'child.json': file('child', { workspaceId: `${REPO}::/x/child-a`, cwd: '/x/child-a' }) }
  await withWorker(
    files,
    { 'workspace.readContext': context(ws(2)), 'workspace.list': { workspaces: childWorkspaces, truncated: false }, 'workspace.open': { opened: true } },
    async worker => {
      const children = (await worker.request('panel.get')).children
      assert.deepEqual(
        children?.map(c => [c.workspaceId, c.name, c.state, c.sessions.map(s => s.sessionId)]),
        [[ws(3), 'child-a', 'permission', ['child']]],
      )
      assert.deepEqual(await worker.request('workspace.open', { workspaceId: ws(3) }), { opened: true })
    },
    [],
    [{ path: '/w/main' }, { path: '/x/child-a', parent: '/w/main' }],
  )
})

/** `agy usage --json` の出力。実機の agy 1.5.30 と同じ形にする。 */
const agyUsage = (groups: unknown[]) =>
  JSON.stringify({ conversation_id: '', status: 'SUCCESS', response: '', command: { name: 'usage', data: { description: '', groups } } })

/** worker が裏で agy の利用枠を取り終え、パネルへ送るのを待つ。 */
async function agyPost(worker: Worker): Promise<PanelAnswer | undefined> {
  for (let i = 0; i < 100; i++) {
    const post = worker.posts.find(p => p.event === 'panel.changed' && (p.payload as PanelAnswer).agy)
    if (post) return post.payload as PanelAnswer
    await new Promise(resolve => setTimeout(resolve, 20))
  }

  return undefined
}

test('agy の利用枠を裏で取り、使用率とリセット時刻にしてパネルへ送り、次の答えにも載せる', async () => {
  const stdout = agyUsage([
    {
      name: 'Gemini Models',
      description: 'Models within this group: Gemini 4 Hydrogen',
      buckets: [{ id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.75, reset_time: '2026-12-20T09:10:10Z' }],
    },
  ])
  await withWorker(
    {},
    { 'workspace.readContext': context(ws(1)) },
    async worker => {
      assert.equal((await worker.request('panel.get')).agy, undefined)
      const expected = [{ label: '7日', limit: { percent: 25, resetsAt: Date.parse('2026-12-20T09:10:10Z') } }]
      assert.deepEqual((await agyPost(worker))?.agy, expected)
      assert.deepEqual((await worker.request('panel.get')).agy, expected)
    },
    undefined,
    undefined,
    stdout,
  )
})

test('agy の Gemini のグループだけを、agy が 7日 → 5時間の順で返しても 5時間 → 7日 の順で出し、Claude・GPT のグループは出さない', async () => {
  const stdout = agyUsage([
    {
      name: 'Gemini Models',
      buckets: [
        { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 1, reset_time: '2026-12-20T23:50:59Z' },
        { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.4, reset_time: '2026-12-14T04:50:59Z' },
      ],
    },
    {
      name: 'Claude and GPT models',
      buckets: [
        { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.5 },
        { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.5 },
      ],
    },
  ])
  await withWorker(
    {},
    { 'workspace.readContext': context(ws(1)) },
    async worker => {
      const agy = (await agyPost(worker))?.agy
      assert.deepEqual(
        agy?.map(a => [a.label, Math.round(a.limit.percent), a.limit.resetsAt]),
        [
          ['5時間', 60, Date.parse('2026-12-14T04:50:59Z')],
          ['7日', 0, Date.parse('2026-12-20T23:50:59Z')],
        ],
      )
    },
    undefined,
    undefined,
    stdout,
  )
})

test('agy のグループ名が変わっても bucket の id で Gemini と見分け、窓が分からなければ agy の付けた名前で、返された順のまま後ろに出す', async () => {
  const stdout = agyUsage([
    { name: 'Google Models', buckets: [{ id: 'gemini-x', name: 'Monthly Limit Remaining', window: 'monthly', remaining_fraction: 0.1, reset_time: 'broken' }, { id: 'gemini-y', name: 'no fraction', window: 'weekly' }, { id: 'gemini-z', name: 'Yearly Limit Remaining', window: 'yearly', remaining_fraction: 0.2 }, { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.5 }] },
    { name: 'Other Models', buckets: [{ id: 'other-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0 }] },
  ])
  await withWorker(
    {},
    { 'workspace.readContext': context(ws(1)) },
    async worker => {
      const agy = (await agyPost(worker))?.agy
      assert.deepEqual(
        agy?.map(a => [a.label, Math.round(a.limit.percent), a.limit.resetsAt]),
        [
          ['5時間', 50, undefined],
          ['Monthly Limit Remaining', 90, undefined],
          ['Yearly Limit Remaining', 80, undefined],
        ],
      )
    },
    undefined,
    undefined,
    stdout,
  )
})

test('agy が無いか出力が読めなければ、agy の利用枠を出さない', async () => {
  for (const stdout of [undefined, 'agy: not logged in']) {
    await withWorker(
      {},
      { 'workspace.readContext': context(ws(1)) },
      async worker => {
        await worker.request('panel.get')
        assert.equal(await agyPost(worker), undefined)
        assert.equal((await worker.request('panel.get')).agy, undefined)
      },
      undefined,
      undefined,
      stdout,
    )
  }
})

/** Orca の DB の、worker が読む列だけを持つ写し。`usages` は journal_items の context_window=1 の行の payload で、並べた順に新しくなる。 */
function writeOrcaDb(records: Record<string, unknown>, usages: [sessionId: string, payload: unknown][] = [], epochs: Record<string, string> = {}): void {
  const db = new DatabaseSync(process.env.NT_SESSIONS_ORCA_DB as string)
  db.exec(`CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT NOT NULL);
    CREATE TABLE journal_chat_state (session_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, epoch TEXT);
    CREATE TABLE journal_items (session_id TEXT NOT NULL, epoch TEXT NOT NULL, item_id TEXT NOT NULL, ordinal INTEGER NOT NULL, sequence INTEGER NOT NULL,
      sequence_index INTEGER NOT NULL, hidden INTEGER NOT NULL DEFAULT 0, context_window INTEGER NOT NULL DEFAULT 0, payload_json TEXT NOT NULL);`)
  for (const [id, record] of Object.entries(records)) {
    db.prepare('INSERT INTO agent_session_records VALUES (?, ?)').run(id, typeof record === 'string' ? record : JSON.stringify(record))
    db.prepare('INSERT INTO journal_chat_state VALUES (?, ?, ?)').run(id, 'w', 'e1')
  }
  usages.forEach(([id, payload], i) =>
    db.prepare('INSERT INTO journal_items VALUES (?, ?, ?, ?, ?, 0, 0, 1, ?)').run(id, epochs[`${id}#${i}`] ?? 'e1', `item-${i}`, i, i, JSON.stringify(payload)),
  )
  db.close()
}

const agyRecord = (fields: Record<string, unknown> = {}) => ({
  provider: 'antigravity',
  location: { executionHostId: 'local', workspaceId: `${REPO}::/w/issue-1`, workspaceKind: 'git-worktree' },
  createdAt: 10,
  updatedAt: Date.now(),
  providerConversationTitle: { providerSessionId: 'p', title: 'General Inquiry' },
  lease: { claimStatus: 'live' },
  ...fields,
})

const estimate = (input: number, cacheRead: number, cacheCreation: number, window?: number) => ({
  body: {
    kind: 'turn',
    contextUsage: {
      used: { kind: 'estimate', capturedAt: 1, usage: { inputTokens: input, cacheReadInputTokens: cacheRead, cacheCreationInputTokens: cacheCreation, outputTokens: 5 } },
      ...(window ? { window: { tokens: window, capturedAt: 1 } } : {}),
    },
  },
})

test('開いている Antigravity チャットを Claude のセッションと並べ、コンテキストとキャッシュのヒット率を最新の行から出す', async () => {
  const files = { 'claude.json': file('claude', { workspaceId: ws(1), orcaSessionId: 'chat-c', startedAt: 20 }) }
  await withWorker(
    files,
    { 'workspace.readContext': context(ws(1)) },
    async worker => {
      writeOrcaDb(
        { 'agy-1': agyRecord(), 'agy-closed': agyRecord(), 'claude-chat': { ...agyRecord(), provider: 'claude' } },
        [
          ['agy-1', estimate(100, 0, 100, 500_000)],
          ['agy-1', estimate(1000, 3000, 1000)],
          ['agy-1', { body: { kind: 'turn' } }],
          ['agy-closed', estimate(1, 1, 1, 10)],
        ],
      )
      const answer = await worker.request('panel.get')
      assert.deepEqual(
        answer.sessions.map(s => [s.sessionId, s.agent ?? 'claude', s.title]),
        [
          ['agy-1', 'antigravity', 'General Inquiry'],
          ['claude', 'claude', 'repo / issue-1'],
        ],
      )
      const agy = answer.sessions[0]
      assert.deepEqual(agy?.panel, { context: { percent: 1, tokens: 5000, window: 500_000 }, cache: { hitRatio: 0.6 }, links: [] })
      assert.equal(agy?.cwd, '/w/issue-1')
      assert.equal(agy?.stopped, undefined)
      assert.equal(JSON.stringify(answer).includes('providerSessionId'), false)
    },
    ['agy-1', 'claude-chat', 'chat-c'],
  )
})

test('プロセスの止まった Antigravity チャットは停止中で出し、コンテキストの量が無いか古い epoch の行しか無ければ出さない', async () => {
  await withWorker(
    {},
    { 'workspace.readContext': context(ws(1)) },
    async worker => {
      writeOrcaDb(
        { released: agyRecord({ lease: { claimStatus: 'released' } }), empty: agyRecord(), cleared: agyRecord(), other: agyRecord({ location: { workspaceId: `${REPO}::/w/main` } }) },
        [
          ['released', estimate(10, 0, 0, 100)],
          ['cleared', estimate(10, 0, 0, 100)],
          ['other', estimate(10, 0, 0, 100)],
        ],
        { 'cleared#1': 'e0' },
      )
      assert.deepEqual(
        (await worker.request('panel.get')).sessions.map(s => [s.sessionId, s.stopped ?? false]),
        [['released', true]],
      )
    },
    ['released', 'empty', 'cleared', 'other'],
  )
})

test('Orca の DB が無いか形が違えば、Antigravity チャットを出さずに Claude のセッションは出す', async () => {
  const files = { 'claude.json': file('claude', { workspaceId: ws(1) }) }
  for (const setup of [() => undefined, () => new DatabaseSync(process.env.NT_SESSIONS_ORCA_DB as string).close(), () => writeOrcaDb({ broken: '{', odd: { provider: 'antigravity' } }, [['odd', 'x']])]) {
    await withWorker(
      files,
      { 'workspace.readContext': context(ws(1)) },
      async worker => {
        setup()
        assert.deepEqual(
          (await worker.request('panel.get')).sessions.map(s => s.sessionId),
          ['claude'],
        )
      },
      ['broken', 'odd'],
    )
  }
})

test('子ワークツリーのコンテキストは、更新が新しい Antigravity チャットより Claude のセッションから取る', async () => {
  const files = { 'child.json': file('child', { workspaceId: ws(3), cwd: '/x/child-a', updatedAt: Date.now() - 60_000, panel: { context: { percent: 42, tokens: 84000, window: 200000 }, links: [] } }) }
  await withWorker(
    files,
    { 'workspace.readContext': context(ws(2)), 'workspace.list': { workspaces: childWorkspaces, truncated: false } },
    async worker => {
      writeOrcaDb({ agy: agyRecord({ location: { workspaceId: `${REPO}::/x/child-a` } }) }, [['agy', estimate(10, 0, 0, 1000)]])
      const child = (await worker.request('panel.get')).children?.[0]
      assert.deepEqual(
        child?.sessions.map(s => s.sessionId),
        ['child', 'agy'],
      )
      assert.equal(child?.contextPercent, 42)
    },
    ['agy'],
    tree,
  )
})

function writeTranscript(hash: string, nativeId: string, lines: readonly unknown[]): void {
  const dir = join(process.env.NT_SESSIONS_AGY_SESSIONS_DIR as string, hash, 'brain', nativeId, '.system_generated', 'logs')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'transcript.jsonl'), `${lines.map(line => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n')}\n`)
}

test('Antigravity のキャッシュヒット率は Orca DB が 0 でも transcript.jsonl の PLANNER_RESPONSE 累計から補完し、更新にも追従する', async () => {
  await withWorker(
    {},
    { 'workspace.readContext': context(ws(1)) },
    async worker => {
      writeOrcaDb(
        {
          'agy-handle': agyRecord({
            providerHandleChain: [{ handle: { nativeId: 'conv-old' } }, { handle: { nativeId: 'conv-1' } }],
            providerConversationTitle: { providerSessionId: 'conv-old', title: 'Handle' },
          }),
          'agy-title': agyRecord({
            providerConversationTitle: { providerSessionId: 'conv-2', title: 'TitleOnly' },
          }),
          'agy-none': agyRecord({
            providerConversationTitle: { providerSessionId: 'conv-missing', title: 'NoTranscript' },
          }),
        },
        [
          ['agy-handle', estimate(262_738, 0, 0, 1_000_000)],
          ['agy-title', estimate(12_000, 0, 0, 1_000_000)],
          ['agy-none', estimate(50_000, 0, 0, 1_000_000)],
        ],
      )
      writeTranscript('hash-a', 'conv-1', [
        { type: 'PLANNER_RESPONSE', input_tokens: 1000, cache_read_tokens: 0 },
        { type: 'CHECKPOINT', input_tokens: 99999, cache_read_tokens: 0 },
        '{broken',
        { type: 'PLANNER_RESPONSE', input_tokens: 1000, cache_read_tokens: 8000 },
      ])
      writeTranscript('hash-b', 'conv-2', [{ type: 'PLANNER_RESPONSE', input_tokens: 12000, cache_read_tokens: 0 }])

      const first = (await worker.request('panel.get')).sessions
      const byId = new Map(first.map(s => [s.sessionId, s]))
      assert.deepEqual(byId.get('agy-handle')?.panel.cache, { hitRatio: 0.8 })
      assert.deepEqual(byId.get('agy-title')?.panel.cache, { hitRatio: 0 })
      assert.equal(byId.get('agy-none')?.panel.cache, undefined)

      // transcript.jsonl に追記されたらサイズ変化を検知して再計算する。
      writeTranscript('hash-a', 'conv-1', [
        { type: 'PLANNER_RESPONSE', input_tokens: 1000, cache_read_tokens: 0 },
        { type: 'PLANNER_RESPONSE', input_tokens: 1000, cache_read_tokens: 8000 },
        { type: 'PLANNER_RESPONSE', input_tokens: 1000, cache_read_tokens: 9000 },
      ])
      const second = (await worker.request('panel.get')).sessions.find(s => s.sessionId === 'agy-handle')
      assert.deepEqual(second?.panel.cache, { hitRatio: 17000 / 20000 })
    },
    ['agy-handle', 'agy-title', 'agy-none'],
  )
})

test('子ワークツリーにセッション由来の PR が無いときは orca worktree list の linkedItems / linkedPR から PR ボタンを出し、セッション由来があればそちらを優先する', async () => {
  const files = {
    'child-c.json': file('child-c', {
      workspaceId: ws(1),
      cwd: '/w/issue-1',
      panel: { context: { percent: 20, tokens: 1000, window: 200000 }, links: [{ kind: 'pr', label: '#10', title: 'セッションのPR', target: 'https://github.com/o/r/pull/10' }] },
    }),
  }
  const prTree: TreeRow[] = [
    { path: '/w/main', workspace: ws(2) },
    {
      path: '/x/child-a',
      workspace: ws(3),
      parent: '/w/main',
      displayName: '子A',
      projectId: 'github:o/r',
      linkedPR: 1921,
      linkedItems: [
        { provider: 'github', type: 'issue', number: 100, url: 'https://github.com/o/r/issues/100' },
        { provider: 'github', type: 'pr', number: 1921, url: 'https://github.com/o/r/pull/1921' },
      ],
    },
    {
      path: '/x/child-b',
      workspace: ws(4),
      parent: '/w/main',
      projectId: 'github:o/r',
      linkedPR: 1922,
      linkedItems: [{ provider: 'github', type: 'issue', number: 101 }],
    },
    {
      path: '/w/issue-1',
      workspace: ws(1),
      parent: '/w/main',
      projectId: 'github:o/r',
      linkedPR: 10,
      linkedItems: [{ provider: 'github', type: 'pr', number: 10, url: 'https://github.com/o/r/pull/10' }],
    },
  ]
  await withWorker(
    files,
    { 'workspace.readContext': context(ws(2)), 'workspace.list': { workspaces: childWorkspaces, truncated: false } },
    async worker => {
      writeOrcaDb({ agy: agyRecord({ location: { workspaceId: `${REPO}::/x/child-a` } }) }, [['agy', estimate(10, 0, 0, 1000)]])
      const children = (await worker.request('panel.get')).children
      assert.deepEqual(
        children?.map(c => [c.workspaceId, c.pr]),
        [
          [ws(3), { kind: 'pr', label: '#1921', target: 'https://github.com/o/r/pull/1921' }],
          [ws(4), { kind: 'pr', label: '#1922', target: 'https://github.com/o/r/pull/1922' }],
          [ws(1), { kind: 'pr', label: '#10', title: 'セッションのPR', target: 'https://github.com/o/r/pull/10' }],
        ],
      )
    },
    ['agy'],
    prTree,
  )
})

test('orca worktree list に linkedPR が無くても、gh pr list でブランチ一致のオープン PR を裏で取得して子ワークツリーに出す', async () => {
  const ghPrs = JSON.stringify([
    { number: 1923, headRefName: 'child-a', title: 'Antigravity のPR', url: 'https://github.com/o/r/pull/1923' },
    { number: 999, headRefName: 'other-branch', title: '別ブランチ', url: 'https://github.com/o/r/pull/999' },
  ])
  const ghTree: TreeRow[] = [
    { path: '/w/main', workspace: ws(2), branch: 'refs/heads/main', projectId: 'github:o/r' },
    { path: '/x/child-a', workspace: ws(3), parent: '/w/main', displayName: '子A', branch: 'refs/heads/child-a', projectId: 'github:o/r' },
    { path: '/x/child-b', workspace: ws(4), parent: '/w/main', displayName: '子B', branch: 'refs/heads/child-b', projectId: 'github:o/r' },
  ]
  await withWorker(
    {},
    { 'workspace.readContext': context(ws(2)), 'workspace.list': { workspaces: childWorkspaces, truncated: false } },
    async worker => {
      assert.equal((await worker.request('panel.get')).children?.[0]?.pr, undefined)
      let posted: PanelAnswer | undefined
      for (let i = 0; i < 100; i++) {
        const post = worker.posts.find(p => p.event === 'panel.changed' && (p.payload as PanelAnswer).children?.[0]?.pr)
        if (post) {
          posted = post.payload as PanelAnswer
          break
        }
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      assert.deepEqual(
        posted?.children?.map(c => [c.workspaceId, c.pr]),
        [
          [ws(3), { kind: 'pr', label: '#1923', title: 'Antigravity のPR', target: 'https://github.com/o/r/pull/1923' }],
          [ws(4), undefined],
        ],
      )
      assert.deepEqual((await worker.request('panel.get')).children?.[0]?.pr, {
        kind: 'pr',
        label: '#1923',
        title: 'Antigravity のPR',
        target: 'https://github.com/o/r/pull/1923',
      })
    },
    [],
    ghTree,
    undefined,
    ghPrs,
  )
})

test('手元のセッションは書き直されるたびに、中身が同じでもパネルへ送る', async () => {
  const files = { 'a.json': file('a', { workspaceId: ws(1) }) }
  await withWorker(files, { 'workspace.readContext': context(ws(1)) }, async (worker, host, dir) => {
    await worker.emit('workspace.changed', { context: context(ws(1)) })
    const posted = worker.posts.length
    writeSessions(dir, files)
    await wait(1_000)
    assert.ok(worker.posts.length > posted)
  })
})

test('フォーカス中のワークスペースが手元の一覧に無ければ、動いている WSL のホームのセッションも読む', async () => {
  const files = { 'local.json': file('local', { workspaceId: 'ws-wsl', cwd: '/home/u/repo', startedAt: 1 }) }
  const home = mkdtempSync(join(tmpdir(), 'nt-wsl-home-'))
  writeSessions(wslSessionDir(home), { 'w.json': file('w', { workspaceId: 'ws-wsl', cwd: '/home/u/repo', startedAt: 2 }) })
  fakeWsl(['Ubuntu'], home)

  await withWorker(files, { 'workspace.readContext': context('ws-wsl') }, async worker => {
    assert.deepEqual(
      (await worker.request('panel.get')).sessions.map(s => s.sessionId),
      ['local', 'w'],
    )
  })
})

test('手元のワークスペースにフォーカスしていれば WSL のホームを引かず、WSL のセッションを読まない', async () => {
  const home = mkdtempSync(join(tmpdir(), 'nt-wsl-home-'))
  const calls = fakeWsl(['Ubuntu'], home)
  await withWorker({}, { 'workspace.readContext': context(ws(1)) }, async worker => {
    await worker.request('panel.get')
    await wait(500)
    const seen = existsSync(join(home, 'wsl.log')) ? calls() : []
    assert.deepEqual(
      seen.filter(args => args.join(' ').includes('wslpath')),
      [],
    )
  })
})

test('手元に agy が無ければ、動いている WSL の agy に利用枠を聞く', async () => {
  const usage = agyUsage([{ name: 'Gemini Models', buckets: [{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.02, reset_time: '2026-12-21T03:40:14Z' }] }])
  const calls = fakeWsl(['Ubuntu'], mkdtempSync(join(tmpdir(), 'nt-wsl-home-')), usage)
  await withWorker({}, { 'workspace.readContext': context(ws(1)) }, async worker => {
    await worker.request('panel.get')
    assert.deepEqual((await agyPost(worker))?.agy, [{ label: '7日', limit: { percent: 98, resetsAt: Date.parse('2026-12-21T03:40:14Z') } }])
    assert.ok(calls().some(args => args.slice(0, 5).join(' ') === '-d ubuntu -e sh -c'))
  })
})

test('動いている WSL が無ければホームを引かず、WSL を起こさない', async () => {
  const calls = fakeWsl([], mkdtempSync(join(tmpdir(), 'nt-wsl-home-')))
  await withWorker({}, { 'workspace.readContext': context('ws-wsl') }, async worker => {
    await worker.request('panel.get')
    assert.ok(calls().length > 0)
    assert.deepEqual(
      calls().filter(args => args[0] !== '-l'),
      [],
    )
  })
})

test('別ホストのワークスペースにフォーカスしている間は読み直し、中身が変わったときだけパネルへ送る', async () => {
  const home = mkdtempSync(join(tmpdir(), 'nt-wsl-home-'))
  writeSessions(wslSessionDir(home), { 'a.json': file('a', { workspaceId: 'ws-wsl', cwd: '/home/u/repo', startedAt: 1 }) })
  fakeWsl(['Ubuntu'], home)

  await withWorker({}, { 'workspace.readContext': context('ws-wsl') }, async worker => {
    await worker.emit('workspace.changed', { context: context('ws-wsl') })
    // 購読直後に届く workspace.changed の送信は待てないので、終わるまで置いてから数える。
    await wait(500)
    const posted = worker.posts.length
    await wait(3_500)
    assert.equal(worker.posts.length, posted)

    writeSessions(wslSessionDir(home), { 'b.json': file('b', { workspaceId: 'ws-wsl', cwd: '/home/u/repo', startedAt: 2 }) })
    await wait(3_500)
    assert.equal(worker.posts.length, posted + 1)
    assert.deepEqual(
      (worker.posts.at(-1)?.payload as PanelAnswer).sessions.map(s => s.sessionId),
      ['a', 'b'],
    )
  })
})

test('別ホストのワークスペースで Orca が見ているワークスペースを返さなくなっても前のワークスペースのセッションを出し、切り替えの知らせが来たら切り替える', async () => {
  const files = {
    'a.json': file('a', { workspaceId: 'ws-wsl', cwd: '/home/u/repo' }),
    'c.json': file('c', { workspaceId: 'ws-wsl-2', cwd: '/home/u/other' }),
  }

  fakeWsl([], mkdtempSync(join(tmpdir(), 'nt-wsl-home-')))

  await withWorker(files, { 'workspace.readContext': context('ws-wsl') }, async (worker, host) => {
    const shown = async () => (await worker.request('panel.get')).sessions.map(s => s.sessionId)
    assert.deepEqual(await shown(), ['a'])

    host.respond('workspace.readContext', null)
    assert.deepEqual(await shown(), ['a'])

    await worker.emit('workspace.changed', { context: context('ws-wsl-2') })
    assert.deepEqual(await shown(), ['c'])
  })
})

test('手元のワークスペースで Orca が見ているワークスペースを返さなくなったら、セッションを出さない', async () => {
  const files = { 'a.json': file('a', { workspaceId: ws(1) }) }
  await withWorker(files, { 'workspace.readContext': context(ws(1)) }, async (worker, host) => {
    assert.equal((await worker.request('panel.get')).sessions.length, 1)

    host.respond('workspace.readContext', null)
    assert.deepEqual((await worker.request('panel.get')).sessions, [])
  })
})

test('一覧の対象外の動いている WSL で Chat が開いていれば、そのセッションを停止中で出し、止まっている distro には問い合わせない', async () => {
  const home = mkdtempSync(join(tmpdir(), 'nt-wsl-home-'))
  const stale = Date.now() - 10 * 60_000
  writeSessions(wslSessionDir(home), { 'w.json': file('w', { workspaceId: 'ws-wsl', cwd: '/home/u/repo', orcaSessionId: 'chat-w', updatedAt: stale }) })
  fakeWsl(['Ubuntu'], home)

  await withWorker(
    {},
    { 'workspace.readContext': context('ws-wsl') },
    async (worker, host, dir) => {
      assert.deepEqual(
        (await worker.request('panel.get')).sessions.map(s => [s.sessionId, s.stopped ?? false]),
        [['w', true]],
      )
      const environments = orcaCalls(dir).flatMap(args => (args.includes('--environment') ? [args.at(-1)] : []))
      assert.deepEqual([...new Set(environments)], ['wsl:ubuntu'])
    },
    [],
    undefined,
    undefined,
    undefined,
    { 'wsl:ubuntu': ['chat-w'], 'wsl:debian': ['chat-d'] },
  )
})

test('WSL のワークスペースを見ていないか、動いている WSL が無ければ、対象外のホストの Chat を取りに行かない', async () => {
  for (const [focused, running] of [[ws(1), ['Ubuntu']], ['ws-wsl', []]] as const) {
    fakeWsl([...running], mkdtempSync(join(tmpdir(), 'nt-wsl-home-')))
    await withWorker(
      {},
      { 'workspace.readContext': context(focused) },
      async (worker, host, dir) => {
        await worker.request('panel.get')
        const calls = orcaCalls(dir)
        assert.ok(calls.length > 0)
        assert.deepEqual(
          calls.filter(args => args.includes('--environment')),
          [],
        )
      },
      [],
      undefined,
      undefined,
      undefined,
      { 'wsl:ubuntu': ['chat-w'] },
    )
  }
})
