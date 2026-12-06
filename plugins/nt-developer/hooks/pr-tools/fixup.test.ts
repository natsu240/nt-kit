import type { On } from 'claude-code'
import { describe, expect, test, type Engine } from 'claude-code/testing'
import { memoryFs, ran, stubEngine } from '../testing'

type Repo = { head: string; pushed?: boolean; merges?: boolean; later?: string }

/** target は aaa。git の答えを repo で決め、走った git の引数を返す。 */
function stubGit(on: On, repo: Repo): string[] {
  stubEngine(on)
  memoryFs(on, new Map())
  const runs: string[] = []
  on('session.cwd', () => ({ value: '/repo' }))
  on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
  on('agent.list', () => ({ value: [] as never }))
  on('process.run', ($, e) => {
    const argv = e.argv.join(' ')
    runs.push(argv)
    if (argv.includes('--show-toplevel') || argv.includes('--git-dir')) return ran('/repo\n')
    if (argv.includes('rev-parse --verify')) return ran('aaa\n')
    if (argv.includes('rev-parse HEAD')) return ran(`${repo.head}\n`)
    if (argv.includes('branch -r --contains')) return ran(repo.pushed ? 'origin/x\n' : '')
    if (argv.includes('rev-list --merges')) return ran(repo.merges ? 'mmm\n' : '')
    if (argv.includes('diff --name-only')) return ran(repo.later ?? '')

    return ran()
  })
  on('tool.call', { tool: 'Skill' }, () => ({ result: '' }) as never)

  return runs
}

async function fixup($: Engine, paths: string[] = ['a.ts']): Promise<string> {
  await $.tool.call({ tool: 'Skill', skill: 'commit' } as never)
  return String((await $.tool.call({ tool: 'mcp__nt-developer__commit_fixup', target: 'aaa', paths } as never)).result)
}

describe('直しを元のコミットに入れる', () => {
  test('直す先が HEAD なら amend する', async ($, on) => {
    const runs = stubGit(on, { head: 'aaa' })
    expect(await fixup($)).toContain('HEAD')
    expect(runs.some(r => r.endsWith('commit --amend --no-edit'))).toBe(true)
    expect(runs.some(r => r.includes('rebase'))).toBe(false)
  })

  test('それより前なら fixup のコミットを作って畳む', async ($, on) => {
    const runs = stubGit(on, { head: 'bbb' })
    expect(await fixup($)).toContain('aaa へ入れた')
    expect(runs.some(r => r.endsWith('commit --fixup=aaa'))).toBe(true)
    expect(runs.some(r => r.endsWith('rebase -i --autostash --autosquash aaa~1'))).toBe(true)
  })

  test('push 済みなら何もせず止める', async ($, on) => {
    const runs = stubGit(on, { head: 'bbb', pushed: true })
    expect(await fixup($)).toContain('push 済み')
    expect(runs.some(r => / commit /.test(` ${r} `) && !r.includes('rev-parse'))).toBe(false)
  })

  test('間にマージコミットがあれば止める', async ($, on) => {
    stubGit(on, { head: 'bbb', merges: true })
    expect(await fixup($)).toContain('マージコミット')
  })

  test('後のコミットも同じファイルを触っていれば止め、別のファイルなら止めない', async ($, on) => {
    stubGit(on, { head: 'bbb', later: 'a.ts\n' })
    expect(await fixup($)).toContain('後のコミットも触っている: a.ts')
    expect(await fixup($, ['b.ts'])).toContain('aaa へ入れた')
  })
})
