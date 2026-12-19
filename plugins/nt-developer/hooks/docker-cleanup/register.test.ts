import type { On } from 'claude-code'
import { describe, expect, test } from 'claude-code/testing'
import { removedWorktrees } from '../shell/compose'
import { removeWorktree } from '../shell/orca'
import { ran, stubEngine } from '../testing'

/**
 * 本体 /main とワークツリーの compose のプロジェクト名を返すエンジン。実行したコマンドを返す。
 */
function composeEngine(on: On, names: Record<string, string>, outcome: 'ok' | 'deny' | 'error' = 'ok'): string[][] {
  stubEngine(on)
  const runs: string[][] = []
  on('env.get', () => ({ value: undefined }))
  on('session.cwd', () => ({ value: '/main' }))
  on('process.run', ($, e) => {
    runs.push([...e.argv])
    if (e.argv[0] === 'git') return ran('/main/.git\n')
    if (e.argv[0] === 'pwd') return ran('', 1)
    if (e.argv.includes('config')) {
      const name = names[e.argv[3] ?? '']
      return name === undefined ? ran('', 1) : ran(JSON.stringify({ name }))
    }
    return ran('')
  })
  on('tool.call', () => {
    if (outcome === 'deny') return { deny: '止めた' } as never
    return { result: { stdout: '', stderr: '', interrupted: false }, isError: outcome === 'error' } as never
  })
  return runs
}

const downs = (runs: string[][]) => runs.filter(a => a.includes('down')).map(a => a.join(' '))

describe('ワークツリーを消すときの compose の片付け', () => {
  test('orca worktree rm で消すワークツリーの compose を down する', async ($, on) => {
    const runs = composeEngine(on, { '/main': 'app', '/wt': 'app-wt' })
    await $.tool.call({ tool: 'Bash', command: 'orca worktree rm --worktree path:/wt --run-hooks --json' } as never)
    expect(downs(runs)).toEqual(['docker compose -p app-wt down'])
  })

  test('本体のチェックアウト・本体と同じプロジェクト名・compose の無いワークツリーは down しない', async ($, on) => {
    const runs = composeEngine(on, { '/main': 'app', '/same': 'app' })
    for (const command of ['git -C /main worktree remove /main', 'git worktree remove --force /same', 'orca worktree rm --worktree path:/none --run-hooks']) {
      await $.tool.call({ tool: 'Bash', command } as never)
    }
    expect(downs(runs)).toEqual([])
  })

  test('拒否された削除では down しない', async ($, on) => {
    const runs = composeEngine(on, { '/main': 'app', '/wt': 'app-wt' }, 'deny')
    await $.tool.call({ tool: 'Bash', command: 'orca worktree rm --worktree path:/wt --run-hooks' } as never)
    expect(downs(runs)).toEqual([])
  })

  test('失敗した削除では down しない', async ($, on) => {
    const runs = composeEngine(on, { '/main': 'app', '/wt': 'app-wt' }, 'error')
    await $.tool.call({ tool: 'Bash', command: 'git worktree remove /wt' } as never)
    expect(downs(runs)).toEqual([])
  })

  /** removeWorktree に渡すエンジン。orca rm の結果を rmOk で決める。実行したコマンドを返す。 */
  function removeEngine(rmOk: boolean, runStatus?: string): { engine: never; runs: string[][]; deleted: string[] } {
    const runs: string[][] = []
    const deleted: string[] = []
    const answer = (argv: string[]): string => {
      if (argv[0] === 'git') return argv.includes('status') ? '' : '/main/.git\n'
      if (argv.includes('rm')) return JSON.stringify({ ok: rmOk })
      if (argv.includes('automations')) return JSON.stringify({ ok: true, result: { runs: runStatus === undefined ? [] : [{ id: 'r', automationId: 'a', status: runStatus, workspaceId: 'repo::/wt' }] } })
      if (argv.includes('orca')) return JSON.stringify({ ok: true, result: { worktrees: [] } })
      if (argv.includes('config')) return JSON.stringify({ name: argv[3] === '/wt' ? 'app-wt' : 'app' })
      return ''
    }
    const engine = {
      process: {
        run: async (argv: string[], init?: { env?: Record<string, string> }) => {
          runs.push([...argv, ...Object.entries(init?.env ?? {}).map(([k, v]) => `${k}=${v}`)])
          return { exitCode: argv[0] === 'pwd' ? 1 : 0, stdout: answer(argv), stderr: '' }
        },
      },
      store: {
        delete: async (key: string) => {
          deleted.push(key)
        },
      },
    } as never
    return { engine, runs, deleted }
  }

  test('mod が畳むワークツリーは、orca worktree rm の後に compose を down する', async () => {
    const { engine, runs, deleted } = removeEngine(true)
    expect((await removeWorktree(engine, '/wt', '/main')).removed).toBe(true)
    expect(deleted).toEqual(['worktreeParent:/wt'])
    const order = runs.map(a => a.join(' ')).filter(c => c.includes(' down') || c.includes('orca worktree rm'))
    expect(order).toEqual(['env -u ORCA_TERMINAL_HANDLE -u ORCA_PANE_KEY -u ORCA_AGENT_SESSION_ID orca worktree rm --worktree path:/wt --run-hooks --json', 'docker compose -p app-wt down'])
  })

  test('自分の会話のワークツリーは、切り離した処理で畳めたときだけ down する', async () => {
    const { engine, runs } = removeEngine(true)
    expect((await removeWorktree(engine, '/wt', '/main', new Set(), true)).removed).toBe(true)
    const detached = runs.find(a => a[0] === 'sh' && a.join(' ').includes('setsid'))?.join(' ') ?? ''
    expect(detached).toContain('orca worktree rm --worktree "path:$WORKTREE" --run-hooks --json | grep -Eq')
    expect(detached).toContain('&& docker compose -p "$PROJECT" down')
    expect(detached).toEndWith('WORKTREE=/wt PROJECT=app-wt')
    expect(runs.some(a => a[0] === 'docker' && a.includes('down'))).toBe(false)
  })

  test('Orca がまだ終わりを記録していない automation の回のワークツリーは、他の会話からは畳まない', async () => {
    const { engine, runs } = removeEngine(true, 'dispatched')
    expect((await removeWorktree(engine, '/wt', '/main')).removed).toBe(false)
    expect(runs.some(a => a.includes('rm'))).toBe(false)
  })

  test('mod が畳めなかったワークツリーは down しない', async () => {
    const { engine, runs, deleted } = removeEngine(false)
    expect((await removeWorktree(engine, '/wt', '/main')).removed).toBe(false)
    expect(deleted).toEqual([])
    expect(downs(runs)).toEqual([])
  })

  test('消すワークツリーの絶対パスだけを読む', () => {
    expect(removedWorktrees('orca worktree rm --worktree path:/wt --run-hooks --json')).toEqual(['/wt'])
    expect(removedWorktrees('orca worktree rm --worktree=path:/wt2 --run-hooks')).toEqual(['/wt2'])
    expect(removedWorktrees('git -C /main worktree remove --force /wt && echo done')).toEqual(['/wt'])
    expect(removedWorktrees('orca worktree rm --worktree active --run-hooks')).toEqual([])
    expect(removedWorktrees('git worktree remove ../wt')).toEqual([])
    expect(removedWorktrees('git worktree list')).toEqual([])
    expect(removedWorktrees('echo "orca worktree rm --worktree path:/wt"')).toEqual([])
    expect(removedWorktrees('docker compose up -d')).toEqual([])
  })
})
