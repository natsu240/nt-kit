import type { EngineInterface, On } from 'claude-code'
import { describe, expect, test } from 'claude-code/testing'
import { memoryFs, ran, stubEngine } from '../testing'
import { nextStatus, type IssueStatus } from './issue-status'

const STATUSES: IssueStatus[] = [
  { id: 'B', name: 'Backlog', category: { key: 'backlog' } },
  { id: 'T', name: 'Todo', category: { key: 'planned' } },
  { id: 'P', name: 'In progress', category: { key: 'started' } },
  { id: 'R', name: 'In review', category: { key: 'started' } },
  { id: 'D', name: 'Done', category: { key: 'completed' } },
]

/** Issue #1 の計画として gh に答え、状態の一覧と今の状態を返し、setIssueStatus に渡した状態の ID を積む。 */
function stubStatus(on: On, statuses: IssueStatus[], current: string | null, gitDir = '/main/.git/worktrees/w'): string[] {
  stubEngine(on)
  on('session.cwd', () => ({ value: '/repo' }))
  on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
  on('clock.now', () => ({ value: Date.UTC(2026, 10, 25, 3) }))
  on('agent.list', () => ({ value: [] as never }))
  on('tool.call', () => ({ result: '' }) as never)
  memoryFs(on, new Map([['/repo/claude.local.json', '{}']]))
  const sets: string[] = []
  on('process.run', ($, e) => {
    const argv = e.argv.join(' ')
    if (argv.includes('--show-toplevel')) return ran('/repo\n')
    if (argv.includes('--git-common-dir')) return ran('/main/.git\n')
    if (argv.includes('--git-dir')) return ran(`${gitDir}\n`)
    if (argv.includes('symbolic-ref')) return ran('issue-1\n')
    if (argv.includes('remote get-url')) return ran('git@github.com:o/r.git\n')
    if (argv.includes('issue view 1')) return ran('要約\n\n### 決めたこと\n\n| a | b |\n|---|---|\n| c | d |\n\n確認テスト: 合格\n\n計画書レビュー: 合格\n')
    if (argv.includes('issue edit 1')) return ran()
    if (argv.includes('setIssueStatus')) {
      sets.push(e.argv.find(a => a.startsWith('status='))?.slice('status='.length) ?? '')
      return ran('{}')
    }
    if (argv.includes('planningStatuses')) return ran(JSON.stringify({ data: { repository: { planningStatuses: { nodes: statuses }, issue: { id: 'I', status: current === null ? null : { id: current } } } } }))
    return ran('', 1)
  })
  return sets
}

async function writePlanBody($: { tool: Pick<EngineInterface['tool'], 'call'> }): Promise<string> {
  return String((await $.tool.call({ tool: 'mcp__nt-developer__plan_update', target: 1, body: '要約\n\n## ゴール\n\nx\n' } as never)).result)
}

describe('Issue の状態を進める', () => {
  test('Backlog の Issue に計画を書いたら setIssueStatus を1回呼んで Todo にする', async ($, on) => {
    const sets = stubStatus(on, STATUSES, 'B')
    expect(await writePlanBody($)).toContain('Issue の状態を Todo にした')
    expect(sets).toEqual(['T'])
  })

  test('In review の Issue に計画を書き直しても Todo へ戻さない', async ($, on) => {
    const sets = stubStatus(on, STATUSES, 'R')
    expect(await writePlanBody($)).not.toContain('Issue の状態を')
    expect(sets).toEqual([])
  })

  test('状態の一覧が空なら何もしない', async ($, on) => {
    const sets = stubStatus(on, [], null)
    expect(await writePlanBody($)).not.toContain('Issue の状態を')
    expect(sets).toEqual([])
  })

  test('ワークツリーで implement を起動したら setIssueStatus を1回呼んで In progress にする', async ($, on) => {
    const sets = stubStatus(on, STATUSES, 'T')
    await $.tool.call({ tool: 'Skill', skill: 'implement' } as never)
    expect(sets).toEqual(['P'])
  })

  test('本体のチェックアウトで implement を起動しても状態を変えない', async ($, on) => {
    const sets = stubStatus(on, STATUSES, 'T', '/main/.git')
    await $.tool.call({ tool: 'Skill', skill: 'implement' } as never)
    expect(sets).toEqual([])
  })

  test('段階ごとの進め先と、閉じた状態・started が1つのときの扱い', () => {
    expect(nextStatus(STATUSES, 'T', 'started')?.name).toBe('In progress')
    expect(nextStatus(STATUSES, 'P', 'review')?.name).toBe('In review')
    expect(nextStatus(STATUSES, undefined, 'planned')?.name).toBe('Todo')
    expect(nextStatus(STATUSES, 'D', 'review')).toBeUndefined()
    expect(nextStatus(STATUSES.filter(s => s.id !== 'R'), 'P', 'review')).toBeUndefined()
  })
})
