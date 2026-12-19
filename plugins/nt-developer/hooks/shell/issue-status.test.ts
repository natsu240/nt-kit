import { describe, expect, test } from 'claude-code/testing'
import { nextStatus, type IssueStatus } from './issue-status'

const STATUSES: IssueStatus[] = [
  { id: 'B', name: 'Backlog', category: { key: 'backlog' } },
  { id: 'T', name: 'Todo', category: { key: 'planned' } },
  { id: 'P', name: 'In progress', category: { key: 'started' } },
  { id: 'R', name: 'In review', category: { key: 'started' } },
  { id: 'D', name: 'Done', category: { key: 'completed' } },
]

describe('Issue の状態を進める', () => {
  test('段階ごとの進め先と、閉じた状態・started が1つのときの扱い', () => {
    expect(nextStatus(STATUSES, 'P', 'review')?.name).toBe('In review')
    expect(nextStatus(STATUSES, 'T', 'review')?.name).toBe('In review')
    expect(nextStatus(STATUSES, 'D', 'review')).toBeUndefined()
    expect(nextStatus(STATUSES.filter(s => s.id !== 'R'), 'P', 'review')).toBeUndefined()
  })
})
