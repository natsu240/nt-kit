// 実際のプロセスとワークツリーで、中で動き続けるプロセスがあっても mod の removeWorktree が畳めることを確かめる。
// mod のテスト（claude plugin test）では実際のプロセスを起こせないので、Node の型除去で hooks/shell の TS を直接読む。
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

// hooks は拡張子を省いて import するので、.ts を補う。
registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context)
    } catch (error) {
      if (!specifier.startsWith('.')) throw error
      return next(`${specifier}.ts`, context)
    }
  },
})

const { removeWorktree } = await import('../hooks/shell/orca.ts')

/** 実際のコマンドを流すエンジン。orca・docker は無いものとして答える。 */
const engine = {
  process: {
    run: async (argv, init = {}) => {
      if (argv.includes('orca')) return { exitCode: 0, stdout: '{"ok":false}', stderr: '' }
      if (argv[0] === 'docker') return { exitCode: 1, stdout: '', stderr: '' }
      const r = spawnSync(argv[0], argv.slice(1), { cwd: init.cwd, input: init.stdin, env: { ...process.env, ...init.env }, encoding: 'utf8', timeout: init.timeoutMs })
      return { exitCode: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
    },
  },
  store: { delete: async () => undefined },
}

const sleep = ms => new Promise(r => setTimeout(r, ms))

/** 本体と2つのワークツリーを作る。tmpdir はシンボリックリンクを挟むので、実体のパスとの突き合わせも通る。 */
function setup() {
  const base = mkdtempSync(join(tmpdir(), 'wt-processes-'))
  const main = join(base, 'main')
  execFileSync('git', ['init', '-q', '-b', 'main', main])
  writeFileSync(join(main, 'a.txt'), 'a\n')
  execFileSync('git', ['-C', main, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'init', '--allow-empty'])
  const add = name => {
    const path = join(base, name)
    execFileSync('git', ['-C', main, 'worktree', 'add', '-q', '-b', name, path])
    return path
  }

  return { base, main, add }
}

/** 作業フォルダを path にして、絶対パスで .vite/deps を作り直し続ける、親の抜けたプロセスを立てて PID を返す。引数には path を含めない。 */
function startRewriter(path) {
  const pid = execFileSync('sh', ['-c', '(d=$(pwd); while :; do mkdir -p "$d/.vite/deps"; touch "$d/.vite/deps/x"; sleep 0.02; done) >/dev/null 2>&1 & echo $!'], { cwd: path, encoding: 'utf8' }).trim()
  return Number(pid)
}

const isAlive = pid => spawnSync('kill', ['-0', String(pid)]).status === 0

test('フォルダを作り直し続けるプロセスが中に居ても、止めてからワークツリーを畳む', async () => {
  const { base, main, add } = setup()
  const control = add('control')
  const target = add('target')
  const controlPid = startRewriter(control)
  const targetPid = startRewriter(target)
  try {
    await sleep(200)
    // 止めずに畳むと、作り直されたフォルダが残る。
    spawnSync('git', ['-C', main, 'worktree', 'remove', '--force', control])
    await sleep(300)
    assert.equal(existsSync(control), true)

    const result = await removeWorktree(engine, target, main, new Set(), false, true)
    await sleep(300)
    assert.equal(result.removed, true)
    assert.equal(existsSync(target), false)
    assert.equal(isAlive(targetPid), false)
    assert.ok(result.stopped.some(p => p.pid === targetPid))
    assert.equal(isAlive(controlPid), true)
  } finally {
    spawnSync('kill', ['-KILL', String(controlPid), String(targetPid)])
    rmSync(base, { recursive: true, force: true })
  }
})
