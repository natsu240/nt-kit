import { randomUUID } from 'node:crypto'
import { access, chmod, mkdir, readFile, readdir, realpath, rename, rmdir, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'

type Workspace = { kind: 'worktree' | 'folder'; path: string; hostId: string | null }
type ClaudeConfig = { projects?: Record<string, Record<string, unknown>> }

/** proper-lockfile が古いロックとみなすまでの時間。 */
const LOCK_STALE_MS = 10_000
const LOCK_RETRY_MS = 100
const LOCK_TIMEOUT_MS = 5_000

/** Orca の設定のフォルダ。テストは `NT_ORCA_PROFILES_DIR` で差し替える。 */
const orcaProfilesDir = () => process.env.NT_ORCA_PROFILES_DIR ?? join(homedir(), 'Library', 'Application Support', 'orca', 'profiles')

/** Claude Code が信頼確認の結果を記録するファイル。Claude Code と同じく `.config.json` があればそちらを使う。 */
async function configPath(): Promise<string> {
  const legacy = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), '.config.json')
  if (await access(legacy).then(() => true, () => false)) return legacy
  return join(process.env.CLAUDE_CONFIG_DIR ?? homedir(), '.claude.json')
}

/** Orca の「ワークスペースを信頼する」設定（agentWorkspaceTrustEnabled）を切ったプロファイルがあるか。 */
async function trustDisabledInOrca(): Promise<boolean> {
  const dir = orcaProfilesDir()
  const profiles = await readdir(dir).catch(() => [])
  for (const profile of profiles) {
    const text = await readFile(join(dir, profile, 'orca-data.json'), 'utf8').catch(() => '')
    if (/"agentWorkspaceTrustEnabled"\s*:\s*false/.test(text)) return true
  }
  return false
}

/** 手元の git ワークスペースのパスを、Claude Code が projects のキーに使う実パス（NFC）にして返す。 */
async function localRepoKeys(workspaces: readonly Workspace[]): Promise<string[]> {
  const paths = workspaces.filter(w => w.kind === 'worktree' && (w.hostId === null || w.hostId === 'local')).map(w => w.path)
  const keys = await Promise.all(paths.map(p => realpath(p).then(r => r.normalize('NFC'), () => undefined)))
  return [...new Set(keys.filter((k): k is string => k !== undefined))]
}

/** 信頼確認に答えていないキー。 */
export function untrustedKeys(keys: readonly string[], config: ClaudeConfig): string[] {
  return keys.filter(k => config.projects?.[k]?.hasTrustDialogAccepted !== true)
}

/** Claude Code（proper-lockfile）と同じ `<ファイル>.lock` のディレクトリでロックを取って fn を動かす。 */
async function withConfigLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const lock = `${path}.lock`
  const deadline = Date.now() + LOCK_TIMEOUT_MS
  for (;;) {
    try {
      await mkdir(lock)
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const age = Date.now() - (await stat(lock).then(s => s.mtimeMs, () => Date.now()))
      if (age > LOCK_STALE_MS) await rmdir(lock).catch(() => undefined)
      else if (Date.now() > deadline) throw new Error(`${lock} が外れない`)
      else await new Promise(resolve => setTimeout(resolve, LOCK_RETRY_MS))
    }
  }
  try {
    return await fn()
  } finally {
    await rmdir(lock).catch(() => undefined)
  }
}

/**
 * Orca に載っている手元の git リポジトリを Claude Code の信頼済みにする。足すものが無ければファイルに触らない。
 *
 * Claude Code が書きかけのファイルを読まないよう、一時ファイルを rename で差し替える。
 */
export async function trustWorkspaces(orca: OrcaWorkerApi): Promise<void> {
  if (await trustDisabledInOrca()) return
  const { workspaces } = await orca.host.call('workspace.list')
  const keys = await localRepoKeys(workspaces)
  const path = await configPath()
  const read = async () => JSON.parse(await readFile(path, 'utf8')) as ClaudeConfig
  const current = await read().catch(() => undefined)
  if (current === undefined || untrustedKeys(keys, current).length === 0) return
  const added = await withConfigLock(path, async () => {
    const config = await read()
    const targets = untrustedKeys(keys, config)
    if (targets.length === 0) return []
    const projects = config.projects ?? {}
    for (const k of targets) projects[k] = { ...projects[k], hasTrustDialogAccepted: true }
    const tmp = `${path}.tmp.${randomUUID()}`
    await writeFile(tmp, JSON.stringify({ ...config, projects }, null, 2))
    await chmod(tmp, (await stat(path)).mode & 0o777)
    await rename(tmp, path)
    return targets
  })
  if (added.length > 0) orca.log(`Claude Code の信頼済みにした: ${added.join(', ')}`)
}
