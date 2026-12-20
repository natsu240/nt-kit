import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { PanelAnswer, PanelLink, SessionView } from './protocol'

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
      { kind: 'app', target: 'http://localhost:8001' },
      { kind: 'pr', label: '#2', title: '帯を直す', target: 'https://github.com/o/r/pull/2' },
      { kind: 'issue', label: '#1', target: 'https://github.com/o/r/issues/1' } as unknown as PanelLink,
    ],
  },
}

const answer: PanelAnswer = {
  limits: { fiveHour: { percent: 75, projected: 120, resetsAt: Date.now() + 49 * 60_000 }, sevenDay: { percent: 18, projected: 55, resetsAt: Date.now() + 4 * 86_400_000 } },
  sessions: [session, { ...session, sessionId: 's2', title: 'レビュー' }],
}

/** 利用枠の節が閉じていれば、見出しを押して開く。 */
async function openLimits(view: Awaited<ReturnType<typeof mount>>, title: string): Promise<void> {
  if (view.find({ type: 'Button', text: title })?.props.icon === 'expand') await view.press({ type: 'Button', text: title })
}

test('Claude の利用枠を一番上に1回だけ出し、セッションをカードで並べる', async () => {
  const host = mockHost({ requests: { 'panel.get': () => answer } })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: 'Claude の利用枠' }))
  await openLimits(view, 'Claude の利用枠')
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

test('ボタンは PR とローカルだけを出し、押すとブラウザで開く', async () => {
  const host = mockHost({
    requests: { 'panel.get': () => ({ ...answer, sessions: [session] }) },
    results: { 'shell.openExternal': { opened: true } },
  })
  const view = await mount(panel, { host })
  assert.equal(view.find({ text: /Issue/ }), null)
  await view.press({ text: 'ローカル' })
  await view.press({ text: 'PR #2' })
  const opened = host.calls.filter(c => c.method === 'shell.openExternal').map(c => c.params)
  assert.deepEqual(opened, [{ url: 'http://localhost:8001' }, { url: 'https://github.com/o/r/pull/2' }])
  assert.deepEqual(view.errors, [])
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

const withChildren: PanelAnswer = {
  sessions: [session],
  children: [
    {
      workspaceId: 'ws-3',
      name: 'child-a',
      state: 'permission',
      pr: { kind: 'pr', label: '#9', target: 'https://github.com/o/r/pull/9' },
      contextPercent: 42.31,
      sessions: [{ ...session, sessionId: 'child-s1', workspaceId: 'ws-3', title: '子の実装' }],
    },
    { workspaceId: 'ws-4', name: 'child-b', state: 'working', sessions: [] },
  ],
}

test('子ワークツリーを見出しの下に状態・PR・コンテキストで並べ、子のセッションのカードは閉じて出す', async () => {
  const host = mockHost({ requests: { 'panel.get': () => withChildren } })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: '子ワークツリー 2件' }))
  assert.ok(view.find({ text: 'child-a' }))
  assert.ok(view.find({ text: '許可待ち' }))
  assert.ok(view.find({ text: '作業中' }))
  assert.ok(view.find({ text: 'PR #9' }))
  assert.ok(view.find({ text: '42.3%' }))
  assert.equal(view.find({ text: '子の実装' }), null)
  assert.ok(view.find({ type: 'Button', text: 'セッション 1件' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test('子のセッションのカードは押すと開き、もう一度押すと閉じる', async () => {
  const host = mockHost({ requests: { 'panel.get': () => withChildren } })
  const view = await mount(panel, { host })
  await view.press({ type: 'Button', text: 'セッション 1件' })
  assert.ok(view.find({ text: '子の実装' }))
  await view.press({ type: 'Button', text: 'セッション 1件' })
  assert.equal(view.find({ text: '子の実装' }), null)
  await view.unmount()
})

test('子ワークツリーの名前を押すと worker に切り替えさせる', async () => {
  const host = mockHost({ requests: { 'panel.get': () => withChildren, 'workspace.open': () => ({ opened: true }) } })
  const view = await mount(panel, { host })
  await view.press({ text: 'child-a' })
  const requested = host.calls.filter(c => c.method === 'plugin.request').map(c => c.params as { name: string; input?: unknown })
  assert.ok(requested.some(p => p.name === 'workspace.open' && JSON.stringify(p.input) === JSON.stringify({ workspaceId: 'ws-3' })))
  await view.unmount()
})

test('agy の利用枠を Claude の利用枠と別の見出しで出し、無ければ見出しも出さない', async () => {
  const withAgy: PanelAnswer = { ...answer, agy: [{ label: '7日', limit: { percent: 0.83, resetsAt: Date.now() + 6 * 86_400_000 } }] }
  const host = mockHost({ requests: { 'panel.get': () => withAgy } })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: 'Antigravity の利用枠' }))
  await openLimits(view, 'Antigravity の利用枠')
  assert.ok(view.find({ text: '7日' }))
  assert.ok(view.find({ text: '1%' }))
  assert.ok(view.find({ text: /^リセット \d+\/\d\d\(.\) \d\d:\d\d$/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.post('panel.changed', answer)
  assert.equal(view.find({ text: 'Antigravity の利用枠' }), null)
  await view.unmount()
})

test('Antigravity チャットのカードに Gemini の印とフォルダ名を付け、ボタン・バージョン・ミスの回数・切れるまでの時間を出さない', async () => {
  const agy: SessionView = {
    sessionId: 'agy-1',
    agent: 'antigravity',
    cwd: '/w/agy-wt',
    workspaceId: 'ws-1',
    orcaSessionId: 'agy-1',
    startedAt: Date.now() - 30_000,
    updatedAt: Date.now(),
    title: 'General Inquiry',
    panel: { context: { percent: 1.234, tokens: 12345, window: 1_000_000 }, cache: { hitRatio: 0.6 }, links: [] },
  }
  const host = mockHost({ requests: { 'panel.get': () => ({ sessions: [session, agy] }) } })
  const view = await mount(panel, { host })
  assert.equal(view.findAll({ text: 'Gemini' }).length, 1)
  assert.ok(view.find({ text: 'General Inquiry' }))
  assert.ok(view.find({ text: 'agy-wt' }))
  assert.ok(view.find({ text: '12,345 / 100万' }))
  assert.ok(view.find({ text: '1.2%' }))
  assert.ok(view.find({ text: 'ヒット 60%' }))
  assert.equal(view.findAll({ text: /^ミス/ }).length, 1)
  assert.equal(view.findAll({ text: /^切れるまで/ }).length, 1)
  assert.equal(view.findAll({ text: 'ローカル' }).length, 1)
  assert.equal(view.findAll({ text: /^v2/ }).length, 1)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test('利用枠の節は既定で閉じて使用率だけを見出しの横に出し、見出しを押すと開き、もう一度押すと閉じる', async () => {
  const withAgy: PanelAnswer = { ...answer, agy: [{ label: '7日', limit: { percent: 0.83, resetsAt: Date.now() + 6 * 86_400_000 } }] }
  const host = mockHost({ requests: { 'panel.get': () => withAgy } })
  const view = await mount(panel, { host })
  assert.ok(view.find({ type: 'Text', text: '5時間 75%・7日 18%' }))
  assert.ok(view.find({ type: 'Text', text: '7日 1%' }))
  assert.equal(view.find({ text: '見込み 120%' }), null)
  assert.equal(view.find({ text: /^リセット/ }), null)
  await view.press({ type: 'Button', text: 'Claude の利用枠' })
  assert.ok(view.find({ text: '見込み 120%' }))
  assert.equal(view.find({ type: 'Text', text: '5時間 75%・7日 18%' }), null)
  assert.ok(view.find({ type: 'Text', text: '7日 1%' }))
  await view.press({ type: 'Button', text: 'Antigravity の利用枠' })
  assert.ok(view.find({ text: /^リセット \d+\/\d\d\(.\) \d\d:\d\d$/ }))
  assert.equal(view.find({ type: 'Text', text: '7日 1%' }), null)
  await view.press({ type: 'Button', text: 'Claude の利用枠' })
  assert.ok(view.find({ type: 'Text', text: '5時間 75%・7日 18%' }))
  assert.equal(view.find({ text: '見込み 120%' }), null)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test('Antigravity チャットでキャッシュヒット率が取れないときはキャッシュの行を出さず、Claude Code ではまだ応答なしと出す', async () => {
  const { cacheExpiresAt: _, ...baseSession } = session
  const claudeNoCache: SessionView = {
    ...baseSession,
    sessionId: 'c-no-cache',
    panel: { context: { percent: 1, tokens: 1000, window: 200_000 }, links: [] },
  }
  const agyNoCache: SessionView = {
    sessionId: 'agy-no-cache',
    agent: 'antigravity',
    cwd: '/w/agy-wt',
    workspaceId: 'ws-1',
    orcaSessionId: 'agy-no-cache',
    startedAt: Date.now() - 30_000,
    updatedAt: Date.now(),
    title: 'No Cache',
    panel: { context: { percent: 2, tokens: 20_000, window: 1_000_000 }, links: [] },
  }
  const host = mockHost({ requests: { 'panel.get': () => ({ sessions: [claudeNoCache, agyNoCache] }) } })
  const view = await mount(panel, { host })
  assert.equal(view.findAll({ text: 'キャッシュ' }).length, 1)
  assert.equal(view.findAll({ text: 'まだ応答なし' }).length, 1)
  assert.equal(view.find({ text: /ヒット/ }), null)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})
