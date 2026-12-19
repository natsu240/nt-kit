import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, assert, beforeEach, mockHost, mountWorker, test } from 'orca/testing'
import { setupExitCode } from './setup'
import * as main from './worker'

const UUID = '9a0e4068-456e-43b5-9dc8-bdc215512750'

/** Orca がセットアップの端末に打ち込むコマンドの、端末に出る行。 */
const COMMAND = `tus=$?; printf '\\''\\n__ORCA_SETUP_COMPLETE__:${UUID}:%s\\n'\\'' "$status"; exit "$status"'`

const done = (code: number) => `__ORCA_SETUP_COMPLETE__:${UUID}:${code}`

test('終了コードは完了の行全体から読む', () => {
  assert.equal(setupExitCode([COMMAND, 'ok', done(0), 'user wt %']), 0)
  assert.equal(setupExitCode([COMMAND, done(1)]), 1)
  assert.equal(setupExitCode([`${done(0)}\r`]), 0)
})

test('打ち込んだコマンドの行と、完了の行を含むだけの行は完了と見ない', () => {
  assert.equal(setupExitCode([COMMAND]), undefined)
  assert.equal(setupExitCode([`echo ${done(0)}`, `${done(0)} x`, `__ORCA_SETUP_COMPLETE__:${UUID}:`]), undefined)
  assert.equal(setupExitCode([]), undefined)
})

let dir = ''
const closes = () => (existsSync(join(dir, 'closes')) ? readFileSync(join(dir, 'closes'), 'utf8').trim().split('\n') : [])
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** 偽の CLI が読まれた回数。読み直しが進んだのを待つのに使う。 */
const reads = () => (existsSync(join(dir, 'reads')) ? readFileSync(join(dir, 'reads'), 'utf8').length : 0)

/** 条件が満たされるまで待つ。 */
async function until(done: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`${what}を待ちきれなかった`)
    await sleep(10)
  }
}

/** 偽の CLI の端末が、今から n 回読まれるまで待つ。 */
async function readsMore(n: number): Promise<void> {
  const target = reads() + n
  await until(() => reads() >= target, '端末の読み直し')
}

/** 偽の orca CLI。`tails` は handle ごとの端末の出力で、ファイルを書き換えると次の読み直しで変わる。閉じた引数は `closes` に書く。 */
function fakeOrca(worktree: string, tails: Record<string, string[]>): void {
  const terminals = Object.keys(tails).map(handle => ({ handle, worktreePath: worktree }))
  for (const [handle, tail] of Object.entries(tails)) setTail(handle, tail)
  writeFileSync(join(dir, 'list.json'), JSON.stringify({ ok: true, result: { terminals } }))
  const orca = join(dir, 'orca')
  writeFileSync(
    orca,
    `#!/bin/sh
case "$1 $2" in
  'terminal list') [ "$4" = 'path:${worktree}' ] && cat '${join(dir, 'list.json')}' ;;
  'terminal read') printf . >> '${join(dir, 'reads')}'; cat "${dir}/tail-$4.json" ;;
  'terminal close') echo "$*" >> '${join(dir, 'closes')}' ;;
  *) exit 1 ;;
esac
`,
  )
  chmodSync(orca, 0o755)
  process.env.NT_SESSIONS_ORCA = orca
}

function setTail(handle: string, tail: string[]): void {
  writeFileSync(join(dir, `tail-${handle}.json`), JSON.stringify({ ok: true, result: { terminal: { handle, tail } } }))
}

async function withWorker(body: (worker: Awaited<ReturnType<typeof mountWorker>>) => Promise<void>): Promise<void> {
  const host = mockHost({ results: { 'workspace.list': { workspaces: [], truncated: false } } })
  const worker = await mountWorker(main, { host, events: ['workspace.created', 'workspace.removed'] })
  try {
    await body(worker)
  } finally {
    await worker.deactivate()
  }
}

const created = (path: string) => ({ workspaceId: path, kind: 'worktree' as const, path, branch: 'b' })

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nt-setup-'))
  process.env.NT_STATUSLINE_SESSION_DIR = dir
  process.env.CLAUDE_CONFIG_DIR = dir
  process.env.NT_SESSIONS_SETUP_POLL_MS = '20'
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

test('セットアップが終了コード 0 で終わったら、そのタブだけを閉じる', async () => {
  fakeOrca('/w/a', { term_agent: ['claude'], term_setup: [COMMAND, 'installing'] })
  await withWorker(async worker => {
    await worker.emit('workspace.created', created('/w/a'))
    await readsMore(4)
    assert.deepEqual(closes(), [])

    setTail('term_setup', [COMMAND, 'installing', done(0), '%'])
    await until(() => closes().length > 0, 'タブを閉じる')
    await sleep(200)
    assert.deepEqual(closes(), ['terminal close --terminal term_setup --tab --json'])
  })
})

test('セットアップが失敗したらタブを残す', async () => {
  fakeOrca('/w/a', { term_setup: [COMMAND, done(1)] })
  await withWorker(async worker => {
    await worker.emit('workspace.created', created('/w/a'))
    await readsMore(1)
    await sleep(300)
    assert.deepEqual(closes(), [])
    assert.equal(reads(), 1)
  })
})

test('打ち込んだコマンドの行しか出ていなければ閉じない', async () => {
  fakeOrca('/w/a', { term_setup: [COMMAND] })
  await withWorker(async worker => {
    await worker.emit('workspace.created', created('/w/a'))
    await readsMore(3)
    assert.deepEqual(closes(), [])
  })
})

test('ワークツリーが消えたら見張りをやめる', async () => {
  fakeOrca('/w/a', { term_setup: [COMMAND] })
  await withWorker(async worker => {
    await worker.emit('workspace.created', created('/w/a'))
    await readsMore(1)
    await worker.emit('workspace.removed', { workspaceId: '/w/a', kind: 'worktree', path: '/w/a' })
    setTail('term_setup', [COMMAND, done(0)])
    const before = reads()
    await sleep(300)
    assert.ok(reads() <= before + 1)
    assert.deepEqual(closes(), [])
  })
})
