import { spawn } from 'node:child_process'
import { readFile, stat } from 'node:fs/promises'
import type { EngineInterface } from 'claude-code'

type RunInit = { cwd?: string; stdin?: string; timeoutMs?: number; env?: Record<string, string> }

function run(argv: readonly string[], init: RunInit = {}): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const [cmd = '', ...args] = argv
    const child = spawn(cmd, args, { cwd: init.cwd, env: { ...process.env, ...init.env }, timeout: init.timeoutMs, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', d => (stdout += d))
    child.stderr.on('data', d => (stderr += d))
    child.on('error', reject)
    child.on('close', code => resolve({ exitCode: code ?? -1, stdout, stderr }))
    // 標準入力を読まずに終わる子プロセスへの書き込みは EPIPE になる。結果は close で受け取る。
    child.stdin.on('error', () => undefined)
    child.stdin.end(init.stdin ?? '')
  })
}

async function fileStat(path: string) {
  const s = await stat(path)

  return { kind: s.isDirectory() ? 'dir' : 'file', size: s.size, mtimeMs: s.mtimeMs, isLink: false }
}

/** 用意していない口を読んだら例外にする。呼び出し側はそれを止める側に倒す。 */
function strict(target: object, path: string): object {
  return new Proxy(target, {
    get(t, key) {
      if (typeof key === 'symbol' || key === 'then') return Reflect.get(t, key)
      if (!(key in t)) throw new Error(`Antigravity の hook では $.${path}${key} を用意していない`)
      const value = Reflect.get(t, key)

      return typeof value === 'object' && value !== null ? strict(value, `${path}${key}.`) : value
    },
  })
}

/**
 * nt-developer の判定が使う `$` のうち、Antigravity の hook で用意できるものだけを持つ代わり。
 *
 * 会社の窓口（`$.nkDeveloper.author`）は呼べないので、どの作成者もマージしてよい作成者に登録されていないと答える。
 */
export function nodeEngine(): EngineInterface {
  const engine = {
    process: { run },
    fs: { read: (path: string) => readFile(path, 'utf8'), stat: fileStat },
    env: { get: async (name: string) => process.env[name] },
    nkDeveloper: { author: async () => ({ mergeable: false }) },
  }

  return strict(engine, '') as unknown as EngineInterface
}
