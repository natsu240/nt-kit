import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { SessionFile } from './protocol'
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

const workspaces = [
  { id: 'home', kind: 'folder', name: 'home', path: '/w', branch: null, hostId: null },
  { id: 'ws-1', kind: 'worktree', name: 'issue-1', project: 'repo', path: '/w/issue-1', branch: 'issue-1', hostId: 'local' },
  { id: 'ws-2', kind: 'worktree', name: 'main', project: 'repo', path: '/w/main', branch: 'main', hostId: 'local' },
]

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

/** 偽の Orca の CLI に、手元の一覧の対象外のホストとして返させる値。キーは `--environment` に渡す ID、値はそのホストで開いている Chat の ID。 */
const otherHostAgents = (otherHosts: Record<string, string[]>) =>
  Object.fromEntries(Object.entries(otherHosts).map(([host, ids]) => [host, JSON.stringify({ ok: true, result: { agents: chatAgents(ids) } })]))

/** セッションの JSON を置いたフォルダで worker を動かし、失敗しても監視を止めてフォルダを消す。`openChats` を渡さなければ Orca の CLI は失敗する。`otherHosts` は `otherHostAgents` と同じ形。 */
async function withWorker(
  files: Record<string, unknown>,
  results: Record<string, unknown>,
  body: (worker: Worker, host: Host, dir: string) => Promise<void>,
  openChats?: string[],
  otherHosts: Record<string, string[]> = {},
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'nt-statusline-'))
  process.env.NT_STATUSLINE_SESSION_DIR = dir
  process.env.CLAUDE_CONFIG_DIR = dir
  const orca = join(dir, 'orca.mjs')
  const agents = chatAgents(openChats ?? [])
  const output = JSON.stringify({ ok: true, result: { agents: [...agents, { orcaSessionId: 'term', kind: 'terminal' }] } })
  const local = JSON.parse(output) as { result: Record<string, unknown> }
  local.result.hostScope = { omittedHostIds: Object.keys(otherHosts).map(host => `runtime:${encodeURIComponent(host)}`) }
  const outputs = { '': JSON.stringify(local), ...otherHostAgents(otherHosts) }
  const script = [
    "import { appendFileSync } from 'node:fs'",
    'const args = process.argv.slice(2)',
    `appendFileSync(${JSON.stringify(orcaLog(dir))}, JSON.stringify(args) + '\\n')`,
    "const at = args.indexOf('--environment')",
    `process.stdout.write(${JSON.stringify(outputs)}[at < 0 ? '' : args[at + 1]] ?? '')`,
  ].join('\n')
  writeFileSync(orca, openChats ? script : 'process.exit(1)\n')
  process.env.NT_STATUSLINE_ORCA = orca
  writeSessions(dir, files)

  const host = mockHost({ results: { 'workspace.list': { workspaces, truncated: false }, ...results } })
  const worker = await mountWorker(main, { host, events: ['workspace.changed'] })
  try {
    await body(worker, host, dir)
  } finally {
    await worker.deactivate()
    delete process.env.NT_STATUSLINE_WSL
    rmSync(dir, { recursive: true, force: true })
    rmSync(orcaLog(dir), { force: true })
  }
}

/** 偽の `wsl.exe` を、監視している手元のフォルダの外の `home` に置く。`running` の distro が動いていることにし、ホームには `home` を返す。受けた引数の一覧を返す関数を返す。worker を動かす前に呼べ。起動時の問い合わせが本物の WSL のホームを覚えてしまう。 */
function fakeWsl(running: string[], home: string): () => string[][] {
  const log = join(home, 'wsl.log')
  const script = [
    "import { appendFileSync } from 'node:fs'",
    'const args = process.argv.slice(2)',
    `appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n')`,
    `process.stdout.write(args[0] === '-l' ? ${JSON.stringify(running.map(r => `${r}\r\n`).join(''))} : ${JSON.stringify(`${home}\n`)})`,
  ].join('\n')
  const bin = join(home, 'wsl.mjs')
  writeFileSync(bin, script)
  process.env.NT_STATUSLINE_WSL = bin

  return () => readArgsLog(log)
}

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

const wslSessionDir = (home: string) => join(home, '.claude', 'nt-developer', 'statusline')

test('フォーカス中のワークスペースのセッションだけを始めた順に並べ、同じブランチの別フォルダのセッションは出さない', async () => {
  const now = Date.now()
  const files = {
    'b.json': file('b', { workspaceId: 'ws-1', startedAt: 2, updatedAt: now - 1_000 }),
    'a.json': file('a', { workspaceId: 'ws-1', startedAt: 1, updatedAt: now - 10_000 }),
    'other.json': file('other', { workspaceId: 'ws-2', cwd: '/w/main', startedAt: 0, updatedAt: now }),
    'stale.json': file('stale', { workspaceId: 'ws-1', updatedAt: now - 10 * 60_000 }),
    'broken.json': '{',
  }

  await withWorker(files, { 'workspace.readContext': context('ws-1') }, async worker => {
    const answer = await worker.request('panel.get')
    assert.deepEqual(
      answer.sessions.map(s => s.sessionId),
      ['a', 'b'],
    )
    assert.deepEqual(worker.refusals, [])
  })
})

test('ワークスペースの ID が無いセッションは cwd を含む一番内側のワークスペースに割り当て、ホームのワークスペースでは出さない', async () => {
  const files = { 'a.json': file('a', { cwd: '/w/issue-1/plugins' }) }
  for (const [focused, count] of [['ws-1', 1], ['home', 0]] as const) {
    await withWorker(files, { 'workspace.readContext': context(focused) }, async worker => {
      assert.equal((await worker.request('panel.get')).sessions.length, count)
    })
  }
})

test('見出しは Orca のターミナル名、Chat のタブ名、リポジトリとブランチの順に選ぶ', async () => {
  const startedAt = new Date(2026, 10, 29, 9, 5).getTime()
  const files = {
    'a.json': file('a', { workspaceId: 'ws-1', terminalId: 't1', startedAt }),
    'b.json': file('b', { workspaceId: 'ws-1', terminalId: 'gone', startedAt: startedAt + 1 }),
    'c.json': file('c', { workspaceId: 'ws-1', terminalId: 't1', title: 'Chat のタブ', startedAt: startedAt + 2 }),
    'd.json': file('d', { workspaceId: 'ws-1', title: 'Chat のタブ', startedAt: startedAt + 3 }),
  }

  await withWorker(files, { 'workspace.readContext': context('ws-1', [{ id: 't1', title: '実装' }]) }, async worker => {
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
    'idle.json': file('idle', { workspaceId: 'ws-1', updatedAt: now, panel: panel({ fiveHour: { percent: 15 }, sevenDay: { percent: 99, resetsAt: reset } }) }),
    'old.json': file('old', { workspaceId: 'ws-1', updatedAt: now, limitsMeasuredAt: now - 60_000, panel: panel({ sevenDay: { percent: 70, resetsAt: reset } }) }),
    'new.json': file('new', { workspaceId: 'ws-2', cwd: '/w/main', updatedAt: now - 5_000, limitsMeasuredAt: now - 10_000, panel: panel({ sevenDay: { percent: 1, resetsAt: reset } }) }),
  }

  await withWorker(files, { 'workspace.readContext': context('ws-1') }, async worker => {
    assert.deepEqual((await worker.request('panel.get')).limits, { fiveHour: { percent: 15 }, sevenDay: { percent: 1, resetsAt: reset } })
  })
})

test('利用枠を受け取った時刻がどのセッションにも無ければ、更新が新しいセッションの値を使う', async () => {
  const now = Date.now()
  const panel = (percent: number) => ({ context: { percent: 1, tokens: 1, window: 200000 }, fiveHour: { percent }, links: [] })
  const files = {
    'high.json': file('high', { workspaceId: 'ws-1', updatedAt: now - 5_000, panel: panel(90) }),
    'low.json': file('low', { workspaceId: 'ws-1', updatedAt: now, panel: panel(2) }),
  }

  await withWorker(files, { 'workspace.readContext': context('ws-1') }, async worker => {
    assert.deepEqual((await worker.request('panel.get')).limits, { fiveHour: { percent: 2 } })
  })
})

test('ワークスペースを切り替えたら選び直してパネルへ送る', async () => {
  const files = { 'c.json': file('c', { workspaceId: 'ws-2', cwd: '/w/main' }) }
  await withWorker(files, { 'workspace.readContext': context('ws-2') }, async worker => {
    await worker.emit('workspace.changed', { context: context('ws-2') })
    const last = worker.posts.at(-1)
    assert.equal(last?.event, 'panel.changed')
    assert.equal((last?.payload as { sessions: { sessionId: string }[] }).sessions[0]?.sessionId, 'c')
  })
})

test('手元のセッションは書き直されるたびに、中身が同じでもパネルへ送る', async () => {
  const files = { 'a.json': file('a', { workspaceId: 'ws-1' }) }
  await withWorker(files, { 'workspace.readContext': context('ws-1') }, async (worker, host, dir) => {
    await worker.emit('workspace.changed', { context: context('ws-1') })
    const posted = worker.posts.length
    writeSessions(dir, files)
    await wait(1_000)
    assert.ok(worker.posts.length > posted)
  })
})

test('Chat が開いていれば、終わったか更新が止まったセッションを停止中で出し、同じ Chat は更新が新しい1つだけにする', async () => {
  const now = Date.now()
  const files = {
    'ended.json': file('ended', { workspaceId: 'ws-1', orcaSessionId: 'chat-1', startedAt: 1, updatedAt: now - 1_000, endedAt: now - 1_000 }),
    'old.json': file('old', { workspaceId: 'ws-1', orcaSessionId: 'chat-1', startedAt: 0, updatedAt: now - 60_000, endedAt: now - 60_000 }),
    'stale.json': file('stale', { workspaceId: 'ws-1', orcaSessionId: 'chat-2', startedAt: 2, updatedAt: now - 10 * 60_000 }),
    'closed.json': file('closed', { workspaceId: 'ws-1', orcaSessionId: 'chat-3', startedAt: 3, updatedAt: now - 1_000, endedAt: now - 1_000 }),
    'terminal.json': file('terminal', { workspaceId: 'ws-1', startedAt: 4, updatedAt: now - 1_000, endedAt: now - 1_000 }),
    'live.json': file('live', { workspaceId: 'ws-1', orcaSessionId: 'chat-4', startedAt: 5, updatedAt: now }),
  }

  await withWorker(
    files,
    { 'workspace.readContext': context('ws-1') },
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
  const files = { 'ended.json': file('ended', { workspaceId: 'ws-1', orcaSessionId: 'chat-1', endedAt: Date.now() }) }
  await withWorker(files, { 'workspace.readContext': context('ws-1') }, async worker => {
    assert.deepEqual((await worker.request('panel.get')).sessions, [])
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

test('手元のワークスペースにフォーカスしていれば WSL に問い合わせない', async () => {
  const calls = fakeWsl(['Ubuntu'], mkdtempSync(join(tmpdir(), 'nt-wsl-home-')))
  await withWorker({}, { 'workspace.readContext': context('ws-1') }, async worker => {
    await worker.request('panel.get')
    assert.throws(() => calls())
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
      (worker.posts.at(-1)?.payload as { sessions: { sessionId: string }[] }).sessions.map(s => s.sessionId),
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
  const files = { 'a.json': file('a', { workspaceId: 'ws-1' }) }
  await withWorker(files, { 'workspace.readContext': context('ws-1') }, async (worker, host) => {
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
    { 'wsl:ubuntu': ['chat-w'], 'wsl:debian': ['chat-d'] },
  )
})

test('WSL のワークスペースを見ていないか、動いている WSL が無ければ、対象外のホストの Chat を取りに行かない', async () => {
  for (const [focused, running] of [['ws-1', ['Ubuntu']], ['ws-wsl', []]] as const) {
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
      { 'wsl:ubuntu': ['chat-w'] },
    )
  }
})
