// Antigravity で子ワークツリー上の PR をマージしたあと、ターン終了時（Stop）に
// 本体の main を最新化して子ワークツリーを自動で畳むフック。
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

const GH_PR_MERGE_RE = /(?:^|[;&|\n])\s*gh\s+pr\s+merge\s+(\d+)(?=\s|$|[;&|)])/m

export type AfterMergeInput = {
  hookEventName?: string
  conversationId?: string
  artifactDirectoryPath?: string
  cwd?: string
  error?: string
  toolCall?: { name?: string; args?: Record<string, unknown> }
}

export type FoldReservation = {
  root: string
  main: string
  pr: number
}

export function stateFilePath(input: AfterMergeInput): string {
  const safeId = (input.conversationId ?? 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_')
  if (input.artifactDirectoryPath) {
    return join(input.artifactDirectoryPath, 'scratch', '.nt-after-merge.json')
  }
  return join(tmpdir(), `nt-after-merge-${safeId}.json`)
}

export function extractMergedPrNumber(command: string): number | undefined {
  const m = GH_PR_MERGE_RE.exec(command)
  if (!m?.[1]) return undefined
  const n = Number(m[1])
  return Number.isInteger(n) && n > 0 ? n : undefined
}

function gitText(cwd: string, args: string[]): string | undefined {
  try {
    return execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3_000,
    }).trim()
  } catch {
    return undefined
  }
}

export function resolveWorktreeAndMain(cwd: string): { root: string; main: string; branch: string } | undefined {
  const root = gitText(cwd, ['rev-parse', '--show-toplevel'])
  const commonDir = gitText(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  const branch = gitText(cwd, ['branch', '--show-current'])
  if (!root || !commonDir || !branch) return undefined
  const main = basename(commonDir) === '.git' ? dirname(commonDir) : commonDir
  return { root, main, branch }
}

function isMergedForBranch(cwd: string, pr: number, branch: string): boolean {
  const ghBin = process.env.NT_AFTER_MERGE_GH_BIN || 'gh'
  try {
    const out = execFileSync(ghBin, ['pr', 'view', String(pr), '--json', 'state,headRefName'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 10_000,
    })
    const parsed = JSON.parse(out) as { state?: string; headRefName?: string }
    return parsed.state === 'MERGED' && parsed.headRefName === branch
  } catch {
    return false
  }
}

export function writeReservation(path: string, data: FoldReservation): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(data), 'utf8')
}

export function consumeReservation(path: string): FoldReservation | undefined {
  if (!existsSync(path)) return undefined
  try {
    const data = JSON.parse(readFileSync(path, 'utf8')) as FoldReservation
    unlinkSync(path)
    if (typeof data.root === 'string' && typeof data.main === 'string' && data.root !== data.main) {
      return data
    }
  } catch {
    try {
      unlinkSync(path)
    } catch {
      // ignore
    }
  }
  return undefined
}

/** バックグラウンドで少し待ってから本体を pull し、子ワークツリーを畳む。 */
export function spawnFoldWorker(reservation: FoldReservation, scriptPath: string): void {
  const child = spawn(process.execPath, [scriptPath, '--run-fold', reservation.root, reservation.main], {
    detached: true,
    stdio: 'ignore',
    env: process.env,
  })
  child.unref()
}

/** 実際の畳み込み処理（バックグラウンドワーカーから呼ばれる）。 */
export async function executeFold(root: string, main: string): Promise<void> {
  const delayMs = Number(process.env.NT_AFTER_MERGE_DELAY_MS ?? '1500')
  if (Number.isFinite(delayMs) && delayMs > 0) {
    await new Promise(r => setTimeout(r, delayMs))
  }
  // 本体に未コミット変更が無ければ fast-forward で最新化しておく
  const dirty = gitText(main, ['status', '--porcelain', '--untracked-files=no'])
  if (dirty === '') {
    try {
      execFileSync('git', ['-C', main, 'pull', '--ff-only'], {
        stdio: 'ignore',
        timeout: 15_000,
      })
    } catch {
      // pull 失敗でもワークツリー削除は続行する
    }
  }
  const orcaBin = process.env.NT_AFTER_MERGE_ORCA_BIN || 'orca'
  try {
    execFileSync(orcaBin, ['worktree', 'rm', '--worktree', `path:${root}`, '--force', '--delete-branch'], {
      stdio: 'ignore',
      timeout: 30_000,
    })
  } catch {
    // ignore
  }
}

export function handleAfterMergeHook(input: AfterMergeInput, hookScriptPath: string): void {
  if (process.env.NT_AFTER_MERGE_DISABLE === '1') return

  const statePath = stateFilePath(input)

  if (input.hookEventName === 'PostToolUse') {
    if (input.error) return
    if (input.toolCall?.name !== 'run_command') return
    const cmd = String(input.toolCall?.args?.CommandLine ?? '')
    const pr = extractMergedPrNumber(cmd)
    if (pr === undefined) return

    const cwd = String(input.toolCall?.args?.Cwd ?? input.cwd ?? '')
    if (!cwd || !existsSync(cwd)) return

    const info = resolveWorktreeAndMain(cwd)
    if (!info || info.root === info.main) return
    if (!isMergedForBranch(info.root, pr, info.branch)) return

    writeReservation(statePath, { root: info.root, main: info.main, pr })
    return
  }

  if (input.hookEventName === 'Stop') {
    const reservation = consumeReservation(statePath)
    if (!reservation) return
    spawnFoldWorker(reservation, hookScriptPath)
  }
}

export async function main(hookScriptPath: string): Promise<void> {
  if (process.argv[2] === '--run-fold' && process.argv[3] && process.argv[4]) {
    await executeFold(process.argv[3], process.argv[4])
    return
  }
  try {
    const chunks: Buffer[] = []
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer)
    const raw = Buffer.concat(chunks).toString('utf8').trim()
    if (raw) {
      const input = JSON.parse(raw) as AfterMergeInput
      handleAfterMergeHook(input, hookScriptPath)
    }
  } catch {
    // 畳み込みの失敗でエージェントの動作を止めない
  }
  process.stdout.write('{}')
}
