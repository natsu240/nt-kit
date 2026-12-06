import type { On } from 'claude-code'
import { describe, expect, test, type Engine } from 'claude-code/testing'
import { ran, stubEngine } from '../testing'

type Seen = { edits: { argv: readonly string[]; stdin: string; repo?: string }[]; ran: string[] }
type IssueAnswer = { url?: string; author?: string }

/** gh issue view は url・author の Issue（本文は「元の本文」）を返し、自分は me にする。gh issue edit に渡した引数・標準入力・GH_REPO と、そのまま実行した Bash を記録する。 */
function issueEngine(on: On, { url = 'https://github.com/o/r/issues/7', author = 'me' }: IssueAnswer = {}): Seen {
  stubEngine(on)
  const seen: Seen = { edits: [], ran: [] }
  on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('fs.stat', () => ({ deny: 'ENOENT' }))
  on('fs.read', ($, e) => (e.path === '/t/a.md' ? { value: '- ファイルを調べた\n\n![説明](x.png)' } : { deny: 'ENOENT' }))
  on('process.run', ($, e) => {
    const args = e.argv.join(' ')
    if (args.startsWith('gh issue view')) return ran(JSON.stringify({ body: '元の本文', url, author: { login: author } }))
    if (args === 'gh api user --jq .login') return ran('me\n')
    if (args.startsWith('gh issue edit')) {
      seen.edits.push({ argv: e.argv, stdin: e.init?.stdin ?? '', ...(e.init?.env?.GH_REPO === undefined ? {} : { repo: e.init.env.GH_REPO }) })
      return ran('')
    }
    return ran('', 1)
  })
  on('tool.call', ($, e) => {
    seen.ran.push(String((e as { command?: unknown }).command ?? ''))
    return { result: { stdout: '', stderr: '', interrupted: false } } as never
  })
  return seen
}

const bash = ($: Engine, command: string) => $.tool.call({ tool: 'Bash', command } as never)

describe('自分の Issue へのメンションの無いコメント', () => {
  test('投稿せず、description の末尾に足す', async ($, on) => {
    const seen = issueEngine(on)
    const result = await bash($, `gh issue comment 7 --body '調査結果'`)
    expect(JSON.stringify(result.result)).toContain('description の末尾')
    expect(seen.ran).toEqual([])
    expect(seen.edits[0]?.stdin).toContain('元の本文\n\n## 追記（')
    expect(seen.edits[0]?.stdin).toContain('調査結果')
  })

  test('--body-file の本文は句点を補って足し、--attach は追記に付け、-R は GH_REPO で渡す', async ($, on) => {
    const seen = issueEngine(on)
    await bash($, `gh issue comment 7 -R o/r --body-file /t/a.md --attach 'x.png#説明'`)
    expect(seen.ran).toEqual([])
    expect(seen.edits[0]?.stdin).toContain('- ファイルを調べた。')
    expect(seen.edits[0]?.argv).toEqual(['gh', 'issue', 'edit', '7', '--body-file', '-', '--attach', 'x.png#説明'])
    expect(seen.edits[0]?.repo).toBe('o/r')
  })

  test('本文を読めない形は、ファイルに書いて単独で打ち直すよう止める', async ($, on) => {
    const seen = issueEngine(on)
    for (const command of [`gh issue comment 7 --body "$(cat a.md)"`, "gh issue comment 7 --body-file - <<'EOF'\nx\nEOF", 'gh issue comment 7 --body x && gh issue close 7']) {
      expect([command, (await bash($, command)).deny]).toEqual([command, expect.stringContaining('--body-file <パス>')])
    }
    expect(seen.ran).toEqual([])
    expect(seen.edits).toEqual([])
  })
})

describe('Issue を閉じるときのコメント', () => {
  test('--comment・-c 付きの close は止めて、外して打ち直すよう返す', async ($, on) => {
    const seen = issueEngine(on)
    for (const command of ['gh issue close 7 --comment "対応しました"', 'gh issue close 7 -c x']) {
      expect([command, (await bash($, command)).deny]).toEqual([command, expect.stringContaining('--comment / -c を外して')])
    }

    expect(seen.ran).toEqual([])
    expect(seen.edits).toEqual([])
  })

  test('コメントの無い close・PR の close はそのまま実行する', async ($, on) => {
    const seen = issueEngine(on)
    const commands = ['gh issue close 7', 'gh issue close 7 -r "not planned"', 'gh pr close 7 --comment x']
    for (const command of commands) await bash($, command)
    expect(seen.ran).toEqual(commands)
  })
})

describe('そのまま投稿するコメント', () => {
  test('メンションのあるコメント・既存のコメントの編集はそのまま実行する', async ($, on) => {
    const seen = issueEngine(on)
    const commands = [`gh issue comment 7 --body '@alice 確認お願いします'`, 'gh issue comment 7 --edit-last --body x']
    for (const command of commands) await bash($, command)
    expect(seen.edits).toEqual([])
    expect(seen.ran).toEqual(commands)
  })

  test('番号が PR ならそのまま実行する', async ($, on) => {
    const seen = issueEngine(on, { url: 'https://github.com/o/r/pull/7' })
    await bash($, 'gh issue comment 7 --body x')
    expect(seen.edits).toEqual([])
    expect(seen.ran).toEqual(['gh issue comment 7 --body x'])
  })

  test('他人が書いた Issue ならそのまま実行する', async ($, on) => {
    const seen = issueEngine(on, { author: 'someone' })
    await bash($, 'gh issue comment 7 --body x')
    expect(seen.edits).toEqual([])
    expect(seen.ran).toEqual(['gh issue comment 7 --body x'])
  })
})
