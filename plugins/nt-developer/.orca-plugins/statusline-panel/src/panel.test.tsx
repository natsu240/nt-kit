import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { PanelAnswer, SessionView } from './protocol'

const session: SessionView = {
  sessionId: 's1',
  cwd: '/w/wt-1',
  branch: 'issue-1',
  workspaceId: 'ws-1',
  startedAt: Date.now() - 60_000,
  updatedAt: Date.now(),
  cacheExpiresAt: Date.now() + 30 * 60_000,
  title: '実装',
  panel: {
    version: '2.1.302',
    latestVersion: '2.1.302',
    context: { percent: 91, tokens: 182000, window: 200000 },
    cache: { hitRatio: 0.967, misses: 1 },
    links: [
      { kind: 'plan', target: '/w/issue-1/plan.md' },
      { kind: 'issue', label: '#1', title: '帯を直す', target: 'https://github.com/o/r/issues/1' },
      { kind: 'linear', label: 'ABC-1' },
    ],
  },
}

const answer: PanelAnswer = {
  limits: { fiveHour: { percent: 75, projected: 120, resetsAt: Date.now() + 49 * 60_000 }, sevenDay: { percent: 18, projected: 55, resetsAt: Date.now() + 4 * 86_400_000 } },
  sessions: [session, { ...session, sessionId: 's2', title: 'レビュー' }],
}

test('利用枠を一番上に1回だけ出し、セッションをカードで並べる', async () => {
  const host = mockHost({ requests: { 'panel.get': () => answer } })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: '利用枠' }))
  assert.ok(view.find({ text: '5時間' }))
  assert.ok(view.find({ text: '見込み 120%' }))
  assert.ok(view.find({ text: /^リセット \d\d:\d\d$/ }))
  assert.ok(view.find({ text: /^あと 4[89]分$/ }))
  assert.ok(view.find({ text: /^切れるまで (29|30)分$/ }))
  assert.ok(view.find({ text: 'セッション 2件' }))
  assert.ok(view.find({ text: '実装' }))
  assert.ok(view.find({ text: 'レビュー' }))
  assert.ok(view.find({ text: 'v2.1.302（最新）' }))
  assert.ok(view.find({ text: 'wt-1' }))
  assert.equal(view.find({ text: 'issue-1' }), null)
  assert.equal(view.find({ text: /開始|effort|Opus/ }), null)
  assert.ok(view.find({ text: 'ヒット 96.7%' }))
  assert.ok(view.find({ text: 'ミス 1 回' }))
  assert.ok(view.find({ text: '182,000 / 20万' }))
  const title = view.find({ type: 'Text', text: '実装' })
  assert.equal(title?.props.size, 'sm')
  assert.equal(title?.props.truncate, true)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test('Issue は押すとブラウザで開き、計画書は worker に開かせる', async () => {
  const host = mockHost({
    requests: { 'panel.get': () => ({ ...answer, sessions: [session] }), 'plan.open': () => ({ opened: true }) },
    results: { 'shell.openExternal': { opened: true } },
  })
  const view = await mount(panel, { host })
  await view.press({ text: 'Issue #1' })
  await view.press({ text: '計画書' })
  const opened = host.calls.filter(c => c.method === 'shell.openExternal').map(c => c.params)
  assert.deepEqual(opened, [{ url: 'https://github.com/o/r/issues/1' }])
  const requested = host.calls.filter(c => c.method === 'plugin.request').map(c => c.params)
  assert.ok(requested.some(p => (p as { name: string }).name === 'plan.open'))
  await view.unmount()
})

test('セッションが無ければそう出し、mod が書き直したら描き直す', async () => {
  const host = mockHost({ requests: { 'panel.get': () => ({ sessions: [] }) } })
  const view = await mount(panel, { host })
  assert.deepEqual(view.summary(), ['EmptyState "このワークスペースのセッションが無い"'])
  await view.post('panel.changed', answer)
  assert.ok(view.find({ text: '実装' }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('停止中のセッションにだけ停止中の印を付ける', async () => {
  const stopped = { ...answer, sessions: [{ ...session, stopped: true }, { ...session, sessionId: 's2', title: 'レビュー' }] }
  const host = mockHost({ requests: { 'panel.get': () => stopped } })
  const view = await mount(panel, { host })
  assert.equal(view.findAll({ text: '停止中' }).length, 1)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('キャッシュが切れていたら切れたと出す', async () => {
  const expired = { ...answer, sessions: [{ ...session, cacheExpiresAt: Date.now() - 1 }] }
  const host = mockHost({ requests: { 'panel.get': () => expired } })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: '切れた' }))
  await view.unmount()
})
