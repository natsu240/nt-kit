import { defineCheck } from 'orca/testing'
import type { PanelAnswer, SessionView } from './protocol'

const now = Date.now()

const session = (sessionId: string, title: string, percent: number): SessionView => ({
  sessionId,
  cwd: '/w/issue-1',
  branch: 'issue-1',
  workspaceId: 'w1',
  startedAt: now - 3_600_000,
  updatedAt: now,
  cacheExpiresAt: now + 42 * 60_000,
  title,
  panel: {
    version: '2.1.302',
    latestVersion: '2.1.302',
    context: { percent, tokens: percent * 10_000, window: 1_000_000 },
    cache: { hitRatio: 0.9672, misses: 2 },
    links: [
      { kind: 'app', target: 'http://localhost:8001' },
      { kind: 'pr', label: '#1644', title: 'パネルを直す', target: 'https://github.com/o/r/pull/1644' },
    ],
  },
})

const answer: PanelAnswer = {
  limits: {
    fiveHour: { percent: 72, projected: 104, resetsAt: now + 83 * 60_000 },
    sevenDay: { percent: 38, projected: 81, resetsAt: now + 3 * 86_400_000 },
  },
  agy: [{ label: '7日', limit: { percent: 0.83, resetsAt: now + 6 * 86_400_000 } }],
  sessions: [
    session('s1', 'nt-kit Issue #1643 実装', 23.4),
    session('s2', 'nt-kit / issue-1', 91.2),
    session('s3', 'nt-kit Issue #1699 Orca の帯のパネルでセッションのカードを詰め、見出しを小さくする', 57.8),
    {
      sessionId: 'agy-1',
      agent: 'antigravity',
      cwd: '/w/issue-1',
      workspaceId: 'w1',
      orcaSessionId: 'agy-1',
      startedAt: now - 600_000,
      updatedAt: now,
      title: 'General Inquiry',
      panel: { context: { percent: 2.5, tokens: 25_000, window: 1_000_000 }, cache: { hitRatio: 0.6 }, links: [] },
    },
  ],
}

const context = { workspaceId: 'w1', branch: 'issue-0', displayName: 'issue-0', terminals: [] }

export default defineCheck({
  noSession: {
    results: { 'workspace.readContext': context, 'workspace.list': { workspaces: [], truncated: false } },
  },
  children: {
    results: { 'workspace.readContext': context, 'workspace.list': { workspaces: [], truncated: false } },
    requests: {
      'panel.get': () => ({
        ...answer,
        sessions: answer.sessions.slice(0, 1),
        children: [
          { workspaceId: 'w2', name: 'pr-sections-and-panel-session-with-a-very-long-name', state: 'working', pr: { kind: 'pr', label: '#1854', target: 'https://github.com/o/r/pull/1854' }, contextPercent: 34.5, sessions: [session('s4', 'パネルに子ワークツリーを出す', 34.5)] },
          { workspaceId: 'w3', name: 'ci-wait-pr-workflows', state: 'done', contextPercent: 81.2, sessions: [] },
        ],
      }),
    },
  },
  sessions: {
    results: { 'workspace.readContext': context, 'workspace.list': { workspaces: [], truncated: false } },
    requests: { 'panel.get': () => answer },
  },
})
