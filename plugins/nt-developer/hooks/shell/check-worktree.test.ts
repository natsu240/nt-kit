import type { On } from 'claude-code'
import { describe, expect, test, type Engine } from 'claude-code/testing'
import { rewriteBashCommand } from '../guard-bash/rewrite'
import { ran, stubRepo } from '../testing'

const CHECK = '/w/check-1'

/** 使い捨てのワークツリーの状態。head は今の HEAD、status は git status --porcelain の出力、removable は orca worktree rm が成功するか。 */
type World = { head: string; status: string; removable: boolean; main: boolean; orca: string[]; bash: string[] }

/** /repo のワークツリー（main なら本体）から Bash を打つ会話として、git・orca・Bash の実行に答える。 */
function checkEngine(on: On, world: World) {
  stubRepo(on, {
    files: { [`${CHECK}/.git`]: '' },
    answer: argv => {
      const line = argv.join(' ')
      if (line.includes('orca worktree show')) return ran(JSON.stringify({ ok: true, result: { worktree: { path: CHECK, isMainWorktree: false } } }))
      if (line.includes('orca worktree rm')) {
        world.orca.push(line)
        return ran(JSON.stringify({ ok: world.removable }))
      }
      if (line.includes('rev-parse HEAD')) return ran(`${world.head}\n`)
      if (line.includes('status --porcelain')) return ran(world.status)
      if (world.main && line.includes('--git-dir')) return ran('/repo/.git\n')

      return undefined
    },
  })
  on('tool.call', ($, e) => {
    world.bash.push(String((e as { command?: unknown }).command ?? ''))
    return { result: { stdout: '{"ok":true}', stderr: '', interrupted: false } } as never
  })
  on('turn.complete', () => ({ text: '' }))
}

const world = (over: Partial<World> = {}): World => ({ head: 'abc', status: '', removable: true, main: false, orca: [], bash: [], ...over })
const bash = ($: Engine, command: string) => $.tool.call({ tool: 'Bash', command } as never)
const endTurn = ($: Engine) => $.turn.complete({ answer: '', reason: 'answer' } as never)

describe('claude -p の使い捨てのワークツリーへの書き換え', () => {
  const launch = { name: () => 'check-t', parent: '/repo' }

  test('プロンプトを引数で渡す claude -p を、今のワークツリーを親にした使い捨てのワークツリーの作成にする', () => {
    expect(rewriteBashCommand("claude -p 'hello'", launch).command).toBe("orca worktree create --name check-t --agent claude --surface chat --prompt 'hello' --parent-worktree 'path:/repo' --json")
    expect(rewriteBashCommand('cd /x && claude --print "a b" ; ls', launch).command).toBe("cd /x && orca worktree create --name check-t --agent claude --surface chat --prompt \"a b\" --parent-worktree 'path:/repo' --json ; ls")
    expect(rewriteBashCommand('claude "a \\"b\\"" -p', { name: () => 'check-t' }).command).toBe('orca worktree create --name check-t --agent claude --surface chat --prompt "a \\"b\\"" --json')
  })

  test('プロンプトを取り出せない形・止めるフラグ付き・文字列の中は書き換えない', () => {
    for (const command of [
      "cat a.md | claude -p 'hello'",
      'claude -p < prompt.txt',
      "claude -p <<'EOF'\nhello\nEOF",
      "claude -p 'hello' > out.txt",
      "claude -p --model opus 'hello'",
      "claude -p --debug 'hello'",
      'claude -p',
      "echo 'claude -p hello'",
      'claude mcp list',
    ]) {
      expect(rewriteBashCommand(command, launch)).toEqual({ command, fixes: [] })
    }
  })

  test('起動したら、同じターンのうちに読むこととターンの終わりに消えることを知らせる', async ($, on) => {
    const w = world()
    checkEngine(on, w)
    const result = await bash($, "claude -p 'hello'")
    expect(w.bash.at(-1)).toMatch(/^orca worktree create --name check-[a-z0-9]+ --agent claude --surface chat --prompt 'hello' --parent-worktree 'path:\/repo' --json$/)
    expect(JSON.stringify(result)).toContain('同じターンのうちに読め')
    expect(JSON.stringify(result)).toContain('ターンが終われば、このワークツリーはチャットごと消える')
  })
})

describe('ターンの終わりに使い捨てのワークツリーを畳む', () => {
  test('変更もコミットも無ければ、ブランチごと畳み、2回目は畳まない', async ($, on) => {
    const w = world()
    checkEngine(on, w)
    await bash($, "claude -p 'hello'")
    await endTurn($)
    expect(w.orca).toHaveLength(1)
    expect(w.orca[0]).toContain(`orca worktree rm --worktree path:${CHECK} --delete-branch --run-hooks --json`)
    await endTurn($)
    expect(w.orca).toHaveLength(1)
  })

  test('未コミットの変更があれば畳まない', async ($, on) => {
    const w = world()
    checkEngine(on, w)
    await bash($, "claude -p 'hello'")
    w.status = ' M a.ts\n'
    await endTurn($)
    expect(w.orca).toHaveLength(0)
  })

  test('作った後のコミットがあれば畳まない', async ($, on) => {
    const w = world()
    checkEngine(on, w)
    await bash($, "claude -p 'hello'")
    w.head = 'def'
    await endTurn($)
    expect(w.orca).toHaveLength(0)
  })

  test('畳めなければ次のターンの終わりにまた試す', async ($, on) => {
    const w = world({ removable: false })
    checkEngine(on, w)
    await bash($, "claude -p 'hello'")
    await endTurn($)
    w.removable = true
    await endTurn($)
    expect(w.orca).toHaveLength(2)
    await endTurn($)
    expect(w.orca).toHaveLength(2)
  })

  test('claude -p を書き換えていなければ何も畳まない', async ($, on) => {
    const w = world()
    checkEngine(on, w)
    await bash($, 'ls')
    await endTurn($)
    expect(w.orca).toHaveLength(0)
  })
})

describe('残るワークスペースへの orca agent launch', () => {
  test('本体のチェックアウトにチャットを立てる launch は止め、claude -p を案内する', async ($, on) => {
    checkEngine(on, world({ main: true }))
    for (const command of ['orca agent launch --agent claude --surface chat --prompt hi --json', 'orca agent launch --agent claude --worktree path:/repo --prompt hi', 'cd /repo && orca agent launch --agent claude --worktree=path:/repo']) {
      const r = await bash($, command)
      expect([command, r.deny]).toEqual([command, expect.stringContaining('claude -p')])
    }
  })

  test('作業中のワークツリーへの launch は止めない', async ($, on) => {
    checkEngine(on, world())
    expect((await bash($, 'orca agent launch --agent claude --surface chat --prompt hi --json')).deny).toBeUndefined()
  })

  test('本体でも、端末での起動・help・文字列の中は止めない', async ($, on) => {
    checkEngine(on, world({ main: true }))
    for (const command of ['orca agent launch --agent claude --surface terminal --prompt hi', 'orca agent launch --help', "echo 'orca agent launch --agent claude'"]) {
      expect([command, (await bash($, command)).deny]).toEqual([command, undefined])
    }
  })
})
