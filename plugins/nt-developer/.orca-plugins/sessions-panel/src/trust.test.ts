import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, assert, beforeEach, mockHost, mountWorker, test } from 'orca/testing'
import { untrustedKeys } from './trust'
import * as main from './worker'

const ws = (path: string, kind: 'worktree' | 'folder' = 'worktree', hostId: string | null = 'local') => ({ id: path, name: path, branch: null, kind, path, hostId })
const list = (...workspaces: ReturnType<typeof ws>[]) => ({ workspaces, truncated: false })

let root = ''
let config = ''
let mounted: Awaited<ReturnType<typeof mountWorker>> | undefined
const repo = (name: string) => {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })

  return dir
}

/** worker を動かす。テストが落ちても afterEach で止められるよう覚えておく。 */
const mount = async (host: ReturnType<typeof mockHost>) => {
  mounted = await mountWorker(main, { host })

  return mounted
}

const projects = () => JSON.parse(readFileSync(config, 'utf8')).projects as Record<string, Record<string, unknown>>

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'nt-trust-')))
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude')
  process.env.NT_ORCA_PROFILES_DIR = join(root, 'orca')
  mkdirSync(join(root, 'claude'))
  mkdirSync(join(root, 'orca', 'local-default'), { recursive: true })
  config = join(root, 'claude', '.claude.json')
})

afterEach(async () => {
  await mounted?.deactivate()
  mounted = undefined
  rmSync(root, { recursive: true, force: true })
})

test('信頼確認に答えていないキーだけを返す', () => {
  const c = { projects: { '/a': { hasTrustDialogAccepted: true }, '/b': { hasTrustDialogAccepted: false } } }
  assert.deepEqual(untrustedKeys(['/a', '/b', '/c'], c), ['/b', '/c'])
})

test('ワークスペースが増えたら、手元の git リポジトリだけを既存の項目と権限を残して信頼済みにする', async () => {
  const a = repo('a')
  const b = repo('b')
  const folder = repo('folder')
  writeFileSync(config, JSON.stringify({ other: 1, projects: { [a]: { allowedTools: ['x'] } } }), { mode: 0o600 })
  const mode = statSync(config).mode & 0o777
  const host = mockHost({ results: { 'workspace.list': list() } })
  const worker = await mount(host)
  await worker.emit('workspace.changed', { context: null })
  host.respond('workspace.list', list(ws(a), ws(b), ws(folder, 'folder'), ws(repo('remote'), 'worktree', 'ssh-1')))
  await worker.emit('workspace.created', { workspaceId: 'b', kind: 'worktree', path: b, branch: 'main' })
  assert.deepEqual(projects(), { [a]: { allowedTools: ['x'], hasTrustDialogAccepted: true }, [b]: { hasTrustDialogAccepted: true } })
  assert.equal(JSON.parse(readFileSync(config, 'utf8')).other, 1)
  assert.equal(statSync(config).mode & 0o777, mode)
})

test('全部信頼済みならファイルを書き換えない', async () => {
  const a = repo('a')
  const text = JSON.stringify({ projects: { [a]: { hasTrustDialogAccepted: true } } })
  writeFileSync(config, text)
  const host = mockHost({ results: { 'workspace.list': list(ws(a)) } })
  const worker = await mount(host)
  await worker.emit('workspace.changed', { context: null })
  assert.equal(readFileSync(config, 'utf8'), text)
})

test('Orca でワークスペースの信頼を切っていたら書かない', async () => {
  const a = repo('a')
  writeFileSync(join(root, 'orca', 'local-default', 'orca-data.json'), JSON.stringify({ settings: { agentWorkspaceTrustEnabled: false } }))
  const text = JSON.stringify({ projects: {} })
  writeFileSync(config, text)
  const host = mockHost({ results: { 'workspace.list': list(ws(a)) } })
  const worker = await mount(host)
  await worker.emit('workspace.changed', { context: null })
  assert.equal(readFileSync(config, 'utf8'), text)
})

test('Claude Code がロックを持っている間は待ち、外れてから書く', async () => {
  const a = repo('a')
  writeFileSync(config, JSON.stringify({ projects: {} }))
  mkdirSync(`${config}.lock`)
  setTimeout(() => rmSync(`${config}.lock`, { recursive: true }), 300)
  const host = mockHost({ results: { 'workspace.list': list(ws(a)) } })
  const worker = await mount(host)
  await worker.emit('workspace.changed', { context: null })
  assert.deepEqual(projects(), { [a]: { hasTrustDialogAccepted: true } })
})
