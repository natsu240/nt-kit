import { describe, expect, mock, test } from 'claude-code/testing'
import { memoryFs, stubEngine } from '../testing'
import { withNote } from './catalog'
import { interjections } from './conversation'
import { formatReport, isLengthComplaint, weekStart, type WeekRow } from './reply-length'
import { keywordFields, useKeywordFields } from './es'
import { accumulateIncrease, agentRowName, describeTypes, matchAttributeName, matchByTime, windowUsed } from './reports'

/** claude-rate-limits の検索が Antigravity の記録に絞ったものか。 */
const isAntigravity = (body: Record<string, unknown>) => JSON.stringify(body.query ?? {}).includes('"should":[{"term":{"service":"antigravity"}}')

const response = (status: number, text = '') => ({ value: { status, ok: status < 300, headers: {}, text } })

describe('withNote', () => {
  test('読み方のある集計にだけ添える', () => {
    expect(withNote('rate_limit_window_cost', 'x')).toContain('線形推定')
    expect(withNote('cost_by_model.json', 'x')).toBe('x')
  })
})

describe('otel_query', () => {
  test('同梱の .json を期間付きで検索する', async ($, on) => {
    stubEngine(on)
    mock.clock(on)
    on('fs.read', ($, e) => (e.path.endsWith('/skills/otel-analysis/scripts/cost_by_model.json') ? { value: '{"size":0,"query":{"term":{"event_name":"api_request"}}}' } : { deny: 'ENOENT' }))
    const requests: { url: string; body: unknown }[] = []
    on('http.fetch', ($, e) => {
      if (e.url.includes('claude-hook-denials')) return response(200)
      requests.push({ url: e.url, body: JSON.parse((e.init?.body as string | undefined) ?? 'null') })
      return response(200, '{"ok":1}')
    })

    on('tool.call', () => ({ result: '' }) as never)
    const call = (input: Record<string, unknown>) => $.tool.call({ tool: 'mcp__nt-developer__otel_query', ...input } as never)

    expect((await call({ name: 'cost_by_model.json', from: '2026-08-01T00:00:00+09:00' })).result).toContain('"ok": 1')
    expect(requests[0]?.url).toBe('http://localhost:9200/logs-generic.otel-default/_search')
    expect(requests[0]?.body).toEqual({
      size: 0,
      query: { bool: { filter: [{ term: { event_name: 'api_request' } }, { range: { '@timestamp': { gte: '2026-08-01T00:00:00+09:00' } } }] } },
    })

    await call({ body: '{"size":0}' })
    expect(requests[1]?.body).toEqual({ size: 0 })
    expect((await call({ name: '../secret.json' })).result).toContain('無い')
    expect((await call({})).result).toContain('| 呼び出し元ごとのコスト')
    expect((await call({ name: 'nope.json' })).result).toContain('cost_by_query_source.json')
  })

  test('blocked_calls は safety_event と mod の拒否を件数つきで並べ、記録先が無ければその旨を返す', async ($, on) => {
    stubEngine(on)
    mock.clock(on)
    let hasDenialIndex = true
    on('http.fetch', ($, e) => {
      if (e.url.endsWith('/logs-generic.otel-default/_search')) {
        const terms = (key: string, n: number) => ({ buckets: [{ key, doc_count: n }] })
        return response(200, JSON.stringify({ hits: { total: { value: 2 } }, aggregations: { category: terms('permission_rule', 2), decision: terms('reject', 2), decision_source: terms('user_reject', 2), rule_source: terms('userSettings', 2), tool_name: terms('Bash', 2), reason_code: terms('rule:userSettings', 2) } }))
      }

      if (e.url.endsWith('/claude-hook-denials/_search')) {
        if (!hasDenialIndex) return response(404, '{"error":"index_not_found_exception"}')
        return response(200, JSON.stringify({ hits: { total: { value: 3 } }, aggregations: { by_mod: { buckets: [{ key: 'guard-bash', doc_count: 3, by_tool: { buckets: [{ key: 'Bash', doc_count: 3 }] }, by_reason: { buckets: [{ key: '🚫 cd を使うな', doc_count: 3 }] } }] } } }))
      }

      return response(200)
    })

    on('tool.call', () => ({ result: '' }) as never)
    await $.tool.call({ tool: 'Skill', skill: 'otel-analysis' })
    const call = async () => (await $.tool.call({ tool: 'mcp__nt-developer__otel_query', name: 'blocked_calls' } as never)).result as string

    const report = await call()
    expect(report).toContain('safety_event）: 2 件')
    expect(report).toContain('permission_rule: 2 件')
    expect(report).toContain('mod が止めた呼び出し: 3 件')
    expect(report).toContain('guard-bash: 3 件（Bash 3）')
    expect(report).toContain('3 件: 🚫 cd を使うな')

    hasDenialIndex = false
    expect(await call()).toContain('インデックスがまだ無い')
  })

  test('使用率と突き合わせる消費は api_request で集計する', async ($, on) => {
    stubEngine(on)
    mock.clock(on)
    const logQueries: unknown[] = []
    on('http.fetch', ($, e) => {
      const body = JSON.parse((e.init?.body as string | undefined) ?? '{}') as Record<string, unknown>
      if (e.url.endsWith('/logs-generic.otel-default/_search')) {
        logQueries.push(body.query)
        return response(200, JSON.stringify({ aggregations: { by_model: { buckets: [] }, by_hour: { buckets: [] } } }))
      }

      if (e.url.endsWith('/claude-rate-limits/_search')) {
        if (isAntigravity(body)) return response(200, JSON.stringify({ hits: { hits: [] }, aggregations: { windows: { buckets: [] } } }))
        const now = Date.parse('2026-11-06T00:00:00Z')
        return response(200, JSON.stringify({
          hits: { hits: [{ _source: { '@timestamp': '2026-11-05T00:00:00Z', seven_day: { used_percentage: 10 } } }, { _source: { '@timestamp': '2026-11-05T01:00:00Z', seven_day: { used_percentage: 12 } } }] },
          aggregations: { windows: { buckets: [{ key: now, doc_count: 2, max_used: { value: 12 }, min_used: { value: 10 }, first_seen: { value: now }, last_seen: { value: now } }] }, at: { value: null }, before: { max: { value: null } } },
        }))
      }

      return response(200)
    })

    on('tool.call', () => ({ result: '' }) as never)
    await $.tool.call({ tool: 'Skill', skill: 'otel-analysis' })
    await $.tool.call({ tool: 'mcp__nt-developer__otel_query', name: 'rate_limit_window_cost' } as never)
    await $.tool.call({ tool: 'mcp__nt-developer__otel_query', name: 'rate_limit_timeline' } as never)

    expect(logQueries).toHaveLength(2)
    for (const query of logQueries) expect(JSON.stringify(query)).toContain('{"term":{"event_name":"api_request"}}')
  })

  test('利用枠の集計は Claude Code の記録だけで今と同じ数字を出し、Antigravity の記録は別の節にトークン消費と並べる', async ($, on) => {
    stubEngine(on)
    mock.clock(on, { now: Date.parse('2026-11-06T00:00:00Z') })
    const now = Date.parse('2026-11-06T00:00:00Z')
    const claudeHits = [{ _source: { '@timestamp': '2026-11-05T00:00:00Z', seven_day: { used_percentage: 10 }, five_hour: { used_percentage: 1 } } }, { _source: { '@timestamp': '2026-11-05T01:00:00Z', seven_day: { used_percentage: 12 }, five_hour: { used_percentage: 3 } } }]
    const agyHits = [{ _source: { '@timestamp': '2026-11-05T00:00:00Z', seven_day: { used_percentage: 40 }, five_hour: { used_percentage: 5 }, project: 'bot' } }, { _source: { '@timestamp': '2026-11-05T02:00:00Z', seven_day: { used_percentage: 47 }, five_hour: { used_percentage: 9 }, project: 'bot' } }]
    const windowOf = (max: number, min: number) => ({ windows: { buckets: [{ key: now, doc_count: 2, max_used: { value: max }, min_used: { value: min }, first_seen: { value: now }, last_seen: { value: now } }] }, at: { value: null }, before: { max: { value: null } } })
    const tokens = { input: { value: 1200 }, output: { value: 30 }, cache_read: { value: 5000 } }
    let withAntigravity = true
    on('http.fetch', ($, e) => {
      const body = JSON.parse((e.init?.body as string | undefined) ?? '{}') as Record<string, unknown>
      if (e.url.endsWith('/logs-generic.otel-default/_search')) {
        if (JSON.stringify(body.query).includes('"antigravity"') && !JSON.stringify(body.query).includes('must_not')) {
          return response(200, JSON.stringify({ aggregations: { ...tokens, by_model: { buckets: [{ key: 'gemini-x', ...tokens }] }, by_hour: { buckets: [{ key_as_string: '2026-11-05 11:00', ...tokens }] } } }))
        }
        return response(200, JSON.stringify({ aggregations: { by_model: { buckets: [{ key: 'claude-opus', cost: { value: 3 } }] }, by_hour: { buckets: [{ key_as_string: '2026-11-05 10:00', cost: { value: 3 }, by_source: { buckets: [] } }] } } }))
      }
      if (e.url.endsWith('/claude-rate-limits/_search')) {
        if (isAntigravity(body)) return response(200, JSON.stringify(withAntigravity ? { hits: { hits: agyHits }, aggregations: windowOf(47, 40) } : { hits: { hits: [] }, aggregations: { windows: { buckets: [] } } }))
        return response(200, JSON.stringify({ hits: { hits: claudeHits }, aggregations: windowOf(12, 10) }))
      }
      return response(200)
    })

    on('tool.call', () => ({ result: '' }) as never)
    await $.tool.call({ tool: 'Skill', skill: 'otel-analysis' })
    const run = async (name: string) => (await $.tool.call({ tool: 'mcp__nt-developer__otel_query', name } as never)).result as string
    const mixed = { window: await run('rate_limit_window_cost'), timeline: await run('rate_limit_timeline') }
    withAntigravity = false
    const claudeOnly = { window: await run('rate_limit_window_cost'), timeline: await run('rate_limit_timeline') }

    for (const key of ['window', 'timeline'] as const) {
      // 末尾には読み方の注記が付くので、Antigravity の節の手前までを比べる
      const claudePart = mixed[key].split('\n\nAntigravity（Gemini）')[0] ?? ''
      expect(claudePart.length).toBeGreaterThan(0)
      expect(claudeOnly[key].startsWith(`${claudePart}\n\n`)).toBe(true)
      expect(claudeOnly[key]).not.toContain('Antigravity')
      expect(mixed[key]).toContain('Antigravity（Gemini）')
      expect(mixed[key]).toContain('入力 1,200 / 出力 30 / キャッシュ読み 5,000')
    }
    expect(claudeOnly.window).toContain('観測できた使用率      10.0% 〜 12.0%')
    expect(mixed.window).toContain('観測できた使用率      40.0% 〜 47.0%')
    expect(mixed.timeline).toContain('[bot]')
  })

  test('body の text 型の属性を .keyword へ読み替え、シャードの一部が失敗したら理由を添えて失敗にする', async ($, on) => {
    stubEngine(on)
    mock.clock(on)
    const caps = { 'attributes.effort': { text: { indices: ['a'] } }, 'attributes.effort.keyword': { keyword: {} } }
    const bodies: unknown[] = []
    let failed = 0
    on('http.fetch', ($, e) => {
      if (e.url.includes('claude-hook-denials')) return response(200)
      if (e.url.includes('/_field_caps')) return response(200, JSON.stringify({ fields: caps }))
      bodies.push(JSON.parse((e.init?.body as string | undefined) ?? 'null'))
      const failures = [{ reason: { type: 'illegal_argument_exception', reason: 'Fielddata is disabled on [attributes.x]' } }]

      return response(200, JSON.stringify({ _shards: { total: 6, failed, failures: failed ? failures : [] }, aggregations: {} }))
    })

    on('tool.call', () => ({ result: '' }) as never)
    await $.tool.call({ tool: 'Skill', skill: 'otel-analysis' })
    const call = async (body: unknown) => (await $.tool.call({ tool: 'mcp__nt-developer__otel_query', body: JSON.stringify(body) } as never)).result as string

    await call({ size: 0, aggs: { e: { terms: { field: 'attributes.effort' } } } })
    expect(bodies[0]).toEqual({ size: 0, aggs: { e: { terms: { field: 'attributes.effort.keyword' } } } })

    failed = 5
    const out = await call({ size: 0 })
    expect(out).toContain('失敗した')
    expect(out).toContain('5 シャード')
    expect(out).toContain('Fielddata is disabled')
  })

  test('Elasticsearch に繋がらなければ起動の手順を返す', async ($, on) => {
    stubEngine(on)
    mock.clock(on)
    on('http.fetch', () => ({ deny: 'refused' }))
    on('tool.call', () => ({ result: '' }) as never)
    await $.tool.call({ tool: 'Skill', skill: 'otel-analysis' })
    const r = await $.tool.call({ tool: 'mcp__nt-developer__otel_query', name: 'check_env.sh' } as never)
    expect(r.result).toContain('bash ~/.claude/otel/compose.sh up -d')
  })

  test('panel はダッシュボードの ES|QL の期間を置き換えて投げ、別パネル参照は元のパネルを実行し、無い名前には一覧を返す', async ($, on) => {
    stubEngine(on)
    mock.clock(on, { now: Date.parse('2026-11-07T03:00:00Z') })
    on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
    const dashboard = {
      panels: [
        { id: 100, type: 'row', title: '見出し' },
        { id: 9, type: 'stat', title: '今週', targets: [{ queryType: 'esql', datasource: { uid: 'claude-otel-es' }, query: 'FROM x | WHERE @timestamp >= "${__from:date:iso}" AND @timestamp < "${__to:date:iso}"' }] },
        { id: 101, type: 'gauge', title: '今週のゲージ', targets: [{ datasource: { uid: '-- Dashboard --' }, panelId: 9 }], transformations: [{ id: 'limit' }] },
        { id: 112, type: 'stat', title: '今月', targets: [{ queryType: 'esql', datasource: { uid: 'claude-otel-es' }, query: 'FROM x | WHERE @timestamp >= DATE_TRUNC(1 month, NOW())' }], transformations: [{ id: 'organize' }] },
        { id: 113, type: 'stat', title: '今週の残り', targets: [{ queryType: 'esql', datasource: { uid: 'claude-otel-es' }, query: 'FROM x | WHERE @timestamp >= "${__from:date:iso}"' }] },
        { id: 6, type: 'logs', title: 'ログ', targets: [{ query: 'NOT a', datasource: { uid: 'claude-otel-es' } }] },
      ],
    }

    on('fs.read', ($, e) => (e.path === '/home/u/.claude/otel/grafana/provisioning/dashboards/otel.json' ? { value: JSON.stringify(dashboard) } : { deny: 'ENOENT' }))
    const queries: string[] = []
    on('http.fetch', ($, e) => {
      if (e.url.includes('claude-hook-denials')) return response(200)
      queries.push(`${e.url} ${(JSON.parse((e.init?.body as string | undefined) ?? '{}') as { query?: string }).query}`)
      return response(200, JSON.stringify({ columns: [{ name: 'used' }, { name: 'week' }], values: [[12.5, null]] }))
    })

    on('tool.call', () => ({ result: '' }) as never)
    await $.tool.call({ tool: 'Skill', skill: 'otel-analysis' })
    const call = async (input: Record<string, unknown>) => (await $.tool.call({ tool: 'mcp__nt-developer__otel_query', ...input } as never)).result as string

    const out = await call({ panel: '今週' })
    expect(queries[0]).toBe('http://localhost:9200/_query?format=json FROM x | WHERE @timestamp >= "2026-10-31T15:00:00.000Z" AND @timestamp < "2026-11-07T15:00:00.000Z"')
    expect(out).toContain('used\tweek\n12.5\t')

    await call({ panel: '今週', from: '2026-11-01T00:00:00+09:00', to: '2026-11-02T00:00:00+09:00' })
    expect(queries[1]).toContain('>= "2026-10-31T15:00:00.000Z" AND @timestamp < "2026-11-01T15:00:00.000Z"')

    const gauge = await call({ panel: '今週のゲージ' })
    expect(queries[2]).toContain('FROM x')
    expect(gauge).toContain('パネル「今週」の結果')
    expect(gauge).toContain('[{"id":"limit"}]')

    const fixed = await call({ panel: '今月', from: '2026-10-01T00:00:00+09:00' })
    expect(queries[3]).toContain('DATE_TRUNC(1 month, NOW())')
    expect(fixed).toContain('期間はクエリに固定')
    expect(fixed).toContain('変換を順に当てて')
    expect(fixed).toContain('[{"id":"organize"}]')
    expect(await call({ panel: '今週の残り' })).toContain('〜 （クエリが決める）')

    expect(await call({ panel: 'ログ' })).toContain('ES|QL で集計していない')
    const missing = await call({ panel: '無い' })
    expect(missing).toContain('今週 / 今週のゲージ / 今月 / 今週の残り')
    expect(missing).not.toContain('ログ')
    expect(queries).toHaveLength(5)
  })
})

describe('reply_length_weekly', () => {
  const at = (iso: string) => `${Date.parse(iso)}.0`
  const prompt = (iso: string, text: string, resource: Record<string, unknown> = { project: 'repo' }) => ({ _source: { '@timestamp': at(iso), attributes: { prompt: text, 'session.id': `s-${text}` }, resource: { attributes: resource } }, sort: [iso] })
  const reply = (iso: string, id: string, length: number) => ({ _source: { '@timestamp': at(iso), attributes: { 'prompt.id': id, response_length: length }, resource: { attributes: { project: 'repo' } } }, sort: [iso] })

  test('無人の実行の発言を数えず、メインの会話の応答だけを取り、直近6週を週ごとに並べて直近の週の不満のセッションを添える', async ($, on) => {
    stubEngine(on)
    mock.clock(on, { now: Date.parse('2026-11-30T01:00:00+09:00') })
    const hits = {
      user_prompt: [
        prompt('2026-11-24T10:00:00+09:00', '長すぎて読む気無くす'),
        prompt('2026-11-24T11:00:00+09:00', '長すぎ', { project: 'repo', job: 'gripe' }),
        prompt('2026-11-24T12:00:00+09:00', '長すぎ', { project: 'automations' }),
        prompt('2026-11-25T12:00:00+09:00', '長すぎ', { project: 'my-bot' }),
      ],
      assistant_response: [reply('2026-11-24T10:01:00+09:00', 'p1', 300), reply('2026-11-24T10:02:00+09:00', 'p1', 200)],
    }

    on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
    on('fs.list', ($, e) => (e.path === '/home/u/.orca/bots' ? { value: [{ name: 'my-bot', kind: 'dir', size: 0, mtimeMs: 0, isLink: false }] } : { deny: 'ENOENT' }) as never)
    const bodies: string[] = []
    on('http.fetch', ($, e) => {
      if (e.url.includes('/_pit')) return response(200, '{"id":"pit"}')
      const body = (e.init?.body as string | undefined) ?? '{}'
      bodies.push(body)
      if (body.includes('search_after')) return response(200, '{"hits":{"hits":[]}}')
      const event = body.includes('user_prompt') ? 'user_prompt' : 'assistant_response'

      return response(200, JSON.stringify({ hits: { hits: hits[event] } }))
    })

    on('tool.call', () => ({ result: '' }) as never)
    await $.tool.call({ tool: 'Skill', skill: 'otel-analysis' })
    const out = (await $.tool.call({ tool: 'mcp__nt-developer__otel_query', name: 'reply_length_weekly' } as never)).result as string

    expect(bodies[0]).toContain('"gte":"2026-10-18T15:00:00.000Z","lt":"2026-11-29T15:00:00.000Z"')
    expect(bodies.find(b => b.includes('assistant_response'))).toContain('{"prefix":{"attributes.query_source.keyword":"repl_main_thread"}}')
    expect(out.split('\n').filter(l => /^\d\d\/\d\d〜 {2}/.test(l))).toEqual([
      '10/19〜      0        0.00        0        0',
      '10/26〜      0        0.00        0        0',
      '11/02〜      0        0.00        0        0',
      '11/09〜      0        0.00        0        0',
      '11/16〜      0        0.00        0        0',
      '11/23〜      1      100.00      500      500',
    ])
    expect(out).toContain('11/23〜 の週に長さの不満を言ったセッション')
    expect(out).toContain('- 2026-11-24 10:00 repo s-長すぎて読む気無くす')
    expect(out).not.toContain(': 長すぎて読む気無くす')
  })

  test('直近の週に不満が無ければ、セッションを添えずにそう書く', () => {
    const row = (start: number): WeekRow => ({ start, prompts: 10, complaints: start === 0 ? [{ at: 0, sessionId: 's', project: 'repo', text: '長すぎ' }] : [], p50: 0, p90: 0 })
    const out = formatReport([row(0), row(1)])
    expect(out).toContain('直近の週に長さの不満は無かった。')
    expect(out).not.toContain('セッション')
  })

  test('本人の言葉で応答の長さに触れた発言だけを不満に数える', () => {
    expect(isLengthComplaint('あのさ足しまくるのやめて？？めっちゃ長すぎて読む気無くす。')).toBe(true)
    expect(isLengthComplaint('箇条書きで何個も書かれるとマジで読みにくくて疲れる')).toBe(true)
    expect(isLengthComplaint('オーバードキュメントじゃね')).toBe(true)
    expect(isLengthComplaint('冗長化する必要ありますかね?')).toBe(false)
    expect(isLengthComplaint('disableの色が薄すぎてみにくい')).toBe(false)
    expect(isLengthComplaint('改行とかしてくれないと詰まって見にくい')).toBe(false)
    expect(isLengthComplaint('業務にいらない情報だし')).toBe(false)
    expect(isLengthComplaint('The nt-developer plugin sent a message: # guard-bash の結果（長すぎる行）')).toBe(false)
    expect(isLengthComplaint('長すぎない？始めてから何分経過してんだよ')).toBe(false)
    expect(isLengthComplaint('<pasted_content id="a">\n長文のレポート\n</pasted_content id="a">\nこれでいい？')).toBe(false)
    expect(isLengthComplaint('> 長すぎる応答が残る\n\nどうやって？')).toBe(false)
  })

  test('週は JST の月曜 0:00 で区切る', () => {
    expect(new Date(weekStart(Date.parse('2026-11-29T23:59:00+09:00'))).toISOString()).toBe('2026-11-22T15:00:00.000Z')
    expect(new Date(weekStart(Date.parse('2026-11-30T00:00:00+09:00'))).toISOString()).toBe('2026-11-29T15:00:00.000Z')
  })
})

describe('otel_search / session_read', () => {
  // 実際の _source と同じく、@timestamp はエポックミリ秒の文字列で返す。
  const hit = (ts: string, source: Record<string, unknown>, highlight?: Record<string, string[]>) => ({ _source: { '@timestamp': `${Date.parse(ts)}.0`, ...source }, ...(highlight ? { highlight } : {}) })
  const bodyWith = (message: string) => JSON.stringify({ messages: [{ role: 'user', content: [{ type: 'text', text: `The user sent a new message while you were working:\n${message}\n\nThis is how Claude Code surfaces it` }] }] })

  test('otel_search は3種類をまとめて検索して1件1行で返す', async ($, on) => {
    stubEngine(on)
    mock.clock(on)
    const bodies: Record<string, unknown>[] = []
    on('http.fetch', ($, e) => {
      if (e.url.includes('claude-hook-denials')) return response(200)
      bodies.push(JSON.parse((e.init?.body as string | undefined) ?? 'null') as Record<string, unknown>)
      const h = hit('2026-10-19T02:15:00Z', { attributes: { 'session.id': 's1' }, resource: { attributes: { project: 'repo' } } }, { 'attributes.tool_input': ['Grafana の<em>上限</em>\n→ 付ける'] })
      return response(200, JSON.stringify({ hits: { hits: [h] } }))
    })

    on('tool.call', () => ({ result: '' }) as never)
    const call = (input: Record<string, unknown>) => $.tool.call({ tool: 'mcp__nt-developer__otel_search', ...input } as never)

    expect((await call({ query: '上限' })).result).toContain('2026-10-19 11:15 | s1 | repo | Ask の答え | Grafana の【上限】 → 付ける')
    expect(JSON.stringify(bodies[0])).toContain('user_prompt')
    expect(JSON.stringify(bodies[0])).toContain('AskUserQuestion')

    await call({ query: '上限', target: 'prompt', project: 'repo', size: 5 })
    expect(JSON.stringify(bodies[1])).not.toContain('AskUserQuestion')
    expect(JSON.stringify(bodies[1])).toContain('"resource.attributes.project.keyword":"repo"')
    expect(bodies[1]?.size).toBe(5)
    expect((await call({ query: '上限', target: 'other' })).result).toContain('target は')
    expect((await call({})).result).toContain('query')
  })

  test('session_read は otel-analysis を起動しなくても、発言・返事・Ask の答え・割り込みの発言を時刻順に並べ、上限を超えたら続きの offset を添える', async ($, on) => {
    stubEngine(on)
    mock.clock(on)
    memoryFs(on, new Map([['/bodies/1.request.json', bodyWith('ファイルの割り込み')]]))
    on('http.fetch', ($, e) => {
      const body = (e.init?.body as string | undefined) ?? ''
      if (body.includes('api_request_body')) {
        return response(200, JSON.stringify({ hits: { hits: [
          hit('2026-10-19T00:02:00Z', { attributes: { body_ref: '/bodies/1.request.json' } }),
          hit('2026-10-19T00:04:00Z', { attributes: { body: `${bodyWith('本文の割り込み').slice(0, -10)}` } }),
          hit('2026-10-19T00:05:00Z', { attributes: { body_ref: '/bodies/1.request.json' } }),
        ] } }))
      }

      return response(200, JSON.stringify({ hits: { hits: [
        hit('2026-10-19T00:01:00Z', { event_name: 'user_prompt', attributes: { prompt: '最初の発言' } }),
        hit('2026-10-19T00:03:00Z', { event_name: 'tool_result', attributes: { tool_input: JSON.stringify({ questions: ['<nested>'], answers: { 'どうする？': 'A にする' } }) } }),
        hit('2026-10-19T00:06:00Z', { event_name: 'assistant_response', attributes: { response: 'x'.repeat(70_000) } }),
        hit('2026-10-19T00:07:00Z', { event_name: 'user_prompt', attributes: { prompt: '最後の発言' } }),
      ] } }))
    })

    on('tool.call', () => ({ result: '' }) as never)
    const call = (input: Record<string, unknown>) => $.tool.call({ tool: 'mcp__nt-developer__session_read', ...input } as never)

    const first = (await call({ session_id: 's1' })).result as string
    expect(first.match(/^\[\d+\] .+:$/gm)).toEqual(['[0] 2026-10-19 09:01 ユーザー:', '[1] 2026-10-19 09:02 割り込み:', '[2] 2026-10-19 09:03 Ask の答え:', '[3] 2026-10-19 09:04 割り込み:'])
    expect(first).toContain('ファイルの割り込み')
    expect(first).toContain('本文の割り込み')
    expect(first).toContain('どうする？ → A にする')
    expect(first).toContain('続きは offset=4 で呼べ')
    const rest = (await call({ session_id: 's1', offset: 4 })).result as string
    expect(rest.length).toBeLessThanOrEqual(60_000)
    expect(rest).toContain('文字を省いた')
    expect(rest).toContain('最後の発言')
    expect(rest).not.toContain('続きは')
    expect((await call({})).result).toContain('session_id')
  })

  test('割り込みの発言は JSON の文字列のまま拾い、切れた本文やサブエージェント宛ての文言は拾わない', () => {
    expect(interjections(bodyWith('「引用」\\と改行\nあり'))).toEqual(['「引用」\\と改行\nあり'])
    const cut = bodyWith('途中で切れる')
    expect(interjections(cut.slice(0, cut.indexOf('途中で切れる') + 6))).toEqual(['途中で切れる'])
    expect(interjections(JSON.stringify({ text: 'The coordinator sent a message while you were working:\nX' }))).toEqual([])
    expect(interjections(JSON.stringify({ text: '`The user sent a new message while you were working:` という文言' }))).toEqual([])
  })
})

describe('集計の部品', () => {
  test('使用率の差を1時間ごとに足し、減ったところはリセットとして数える', () => {
    const h = (m: number) => Date.parse('2026-10-18T01:00:00Z') + m * 60_000
    const r = accumulateIncrease([
      { ts: h(0), value: 10 },
      { ts: h(10), value: 15 },
      { ts: h(20), value: undefined },
      { ts: h(70), value: 3 },
      { ts: h(80), value: 8 },
    ])
    expect([...r.perHour]).toEqual([['2026-10-18 10:00', 5], ['2026-10-18 11:00', 5]])
    expect([...r.resets]).toEqual([['2026-10-18 11:00', 1]])
  })

  test('枠の使用率は、リセットがあればリセット前の最大に今の値を足し、無ければ最大にする', () => {
    expect(windowUsed(100, 65, 100)).toBe(165)
    expect(windowUsed(90, 90, 80)).toBe(170)
    expect(windowUsed(96, 95, undefined)).toBe(96)
  })

  test('フォルダ名の末尾に当たる属性名のうち最長を選ぶ', () => {
    expect(matchAttributeName('-Users-me-code-sample-db', new Set(['db', 'sample-db']))).toBe('sample-db')
    expect(matchAttributeName('-Users-me-code-other', new Set(['db']))).toBeUndefined()
  })

  test('時間帯の重なる Agent が1つなら推定、複数なら候補を並べる', () => {
    const calls = new Map([['s', [{ name: 'b', startedAt: 0, endedAt: 10 }, { name: 'a', startedAt: 5, endedAt: 20 }]]])
    expect(matchByTime({ cost: 1, sessionId: 's', startedAt: 15, endedAt: 18 }, calls)).toBe('a (推定)')
    expect(matchByTime({ cost: 1, sessionId: 's', startedAt: 6, endedAt: 8 }, calls)).toBe('a or b (推定・候補複数)')
    expect(matchByTime({ cost: 1, sessionId: 'x', startedAt: 6, endedAt: 8 }, calls)).toBeUndefined()
  })

  test('行名は workflow.name・汎用でない agent.name・subagent_completed・時間帯の順に引く', () => {
    const calls = new Map([['s', [{ name: 'timed', startedAt: 0, endedAt: 10 }]]])
    const request = { cost: 1, sessionId: 's', startedAt: 1, endedAt: 2 }
    expect(agentRowName({ ...request, workflow: 'wf', agentName: 'nt-developer:explorer' }, 'done', calls)).toBe('Workflow: wf')
    expect(agentRowName({ ...request, agentName: 'nt-developer:explorer' }, 'done', calls)).toBe('nt-developer:explorer')
    expect(agentRowName({ ...request, agentName: 'workflow-subagent' }, 'done', calls)).toBe('done')
    expect(agentRowName({ ...request, agentName: 'custom' }, undefined, calls)).toBe('timed (推定)')
    expect(agentRowName({ ...request, sessionId: 'x' }, undefined, calls)).toBeUndefined()
  })

  test('.keyword へ読み替えるのは、text 型のインデックスで必ず .keyword を持ち、ほかで keyword 型の属性だけにする', () => {
    const fields = keywordFields({
      'attributes.effort': { keyword: { indices: ['i1'] }, text: { indices: ['i2'] } },
      'attributes.effort.keyword': { keyword: { indices: ['i2'] }, unmapped: { indices: ['i1'] } },
      'attributes.agent.name': { text: { indices: ['i2'] }, unmapped: { indices: ['i1'] } },
      'attributes.agent.name.keyword': { keyword: { indices: ['i2'] }, unmapped: { indices: ['i1'] } },
      'attributes.half': { text: { indices: ['i1', 'i2'] } },
      'attributes.half.keyword': { keyword: { indices: ['i2'] }, unmapped: { indices: ['i1'] } },
      'attributes.duration_ms': { long: { indices: ['i1'] }, text: { indices: ['i2'] } },
      'attributes.duration_ms.keyword': { keyword: {} },
      'attributes.plain': { keyword: {} },
    })
    expect([...fields]).toEqual(['attributes.effort', 'attributes.agent.name'])
  })

  test('term・terms・prefix・wildcard の検索キー、集約の field、sort だけを読み替え、match・exists・既に .keyword の項目・Painless は変えない', () => {
    const fields = new Set(['attributes.effort', 'attributes.model'])
    const body = {
      query: { bool: { filter: [{ term: { 'attributes.effort': 'high' } }, { terms: { 'attributes.model': ['a'] } }, { prefix: { 'attributes.model': 'c' } }, { wildcard: { 'attributes.effort.keyword': 'h*' } }, { match: { 'attributes.effort': 'high' } }, { exists: { field: 'attributes.effort' } }] } },
      sort: [{ 'attributes.model': 'asc' }, 'attributes.effort'],
      aggs: { e: { terms: { field: 'attributes.effort' }, aggs: { c: { sum: { field: 'attributes.cost_usd' } } } }, f: { filter: { exists: { field: 'attributes.effort' } } } },
      runtime_mappings: { x: { type: 'keyword', script: { source: "emit(doc['attributes.effort'].value)" } } },
    }

    expect(useKeywordFields(body, fields)).toEqual({
      query: { bool: { filter: [{ term: { 'attributes.effort.keyword': 'high' } }, { terms: { 'attributes.model.keyword': ['a'] } }, { prefix: { 'attributes.model.keyword': 'c' } }, { wildcard: { 'attributes.effort.keyword': 'h*' } }, { match: { 'attributes.effort': 'high' } }, { exists: { field: 'attributes.effort' } }] } },
      sort: [{ 'attributes.model.keyword': 'asc' }, 'attributes.effort.keyword'],
      aggs: { e: { terms: { field: 'attributes.effort.keyword' }, aggs: { c: { sum: { field: 'attributes.cost_usd' } } } }, f: { filter: { exists: { field: 'attributes.effort' } } } },
      runtime_mappings: body.runtime_mappings,
    })
  })

  test('型はインデックスごとに並べ、全インデックスで同じなら型だけにする', () => {
    expect(describeTypes({ keyword: {} })).toBe('keyword')
    expect(describeTypes({ long: { indices: ['.ds-logs-generic.otel-default-2026.11.20-000006'] }, text: { indices: ['x'] }, unmapped: { indices: ['y'] } })).toBe('long(2026.11.20-000006) / text(x)')
  })
})
