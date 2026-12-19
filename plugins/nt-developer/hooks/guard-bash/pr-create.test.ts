import type { On } from 'claude-code'
import { describe, expect, test, type Engine } from 'claude-code/testing'
import { parsePrCreate } from '../shell/pr-create-command'
import { memoryFs, ran, stubEngine } from '../testing'

const BODY = '## 概要\n\n- 直した\n\n## 設計の判断\n\nなし\n\n## 動作確認内容\n\n- 動かした\n\n## マージ後にやること\n\nなし\n\n## 対象チケット\n\nなし\n'

type Seen = { creates: string[]; bash: string[]; files: Map<string, string> }

/** origin が o/r・既定のブランチが main のリポジトリで、gh pr create は PR 7 を作る。gh pr create の引数・素通しした Bash・ファイルを記録する。 */
function prEngine(on: On): Seen {
  stubEngine(on)
    on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('clock.now', () => ({ value: 1 }))
  const seen: Seen = { creates: [], bash: [], files: new Map([['/repo/body.md', BODY]]) }
  memoryFs(on, seen.files)
  on('process.run', ($, e) => {
    const argv = e.argv.join(' ')
    if (argv.includes('--show-toplevel')) return ran('/repo\n')
    if (argv.includes('symbolic-ref')) return ran('feature\n')
    if (argv.includes('remote get-url origin')) return ran('git@github.com:o/r.git\n')
    if (argv.includes('api user')) return ran('me\n')
    if (argv.includes('defaultBranchRef')) return ran('main\n')
    if (argv.includes('pr create')) {
      seen.creates.push(argv)
      return ran('https://github.com/o/r/pull/7\n')
    }

    return ran('')
  })
  on('tool.call', ($, e) => {
    if (e.tool === 'Bash') seen.bash.push(String((e as { command?: unknown }).command ?? ''))
    return { result: { stdout: '', stderr: '', interrupted: false } } as never
  })

  return seen
}

const bash = ($: Engine, command: string) => $.tool.call({ tool: 'Bash', command } as never)

describe('gh pr create の引数', () => {
  test('写せる引数を読む', () => {
    expect(parsePrCreate(`gh pr create -t 'タイトル' -F body.md -B main -H feat -d -r a,b --reviewer=c -l x -a @me --attach 'p.png#説明'`)).toEqual({
      title: 'タイトル',
      bodyFile: 'body.md',
      base: 'main',
      head: 'feat',
      draft: true,
      reviewers: ['a', 'b', 'c'],
      labels: ['x'],
      assignees: ['@me'],
      attach: ['p.png#説明'],
    })
    expect(parsePrCreate('gh -R o/r pr create --title t --body x')).toMatchObject({ repo: 'o/r', title: 't', body: 'x' })
  })

  test('写せない形は理由を返す', () => {
    for (const command of [
      'gh pr create --fill',
      'gh pr create --title t --body-file -',
      `gh pr create --title t --body "$(cat <<'EOF'\nx\nEOF\n)"`,
      'git push && gh pr create --title t --body x',
      'gh pr create --title t --body x --web',
    ]) {
      expect([command, parsePrCreate(command)]).toEqual([command, { unsupported: expect.any(String) }])
    }
  })

  test('gh pr create でないもの・ヘルプ・本文の中の語は扱わない', () => {
    for (const command of ['gh pr edit 1 --title t', 'gh pr create --help', "git commit -m 'gh pr create'", 'gh pr view']) {
      expect([command, parsePrCreate(command)]).toEqual([command, undefined])
    }
  })
})

describe('Bash の gh pr create', () => {
  test('実行せず pr_create に置き換え、置き換えたことと作った PR を返す', async ($, on) => {
    const seen = prEngine(on)
    await $.tool.call({ tool: 'Skill', skill: 'pr' } as never)
    const result = await bash($, 'gh pr create --title t --body-file body.md --draft --label x')
    const out = result.result as { stdout: string; gitOperation?: unknown }
    expect(seen.bash).toEqual([])
    expect(seen.creates).toHaveLength(1)
    expect(seen.creates[0]).toMatch(/^gh pr create --base main --title t --body-file \/home\/u\/.claude\/state\/pr-create\/1.md --assignee @me --draft --label x$/)
    expect(out.stdout).toContain('mcp__nt-developer__pr_create に置き換えて実行した')
    expect(out.stdout).toContain('https://github.com/o/r/pull/7')
    expect(out.gitOperation).toEqual({ pr: { number: 7, url: 'https://github.com/o/r/pull/7', action: 'created' } })
    expect(seen.files.get('/home/u/.claude/state/pr-create/1.md')).toContain('- 直した。')
  })

  test('置き換えた後も本文の検査を当て、当たれば PR を作らない', async ($, on) => {
    const seen = prEngine(on)
    await $.tool.call({ tool: 'Skill', skill: 'pr' } as never)
    for (const [body, expected] of [
      [`${BODY}\nCloses #12`, 'Closes #12'],
      [`${BODY}\n- other/repo#3 を見た`, '他リポジトリ'],
    ] as const) {
      const result = await bash($, `gh pr create --title t --body '${body}' --draft`)
      expect(result.isError).toBe(true)
      expect((result.result as { stdout: string }).stdout).toContain(expected)
    }
    expect(seen.creates).toEqual([])
  })

  test('-R が今のリポジトリなら置き換える', async ($, on) => {
    const seen = prEngine(on)
    await $.tool.call({ tool: 'Skill', skill: 'pr' } as never)
    await bash($, `gh pr create -R O/R --title t --body '${BODY}' --draft`)
    expect(seen.creates).toHaveLength(1)
  })

  test('写せない形・別のリポジトリ・他人の担当者は実行せず、pr_create を使うよう止める', async ($, on) => {
    const seen = prEngine(on)
    for (const command of ['gh pr create --fill', 'gh pr create -R x/y --title t --body b', 'gh pr create --title t --body b -a someone', 'gh pr create --body b', 'gh pr create --title t --body-file missing.md']) {
      expect([command, (await bash($, command)).deny]).toEqual([command, expect.stringContaining('mcp__nt-developer__pr_create を直接呼べ')])
    }
    expect(seen.bash).toEqual([])
    expect(seen.creates).toEqual([])
  })

  test('ヘルプと gh pr edit は素通しする', async ($, on) => {
    const seen = prEngine(on)
    await $.tool.call({ tool: 'Skill', skill: 'pr' } as never)
    await bash($, 'gh pr create --help')
    expect(seen.bash).toEqual(['gh pr create --help'])
    expect(seen.creates).toEqual([])
  })
})
