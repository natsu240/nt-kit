import type { On } from 'claude-code'
import { describe, expect, mock, test } from 'claude-code/testing'
import { buildBand, linkItems } from './band'
import { clockTime, contextBar, displayModel, groupDigits, jpDuration, windowLabel } from './format'
import { panelLinks } from './panel-data'
import { advanceTrace, projectPercent, workdaySeconds } from './rate-limits'
import { addUsage } from './register'
import { firstLocalUrl, parseAppUrl } from './repo'
import { ran, stubEngine } from '../testing'

const empty = { read: 0, all: 0, responses: 0, misses: 0 }
const usage = (read: number, created = 0, input = 10) => ({
  input_tokens: input,
  output_tokens: 5,
  cache_read_input_tokens: read,
  cache_creation_input_tokens: created,
})
const at = (y: number, m: number, d: number, h = 0) => new Date(y, m - 1, d, h).getTime() / 1000

describe('キャッシュヒット率の合計', () => {
  test('読んだトークンと全体を足していく', () => {
    const totals = addUsage(addUsage(empty, usage(0, 90)), usage(90, 0))
    expect(totals).toEqual({ read: 90, all: 200, responses: 2, misses: 0 })
  })

  test('2回目以降でキャッシュから読めなかった応答をミスと数える', () => {
    const totals = addUsage(addUsage(addUsage(empty, usage(0, 90)), usage(90)), usage(0, 100))
    expect(totals.misses).toBe(1)
  })
})

describe('表示の整形', () => {
  test('モデルの ID を表示名の形にし、読めない ID はそのまま出す', () => {
    expect(displayModel('claude-opus-5-5')).toBe('Opus 5.5')
    expect(displayModel('claude-fable-5-1[1m]')).toBe('Fable 5.1')
    expect(displayModel('claude-sonnet-5')).toBe('Sonnet 5')
    expect(displayModel('gpt-x')).toBe('gpt-x')
  })

  test('使用率のバーを20セルの部分ブロックで描く', () => {
    expect(contextBar(0)).toBe('░'.repeat(20))
    expect(contextBar(13)).toBe('██▋' + '░'.repeat(17))
    expect(contextBar(120)).toBe('█'.repeat(20))
  })

  test('トークン数・上限・残り時間を読める形にする', () => {
    expect(groupDigits(129507)).toBe('129,507')
    expect(windowLabel(1_000_000)).toBe('100万')
    expect(windowLabel(200_001)).toBe('200001')
    expect(jpDuration(4 * 86400 + 15 * 3600 + 39 * 60 + 3)).toBe('4日15時間39分03秒')
    expect(jpDuration(49 * 60 + 3)).toBe('49分03秒')
    expect(jpDuration(-5)).toBe('0秒')
  })
})

describe('ブランチと .env', () => {
  test('APP_URL のクォートと CR を落とす', () => {
    expect(parseAppUrl('A=1\nAPP_URL="http://localhost:8001"\r\n')).toBe('http://localhost:8001')
    expect(parseAppUrl('APP_URL=')).toBeUndefined()
  })

  test('どの .env にも APP_URL が無ければ数字だけの VITE_PORT から localhost の URL を作る', () => {
    expect(firstLocalUrl(['API_PORT=18990\nVITE_PORT=16083\n'])).toBe('http://localhost:16083')
    expect(firstLocalUrl(['VITE_PORT=5173', 'APP_URL=http://localhost:8001'])).toBe('http://localhost:8001')
    expect(firstLocalUrl(['VITE_PORT=abc'])).toBeUndefined()
  })

  test('VITE_PORT と同じ .env に APP_HOST があれば https の APP_HOST の URL を作る', () => {
    expect(firstLocalUrl(['APP_HOST=a.local.example.jp\nVITE_PORT=65323\n'])).toBe('https://a.local.example.jp:65323')
    expect(firstLocalUrl(['APP_HOST=a.local.example.jp', 'VITE_PORT=65323'])).toBe('http://localhost:65323')
  })
})

describe('利用枠の見積もり', () => {
  test('経過が1分未満なら見積もらない', () => {
    expect(projectPercent(30, 59, 18000)).toBeUndefined()
    expect(projectPercent(30, 9000, 18000)).toBe(60)
  })

  test('休みの日の一覧が無ければ月〜金に当たる秒数だけを数える', () => {
    const fridayNoon = at(2026, 10, 16, 12)
    const mondayNoon = at(2026, 10, 19, 12)
    expect(workdaySeconds(fridayNoon, mondayNoon)).toBe(24 * 3600)
  })

  test('休みの日の一覧があれば、それに無い日を土日も含めて数える', () => {
    const fridayNoon = at(2026, 10, 16, 12)
    const mondayNoon = at(2026, 10, 19, 12)
    expect(workdaySeconds(fridayNoon, mondayNoon, new Set(['2026-10-16', '2026-10-18']))).toBe(36 * 3600)
  })

  test('Elasticsearch が使えない週は、増えた分をその時点の曜日の側へ積む', () => {
    const saturday = at(2026, 10, 17, 12)
    const first = advanceTrace(undefined, { reset: 1, now: saturday, percent: 10, elapsedWorkday: 3, elapsedTotal: 4 })
    expect(first).toMatchObject({ weekdayUsed: 7.5, weekendUsed: 2.5 })
    const next = advanceTrace(first, { reset: 1, now: saturday + 60, percent: 12, elapsedWorkday: 3, elapsedTotal: 4 })
    expect(next).toMatchObject({ weekdayUsed: 7.5, weekendUsed: 4.5 })
  })

  test('休みの日の一覧があれば、増えた分をその時点が休みの日かで積む', () => {
    const saturday = at(2026, 10, 17, 12)
    const first = advanceTrace(undefined, { reset: 1, now: saturday, percent: 10, elapsedWorkday: 3, elapsedTotal: 4 })
    const next = advanceTrace(first, { reset: 1, now: saturday + 60, percent: 12, elapsedWorkday: 3, elapsedTotal: 4, offDays: new Set(['2026-10-16']) })
    expect(next).toMatchObject({ weekdayUsed: 9.5, weekendUsed: 2.5 })
  })
})

describe('帯の組み立て', () => {
  const base = {
    now: 0,
    model: 'Opus 5.5',
    version: '2.1.302',
    latestVersion: '2.1.302',
    effort: 'medium',
    dir: 'issue-1136',
    branch: 'issue-1136',
    context: { percent: 13, tokens: 129507, window: 1_000_000 },
    links: {},
  }

  test('🤖 の行・バーとキャッシュ・5h と 7d の3つにまとめ、無い項目のまとまりは落とす', () => {
    const band = buildBand({
      ...base,
      cache: { hitRatio: 0.9672, misses: 0 },
      fiveHour: { percent: 30, resetsAt: 2943, projected: 36 },
    })
    expect(band).toHaveLength(3)
    expect(band[0]?.[0]?.map(s => s.text).join('')).toBe('🤖 Opus 5.5  v2.1.302 (latest)  ⚡medium  📁 issue-1136  🌿 issue-1136')
    expect(band[1]?.[1]?.[0]?.text).toBe('🗄️ セッション: 96.72%ヒット')
    expect(band[2]?.[0]?.[0]?.text).toBe(`📊 5h: 30% → 36%  ⏳ 49分03秒 (${clockTime(2943)})`)
    expect(buildBand(base)).toHaveLength(2)
  })

  test('リンクはローカルと PR の種類と番号だけを出す', () => {
    const items = linkItems({
      appUrl: 'http://localhost:8001',
      pr: { number: '1137', url: 'https://github.com/o/r/pull/1137', title: '題名' },
    })
    expect(items.map(i => i[0]?.text)).toEqual(['🌐 ローカル', '🔀 PR #1137'])
    expect(linkItems({ appUrl: 'localhost:8001' })).toEqual([])
  })

  test('パネル向けのリンクは種類と行き先を持つ', () => {
    const links = panelLinks({
      appUrl: 'http://localhost:8001',
      pr: { number: '1137', url: 'https://github.com/o/r/pull/1137', title: '題名' },
    })
    expect(links).toEqual([
      { kind: 'app', target: 'http://localhost:8001' },
      { kind: 'pr', label: '#1137', title: '題名', target: 'https://github.com/o/r/pull/1137' },
    ])
  })
})

describe('mod の動き', () => {
  const response = (status: number, text = '') => ({ value: { status, ok: status < 300, headers: {}, text } })

  const iso = (epochSeconds: number) => new Date(epochSeconds * 1000).toISOString()
  const buckets = (list: [string, number][]) =>
    JSON.stringify({ aggregations: { by_day: { buckets: list.map(([key, value]) => ({ key_as_string: key, total_cost: { value } })) } } })
  const BAND = {
    plugin: 'nt-developer',
    component: 'AbovePrompt',
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20, bodyColumns: 40, scroll: { offset: 0, bodyRows: 20 }, view: {} },
  } as const

  const stubSession = (
    on: On,
    rateLimits: { kind: string; percentUsed: number; resetsAt?: string }[] = [],
    env: Record<string, string | undefined> = {},
    runProcess: (argv: readonly string[]) => ReturnType<typeof ran> = () => ran('', 1),
    store?: Record<string, unknown>,
  ) => {
    if (store) {
      on('store.get', ($, e) => ({ value: store[e.key] }))
      on('store.set', ($, e) => {
        store[e.key] = e.value

        return { value: undefined }
      })
    } else {
      mock.store(on)
    }

    stubEngine(on)
    on('env.get', ($, e) => ({ value: e.name in env ? env[e.name] : e.name === 'CLAUDE_CODE_SESSION_ID' ? undefined : '/home' }))
    on('session.model', () => ({ value: 'claude-opus-5-5' }))
    on('session.cwd', () => ({ value: '/repo' }))
    on('session.version', () => ({ value: { version: '2.1.302' } }))
    on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: 1500, window: 200000, percent: 1 }, rateLimits } }))
    on('fs.read', () => ({ value: '{}' }))
    on('fs.list', () => ({ value: [] }))
    on('fs.exists', () => ({ value: false }))
    on('process.run', ($, e) => runProcess(e.argv))
    on('session.measure', ($, e) => ({ changed: e.changed }))
  }

  const measured = (rateLimits: { kind: string; percentUsed: number; resetsAt?: string }[], changed: ('context' | 'rateLimits')[]) => ({
    context: { tokens: 1500, window: 200000, percent: 1 },
    rateLimits,
    changed,
  })

  const wednesday = at(2026, 10, 21)
  const sevenDay = [{ kind: 'seven_day', percentUsed: 40, resetsAt: iso(at(2026, 10, 26)) }]

  test('7日枠は Elasticsearch の平日と土日の消費の比で、平日のペースを残りの平日へ伸ばす', async ($, on) => {
    const clock = mock.clock(on, { now: wednesday * 1000 })
    stubSession(on, sevenDay)
    on('http.fetch', ($, e) => (e.url.endsWith('/_search') ? response(200, buckets([['2026-10-18', 1], ['2026-10-19', 3]])) : response(500)))
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
    await clock.advance(1000)
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    expect(await ui.find({ type: 'Text', text: /📊 7d: 40% → 85%/ })).toBeDefined()
  })

  test('7日枠の勤務日と休みの日の消費の比は Antigravity を除いた api_request で数える', async ($, on) => {
    const clock = mock.clock(on, { now: wednesday * 1000 })
    stubSession(on, sevenDay)
    const bodies: string[] = []
    on('http.fetch', ($, e) => {
      if (e.url.endsWith('/logs-generic.otel-default/_search')) bodies.push((e.init?.body as string | undefined) ?? '')
      return response(500)
    })
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
    await clock.advance(1000)
    await $.ui.mount({ ...BAND, surface: 'terminal' })
    const query = JSON.parse(bodies[0] ?? '{}').query.bool
    expect(query.filter[0]).toEqual({ term: { event_name: 'api_request' } })
    expect(query.must_not).toContainEqual({ term: { 'resource.attributes.service.name.keyword': 'antigravity' } })
  })

  test('7日枠は claude-days-off の休みの日を除いた勤務日へ伸ばす', async ($, on) => {
    const clock = mock.clock(on, { now: wednesday * 1000 })
    stubSession(on, sevenDay)
    const daysOff = (days: string[]) => JSON.stringify({ hits: { total: { value: 30 }, hits: days.map(day => ({ _source: { day: `${day}T00:00:00+09:00` } })) } })
    on('http.fetch', ($, e) => {
      if (e.url.endsWith('/claude-days-off/_search')) return response(200, daysOff(['2026-10-22', '2026-10-24', '2026-10-25']))
      return e.url.endsWith('/_search') ? response(200, buckets([['2026-10-18', 1], ['2026-10-19', 3]])) : response(500)
    })
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
    await clock.advance(1000)
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    expect(await ui.find({ type: 'Text', text: /📊 7d: 40% → 80%/ })).toBeDefined()
  })

  test('7日枠の休みの日は、週の始まりの日の 0:00 から読む', async ($, on) => {
    const clock = mock.clock(on, { now: wednesday * 1000 })
    stubSession(on, [{ kind: 'seven_day', percentUsed: 40, resetsAt: iso(at(2026, 10, 23, 12)) }])
    const bodies: string[] = []
    on('http.fetch', ($, e) => {
      if (e.url.endsWith('/claude-days-off/_search')) bodies.push((e.init?.body as string | undefined) ?? '')
      return response(500)
    })
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
    await clock.advance(1000)
    await $.ui.mount({ ...BAND, surface: 'terminal' })
    expect(JSON.parse(bodies[0] ?? '{}').post_filter.range.day.gte).toBe(iso(at(2026, 10, 16)).replace(/\.\d{3}Z$/, 'Z'))
  })

  test('7日枠は claude-days-off が空なら月〜金を勤務日にする', async ($, on) => {
    const clock = mock.clock(on, { now: wednesday * 1000 })
    stubSession(on, sevenDay)
    on('http.fetch', ($, e) => {
      if (e.url.endsWith('/claude-days-off/_search')) return response(200, JSON.stringify({ hits: { total: { value: 0 }, hits: [] } }))
      return e.url.endsWith('/_search') ? response(200, buckets([['2026-10-18', 1], ['2026-10-19', 3]])) : response(500)
    })
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
    await clock.advance(1000)
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    expect(await ui.find({ type: 'Text', text: /📊 7d: 40% → 85%/ })).toBeDefined()
  })

  test('7日枠は Elasticsearch に消費が無ければ、経過した平日の割合で按分する', async ($, on) => {
    const clock = mock.clock(on, { now: wednesday * 1000 })
    stubSession(on, sevenDay)
    on('http.fetch', ($, e) => (e.url.endsWith('/_search') ? response(200, buckets([])) : response(500)))
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
    await clock.advance(1000)
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    expect(await ui.find({ type: 'Text', text: /📊 7d: 40% → 100%/ })).toBeDefined()
  })

  test('利用枠が動いたときだけ、受け取った値を claude-rate-limits へ今と同じ形で送り、下がった値も送る', async ($, on) => {
    const clock = mock.clock(on, { now: 1792317600 * 1000 })
    const fiveHour = (percentUsed: number) => [{ kind: 'five_hour', percentUsed, resetsAt: iso(1792320000) }]
    stubSession(on, fiveHour(99))
    const sent: unknown[] = []
    on('http.fetch', ($, e) => {
      if (!e.url.endsWith('/claude-rate-limits/_doc')) return response(500)
      sent.push(JSON.parse((e.init?.body as string | undefined) ?? '{}'))
      return response(201)
    })
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
    await clock.advance(1000)
    await clock.advance(1000)
    await $.session.measure(measured(fiveHour(99), ['context']))
    expect(sent).toEqual([])

    await $.session.measure(measured(fiveHour(99), ['rateLimits']))
    await $.session.measure(measured(fiveHour(23.5), ['rateLimits']))
    expect(sent).toHaveLength(2)
    expect(sent[1]).toEqual({
      '@timestamp': '2026-10-18T10:00:02Z',
      project: 'repo',
      session_id: 's1',
      model: 'Opus 5.5',
      version: '2.1.302',
      five_hour: { used_percentage: 23.5, resets_at: 1792320000 },
    })
  })

  test('利用枠を受け取った時刻をセッションの JSON に書く', async ($, on) => {
    const clock = mock.clock(on, { now: 1_000_000 })
    stubSession(on, [], { HOME: '/home' })
    on('http.fetch', () => response(500))
    const writes: string[] = []
    on('fs.write', ($, e) => {
      if (e.path.endsWith('/s1.json')) writes.push(e.text)
      return { value: undefined }
    })
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
    await clock.advance(1000)
    expect(JSON.parse(writes.at(-1) ?? '{}').limitsMeasuredAt).toBeUndefined()

    await $.session.measure(measured([], ['context']))
    await clock.advance(1000)
    expect(JSON.parse(writes.at(-1) ?? '{}').limitsMeasuredAt).toBe(1_001_000)
  })

  test('Elasticsearch に繋がらなければ次の確認でやり直し、登録できたら確かめるのをやめる', async ($, on) => {
    const clock = mock.clock(on)
    const answers = [0, 404, 200]
    const calls: string[] = []
    stubSession(on)
    on('http.fetch', ($, e) => {
      if (!e.url.includes('_index_template')) return response(500)
      calls.push(e.init?.method ?? 'GET')
      const status = answers.shift() ?? 0
      return status === 0 ? { deny: 'unreachable' } : response(status)
    })
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
    await clock.advance(0)
    await clock.advance(60_000)
    await clock.advance(60_000)
    expect(calls).toEqual(['GET', 'GET', 'PUT'])
  })

  test('帯の上に空行と罫線を引き、中身を左に2マス空けて描く', async ($, on) => {
    const clock = mock.clock(on)
    stubSession(on)
    on('http.fetch', () => response(500))
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
    await clock.advance(1000)
    for (const surface of ['terminal', 'desktop'] as const) {
      const ui = await $.ui.mount({ ...BAND, surface })
      const tree = (await ui.drawn()) as { children: { props?: Record<string, unknown>; children?: unknown[] }[] }
      expect(tree.children[0]?.children).toEqual([' '])
      expect(tree.children[1]?.children).toEqual(['─'.repeat(40)])
      expect(tree.children[2]?.props).toMatchObject({ flexWrap: 'wrap', paddingLeft: 2 })
      expect(await ui.find({ type: 'Text', text: /🤖 Opus 5\.5/ })).toBeDefined()
      await ui.unmount()
    }
  })

  test('Orca のパネル向けに、セッションごとの JSON へ Orca の ID と数値を書く', async ($, on) => {
    const clock = mock.clock(on, { now: 1_000_000 })
    stubSession(on, [{ kind: 'five_hour', percentUsed: 23.5, resetsAt: iso(1_018) }], {
      HOME: '/home',
      ORCA_STRUCTURED_SESSION: '1',
      ORCA_WORKSPACE_ID: 'ws-1',
      ORCA_TERMINAL_HANDLE: 'term_1',
    })
    on('http.fetch', () => response(500))
    const writes: { path: string; text: string }[] = []
    on('fs.write', ($, e) => {
      writes.push({ path: e.path, text: e.text })
      return { value: undefined }
    })
    await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
    await clock.advance(1000)
    const written = writes.find(w => w.path === '/home/.claude/nt-developer/statusline/s1.json')
    expect(written).toBeDefined()
    const file = JSON.parse(written?.text ?? '{}')
    expect(file).toMatchObject({ sessionId: 's1', cwd: '/repo', workspaceId: 'ws-1', terminalId: 'term_1', startedAt: 1_001_000, updatedAt: 1_001_000 })
    expect(file.cacheExpiresAt).toBeUndefined()
    expect(file.band).toBeUndefined()
    expect(file.panel).toMatchObject({ context: { percent: 1, tokens: 1500, window: 200000 }, fiveHour: { percent: 23.5, resetsAt: 1_018_000 } })
  })

  test('Chat の中で起動した claude は、親の Chat の ID を受け継いでいてもパネル向けの JSON を書かない', async ($, on) => {
    const clock = mock.clock(on, { now: 1_000_000 })
    stubSession(on, [], { HOME: '/home', ORCA_STRUCTURED_SESSION: '1', ORCA_AGENT_SESSION_ID: 'chat-1', CLAUDE_CODE_SESSION_ID: 'parent' })
    on('http.fetch', () => response(500))
    const writes: string[] = []
    on('fs.write', ($, e) => {
      writes.push(e.path)
      return { value: undefined }
    })
    await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
    await clock.advance(3000)
    expect(writes.filter(w => w.includes('/statusline/'))).toEqual([])
  })

  test('Orca の Chat UI のセッションは、Orca に問い合わせたワークスペースとタブ名を書き、1分ごとに取り直す', async ($, on) => {
    const clock = mock.clock(on, { now: 1_000_000 })
    const titles = ['新しいタブ', 'Issue の実装']
    const shows: string[][] = []
    stubSession(on, [], {
      HOME: '/home',
      ORCA_STRUCTURED_SESSION: '1',
      ORCA_WORKSPACE_ID: undefined,
      ORCA_TERMINAL_HANDLE: undefined,
      ORCA_AGENT_SESSION_ID: 'orca-1',
    }, argv => {
      if (argv[0] !== 'orca') return ran('', 1)
      shows.push([...argv])
      const title = titles.shift() ?? 'Issue の実装'

      return ran(JSON.stringify({ ok: true, result: { places: [{ worktreeId: 'p1::/repo', title }] } }))
    })
    on('http.fetch', () => response(500))
    const writes: string[] = []
    on('fs.write', ($, e) => {
      if (e.path.endsWith('/s1.json')) writes.push(e.text)
      return { value: undefined }
    })
    await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
    await clock.advance(1000)
    await clock.advance(1000)
    expect(JSON.parse(writes.at(-1) ?? '{}')).toMatchObject({ workspaceId: 'p1::/repo', title: '新しいタブ' })
    await clock.advance(60_000)
    await clock.advance(1000)
    expect(JSON.parse(writes.at(-1) ?? '{}')).toMatchObject({ workspaceId: 'p1::/repo', title: 'Issue の実装' })
    expect(shows[0]).toEqual(['orca', 'agent', 'show', 'orca-1', '--json'])
    expect(shows).toHaveLength(2)
  })

  test('Orca がワークスペースの ID を渡したセッションは Orca に問い合わせない', async ($, on) => {
    const clock = mock.clock(on, { now: 1_000_000 })
    const commands: string[] = []
    stubSession(on, [], { HOME: '/home', ORCA_WORKSPACE_ID: 'ws-1', ORCA_AGENT_SESSION_ID: 'orca-1' }, argv => {
      commands.push(argv[0] ?? '')

      return ran('', 1)
    })
    on('http.fetch', () => response(500))
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
    await clock.advance(1000)
    await clock.advance(61_000)
    expect(commands).not.toContain('orca')
  })

  test('セッションを閉じたら帯の JSON に Orca の Chat の ID と終わった時刻を付けて残し、その後は書き戻さない', async ($, on) => {
    const clock = mock.clock(on, { now: 1_000_000 })
    const commands: string[][] = []
    stubSession(on, [], { HOME: '/home', ORCA_WORKSPACE_ID: 'ws-1', ORCA_AGENT_SESSION_ID: 'orca-1' }, argv => {
      commands.push([...argv])

      return ran('', 1)
    })
    on('http.fetch', () => response(500))
    const writes: string[] = []
    on('fs.write', ($, e) => {
      if (e.path.endsWith('/s1.json')) writes.push(e.text)
      return { value: undefined }
    })
    on('session.end', () => ({ sessionId: 's1' }))
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
    await clock.advance(1000)
    await clock.advance(1000)
    await $.session.end({ reason: 'other' } as never)
    expect(JSON.parse(writes.at(-1) ?? '{}')).toMatchObject({ sessionId: 's1', orcaSessionId: 'orca-1', updatedAt: 1_002_000, endedAt: 1_002_000 })
    expect(commands.some(c => c[0] === 'rm')).toBe(false)

    const before = writes.length
    await clock.advance(120_000)
    expect(writes.length).toBe(before)
  })

  test('/clear したら帯の JSON を消し、その後は書き戻さない', async ($, on) => {
    const clock = mock.clock(on, { now: 1_000_000 })
    const removed: string[] = []
    stubSession(on, [], {}, argv => {
      if (argv[0] === 'rm') removed.push(argv.at(-1) ?? '')

      return ran('', 1)
    })
    on('http.fetch', () => response(500))
    const writes: string[] = []
    on('fs.write', ($, e) => {
      writes.push(e.path)
      return { value: undefined }
    })
    on('session.end', () => ({ sessionId: 's1' }))
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
    await clock.advance(1000)
    await $.session.end({ reason: 'clear' } as never)
    expect(removed).toEqual(['/home/.claude/nt-developer/statusline/s1.json'])

    const before = writes.filter(w => w.endsWith('/s1.json')).length
    await clock.advance(120_000)
    expect(writes.filter(w => w.endsWith('/s1.json')).length).toBe(before)
  })
})
