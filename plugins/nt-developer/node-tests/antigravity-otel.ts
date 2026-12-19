import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { parseAgyRateLimits } from '../.antigravity-plugins/nt-guards/scripts/otel-export.ts'

const execFileAsync = promisify(execFile)

const here = fileURLToPath(new URL('.', import.meta.url))
const scriptsDir = resolve(here, '../.antigravity-plugins/nt-guards/scripts')
const hookScript = join(scriptsDir, 'otel-hook.ts')
const searchScript = join(scriptsDir, 'otel-search.ts')

function startMockEs(handler) {
  return new Promise(resolveServer => {
    const server = createServer((req, res) => {
      const chunks = []
      req.on('data', c => chunks.push(c))
      req.on('end', () => {
        const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null
        const out = handler({ method: req.method, url: req.url, body })
        res.writeHead(out.status ?? 200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(out.body ?? { result: 'created' }))
      })
    })
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolveServer({ server, url: `http://127.0.0.1:${addr.port}` })
    })
  })
}

function runHook(payload, env = {}) {
  return new Promise((resolveOut, rejectOut) => {
    const child = execFile(process.execPath, [hookScript], { encoding: 'utf8', env: { ...process.env, ...env } }, (err, stdout) => {
      if (err) rejectOut(err)
      else resolveOut(stdout)
    })
    child.stdin.end(JSON.stringify(payload))
  })
}

test('transcript の USER_INPUT を作業中に届いた分も含めて user_prompt として送り、秘密を伏せ、重複して送らない', async () => {
  const received = []
  const { server, url } = await startMockEs(req => {
    received.push(req)
    return { status: 201, body: { result: 'created' } }
  })
  const dir = mkdtempSync(join(tmpdir(), 'nt-otel-test-'))
  const transcript = join(dir, 'transcript.jsonl')
  try {
    const fakeToken = ['ghp', 'a'.repeat(36)].join('_')
    const request = text => `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-16T08:44:57+09:00.\n</ADDITIONAL_METADATA>`
    const lines = [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-15T23:44:20Z', content: request(`トークンは ${fakeToken} です`) },
      { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-a', created_at: '2026-12-15T23:44:21Z', input_tokens: 100, output_tokens: 10, cache_read_tokens: 0 },
    ]
    writeFileSync(transcript, lines.map(l => JSON.stringify(l)).join('\n') + '\n', 'utf8')
    // 切り詰められていない本文は transcript_full.jsonl から読む
    const midTurn = { step_index: 2, type: 'USER_INPUT', created_at: '2026-12-15T23:44:57Z', content: request('作業中に届いた発言') }
    writeFileSync(join(dir, 'transcript_full.jsonl'), [...lines, midTurn].map(l => JSON.stringify(l)).join('\n') + '\n', 'utf8')

    const base = {
      hookEventName: 'PreInvocation',
      conversationId: 'conv-1',
      artifactDirectoryPath: dir,
      transcriptPath: transcript,
      cwd: resolve(here, '../../..'),
      modelName: 'gemini-test',
    }
    const env = { NT_OTEL_ES_URL: url, NT_OTEL_STATE_DIR: dir, NT_OTEL_DISABLE_RATE_LIMITS: '1' }
    assert.equal(await runHook(base, env), '{}')
    assert.equal(await runHook({ ...base, hookEventName: 'Stop' }, env), '{}')

    const prompts = received.filter(r => r.body?.event_name === 'user_prompt')
    assert.deepEqual(
      prompts.map(r => [r.method, r.url]),
      [
        ['PUT', '/logs-generic.otel-default/_create/conv-1%3A0'],
        ['PUT', '/logs-generic.otel-default/_create/conv-1%3A2'],
      ],
    )
    const [first, midDoc] = prompts.map(r => r.body)
    assert.equal(first['@timestamp'], '2026-12-15T23:44:20Z')
    assert.equal(first.resource.attributes['service.name'], 'antigravity')
    assert.equal(first.resource.attributes.project, 'nt-kit')
    assert.equal(first.attributes['session.id'], 'conv-1')
    assert.equal(first.attributes['prompt.id'], 'conv-1:0')
    assert.equal(first.attributes.query_source, 'repl_main_thread')
    assert.equal(first.attributes.prompt, 'トークンは [REDACTED:gh-token] です')
    assert.equal(first.attributes.prompt_length, String(first.attributes.prompt.length))
    assert.equal(midDoc['@timestamp'], '2026-12-15T23:44:57Z')
    assert.equal(midDoc.attributes.prompt, '作業中に届いた発言')
    assert.equal(midDoc.attributes['prompt.id'], 'conv-1:2')

    // 送った分は次の hook で送り直さない
    const count = received.length
    assert.equal(await runHook(base, env), '{}')
    assert.equal(received.filter(r => r.url.includes('/_create/')).length, received.slice(0, count).filter(r => r.url.includes('/_create/')).length)
  } finally {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('PLANNER_RESPONSE ごとに Claude Code と同じ属性名の api_request を、直前の発言の prompt.id 付きで送る', async () => {
  const received = []
  const { server, url } = await startMockEs(req => {
    received.push(req)
    // 既にある文書は 409 を返す。書けた扱いにして先へ進む
    if (req.url.endsWith('/_create/conv-api%3A1')) return { status: 409, body: {} }
    return { status: 201, body: { result: 'created' } }
  })
  const dir = mkdtempSync(join(tmpdir(), 'nt-otel-api-'))
  const transcript = join(dir, 'transcript.jsonl')
  try {
    const lines = [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-15T23:44:20Z', content: '<USER_REQUEST>\n調べて\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-a', created_at: '2026-12-15T23:44:21Z', input_tokens: 25356, cache_read_tokens: 0, output_tokens: 1057, tool_calls: [{ name: 'run_command' }] },
      { step_index: 2, type: 'GENERIC', created_at: '2026-12-15T23:44:32Z', content: 'ok' },
      { step_index: 3, type: 'PLANNER_RESPONSE', model: 'gemini-a', created_at: '2026-12-15T23:44:42Z', input_tokens: 3092, cache_read_tokens: 27133, output_tokens: 4156, content: '調べました' },
      { step_index: 4, type: 'USER_INPUT', created_at: '2026-12-15T23:44:57Z', content: '<USER_REQUEST>\n続けて\n</USER_REQUEST>' },
      { step_index: 5, type: 'PLANNER_RESPONSE', model: 'gemini-b', created_at: '2026-12-15T23:45:13Z', input_tokens: 4344, cache_read_tokens: 30223, output_tokens: 400, content: 'はい' },
    ]
    writeFileSync(transcript, lines.map(l => JSON.stringify(l)).join('\n') + '\n', 'utf8')
    const payload = { hookEventName: 'Stop', conversationId: 'conv-api', artifactDirectoryPath: dir, transcriptPath: transcript, cwd: resolve(here, '../../..'), modelName: 'auto' }
    assert.equal(await runHook(payload, { NT_OTEL_ES_URL: url, NT_OTEL_STATE_DIR: dir, NT_OTEL_DISABLE_RATE_LIMITS: '1' }), '{}')

    const requests = received.filter(r => r.body?.event_name === 'api_request')
    assert.deepEqual(
      requests.map(r => r.url),
      ['/logs-generic.otel-default/_create/conv-api%3A1', '/logs-generic.otel-default/_create/conv-api%3A3', '/logs-generic.otel-default/_create/conv-api%3A5'],
    )
    const { 'host.arch': _a, 'os.type': _o, 'os.version': _v, ...resource } = requests[1].body.resource.attributes
    assert.deepEqual(resource, { 'service.name': 'antigravity', project: 'nt-kit' })
    assert.deepEqual(requests[1].body.attributes, {
      'session.id': 'conv-api',
      model: 'gemini-a',
      query_source: 'repl_main_thread',
      'prompt.id': 'conv-api:0',
      input_tokens: 3092,
      output_tokens: 4156,
      cache_read_tokens: 27133,
    })
    assert.equal(requests[1].body['@timestamp'], '2026-12-15T23:44:42Z')
    assert.equal('cost_usd' in requests[1].body.attributes, false)
    assert.equal(requests[2].body.attributes['prompt.id'], 'conv-api:4')
    assert.equal(requests[2].body.attributes.model, 'gemini-b')
    const prompt = received.find(r => r.body?.event_name === 'user_prompt' && r.body.attributes.prompt === '続けて')
    assert.equal(prompt.body.attributes['prompt.id'], 'conv-api:4')
  } finally {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Stop で transcript.jsonl から新しい PLANNER_RESPONSE だけを抽出して送信する', async () => {
  const received = []
  const { server, url } = await startMockEs(req => {
    if (req.body?.event_name === 'assistant_response') received.push(req)
    return { status: 201, body: { result: 'created' } }
  })
  const dir = mkdtempSync(join(tmpdir(), 'nt-otel-stop-'))
  const transcript = join(dir, 'transcript.jsonl')
  try {
    const lines = [
      { step_index: 0, type: 'USER_INPUT', content: 'hello' },
      { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-a', tool_calls: [{ name: 'read_file' }] },
      { step_index: 2, type: 'PLANNER_RESPONSE', model: 'gemini-a', created_at: '2026-12-14T07:00:00Z', content: '最初の返答です' },
    ]
    writeFileSync(transcript, lines.map(l => JSON.stringify(l)).join('\n') + '\n', 'utf8')

    const payload = {
      hookEventName: 'Stop',
      conversationId: 'conv-2',
      artifactDirectoryPath: dir,
      transcriptPath: transcript,
      cwd: dir,
      modelName: 'auto',
    }
    const env = { NT_OTEL_ES_URL: url, NT_OTEL_STATE_DIR: dir, NT_OTEL_DISABLE_RATE_LIMITS: '1' }
    assert.equal(await runHook(payload, env), '{}')
    assert.equal(received.length, 1)
    assert.equal(received[0].body.event_name, 'assistant_response')
    assert.equal(received[0].body.attributes.response, '最初の返答です')
    assert.equal(received[0].body.attributes.model, 'gemini-a')

    // 新しい返答を追記すると増分だけ送る
    writeFileSync(
      transcript,
      [...lines, { step_index: 5, type: 'PLANNER_RESPONSE', model: 'gemini-a', created_at: '2026-12-14T07:01:00Z', content: '2回目の返答です' }]
        .map(l => JSON.stringify(l))
        .join('\n') + '\n',
      'utf8',
    )
    assert.equal(await runHook(payload, env), '{}')
    assert.equal(received.length, 2)
    assert.equal(received[1].body.attributes.response, '2回目の返答です')
  } finally {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Stop でツール呼び出しターンを含む全 PLANNER_RESPONSE のトークン消費を antigravity-usage へ重複なく記録する', async () => {
  const received = []
  let templateExists = false
  const { server, url } = await startMockEs(req => {
    received.push(req)
    if (req.url === '/_index_template/antigravity-usage') {
      if (req.method === 'GET') return { status: templateExists ? 200 : 404, body: {} }
      if (req.method === 'PUT') {
        templateExists = true
        return { status: 200, body: { acknowledged: true } }
      }
    }
    return { status: 201, body: { result: 'created' } }
  })
  const dir = mkdtempSync(join(tmpdir(), 'nt-otel-usage-'))
  const transcript = join(dir, 'transcript.jsonl')
  try {
    const lines = [
      { step_index: 0, type: 'USER_INPUT', content: '調べて' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-high',
        created_at: '2026-12-14T08:00:01Z',
        input_tokens: 1000,
        cache_read_tokens: 0,
        output_tokens: 120,
        tool_calls: [{ name: 'read_file' }],
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-high',
        created_at: '2026-12-14T08:00:10Z',
        input_tokens: 500,
        cache_read_tokens: 1000,
        output_tokens: 240,
        content: '調べました',
      },
    ]
    writeFileSync(transcript, lines.map(l => JSON.stringify(l)).join('\n') + '\n', 'utf8')

    const payload = {
      hookEventName: 'Stop',
      conversationId: 'conv-usage',
      artifactDirectoryPath: dir,
      transcriptPath: transcript,
      cwd: resolve(here, '../../..'),
      modelName: 'gemini-4-neon-high',
    }
    const env = { NT_OTEL_ES_URL: url, NT_OTEL_STATE_DIR: dir, NT_OTEL_DISABLE_RATE_LIMITS: '1' }

    assert.equal(await runHook(payload, env), '{}')
    const usageReqs = received.filter(r => r.url.startsWith('/antigravity-usage/_doc/'))
    const logReqs = received.filter(r => r.url === '/logs-generic.otel-default/_doc')
    const tplPutReqs = received.filter(r => r.method === 'PUT' && r.url === '/_index_template/antigravity-usage')
    assert.equal(tplPutReqs.length, 1)
    assert.equal(logReqs.length, 1)
    assert.equal(usageReqs.length, 2)
    assert.equal(usageReqs[0].method, 'PUT')
    assert.equal(usageReqs[0].url, '/antigravity-usage/_doc/conv-usage%3A1')
    assert.deepEqual(usageReqs[0].body, {
      '@timestamp': '2026-12-14T08:00:01Z',
      project: 'nt-kit',
      'session.id': 'conv-usage',
      step_index: 1,
      model: 'gemini-4-neon-high',
      input_tokens: 1000,
      output_tokens: 120,
      cache_read_tokens: 0,
    })
    assert.equal(usageReqs[1].url, '/antigravity-usage/_doc/conv-usage%3A2')
    assert.equal(usageReqs[1].body.cache_read_tokens, 1000)

    // 同じ内容で再度 Stop しても重複送信しない
    const countAfterFirst = received.length
    assert.equal(await runHook(payload, env), '{}')
    assert.equal(received.length, countAfterFirst)

    // テキスト返答が無いツール呼び出しだけの増分ターンでも antigravity-usage へ記録される
    writeFileSync(
      transcript,
      [
        ...lines,
        {
          step_index: 5,
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-high',
          created_at: '2026-12-14T08:01:00Z',
          input_tokens: 300,
          cache_read_tokens: 1500,
          output_tokens: 80,
          tool_calls: [{ name: 'run_command' }],
        },
      ]
        .map(l => JSON.stringify(l))
        .join('\n') + '\n',
      'utf8',
    )
    assert.equal(await runHook(payload, env), '{}')
    const newUsageReqs = received.slice(countAfterFirst).filter(r => r.url.startsWith('/antigravity-usage/_doc/'))
    const newTplReqs = received.slice(countAfterFirst).filter(r => r.url === '/_index_template/antigravity-usage')
    assert.equal(newTplReqs.length, 0)
    assert.equal(newUsageReqs.length, 1)
    assert.equal(newUsageReqs[0].url, '/antigravity-usage/_doc/conv-usage%3A5')
    assert.equal(newUsageReqs[0].body.input_tokens, 300)
    assert.equal(newUsageReqs[0].body.cache_read_tokens, 1500)
  } finally {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('parseAgyRateLimits は Gemini の 5時間枠・7日枠の使用率 % とリセット時刻だけを取り出す', () => {
  const sample = JSON.stringify({
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.9073929, reset_time: '2026-12-21T03:40:14Z' },
              { id: 'gemini-5h', window: '5h', remaining_fraction: 0.9512743, reset_time: '2026-12-14T13:40:14Z' },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.5, reset_time: '2026-12-20T00:00:00Z' },
              { id: '3p-5h', window: '5h', remaining_fraction: 0.25 },
            ],
          },
        ],
      },
    },
  })
  assert.deepEqual(parseAgyRateLimits(sample), {
    five_hour: { used_percentage: 4.87, resets_at: '2026-12-14T13:40:14.000Z' },
    seven_day: { used_percentage: 9.26, resets_at: '2026-12-21T03:40:14.000Z' },
  })
  assert.equal(parseAgyRateLimits('not json'), undefined)
  assert.equal(
    parseAgyRateLimits(JSON.stringify({ command: { data: { groups: [{ name: 'Claude and GPT models', buckets: [{ id: '3p-5h', window: '5h', remaining_fraction: 0.5 }] }] } } })),
    undefined,
  )
})

test('Stop から非同期で利用枠を antigravity-rate-limits と claude-rate-limits（Claude Code と同じ形）へ記録し、エージェントを待たせず、5分以内の連続実行はスロットルする', async () => {
  const received = []
  let templateExists = false
  let resolveRecorded
  const recordedPromise = new Promise(r => {
    resolveRecorded = r
  })
  let resolveShared
  const sharedPromise = new Promise(r => {
    resolveShared = r
  })
  const { server, url } = await startMockEs(req => {
    received.push(req)
    if (req.url === '/_index_template/antigravity-rate-limits') {
      if (req.method === 'GET') return { status: templateExists ? 200 : 404, body: {} }
      if (req.method === 'PUT') {
        templateExists = true
        return { status: 200, body: { acknowledged: true } }
      }
    }
    if (req.url === '/antigravity-rate-limits/_doc') {
      resolveRecorded(req)
    }
    if (req.url === '/claude-rate-limits/_doc') {
      resolveShared(req)
    }
    if (req.url === '/_index_template/claude-rate-limits' && req.method === 'GET') return { status: 404, body: {} }
    return { status: 201, body: { result: 'created' } }
  })
  const dir = mkdtempSync(join(tmpdir(), 'nt-otel-rl-'))
  const fakeAgy = join(dir, 'fake-agy.sh')
  const callLog = join(dir, 'agy-calls.log')
  writeFileSync(
    fakeAgy,
    `#!/bin/bash
echo called >> "${callLog}"
sleep 0.4
cat <<'JSON'
{"command":{"data":{"groups":[{"name":"Gemini Models","buckets":[{"id":"gemini-weekly","window":"weekly","remaining_fraction":0.88,"reset_time":"2026-12-21T03:40:14Z"},{"id":"gemini-5h","window":"5h","remaining_fraction":0.92,"reset_time":"2026-12-14T13:40:14Z"}]}]}}}
JSON
`,
    'utf8',
  )
  chmodSync(fakeAgy, 0o755)
  try {
    const payload = {
      hookEventName: 'Stop',
      conversationId: 'conv-rl',
      artifactDirectoryPath: dir,
      cwd: resolve(here, '../../..'),
      modelName: 'gemini-4-neon-high',
    }
    const env = {
      NT_OTEL_ES_URL: url,
      NT_OTEL_STATE_DIR: dir,
      NT_OTEL_AGY: fakeAgy,
    }

    const startedAt = Date.now()
    assert.equal(await runHook(payload, env), '{}')
    const hookElapsedMs = Date.now() - startedAt
    // fake-agy は 400ms スリープするが、Stop フック自体は待たずに返る
    assert.ok(hookElapsedMs < 400, `Stop hook took ${hookElapsedMs}ms (expected non-blocking)`)

    // バックグラウンドプロセスが ES へ記録するのを待つ
    const req = await Promise.race([
      recordedPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('timed out waiting for rate-limits')), 5_000)),
    ])
    assert.equal(req.body.project, 'nt-kit')
    assert.equal(req.body['session.id'], 'conv-rl')
    assert.equal(req.body.model, 'gemini-4-neon-high')
    assert.deepEqual(req.body.five_hour, { used_percentage: 8, resets_at: '2026-12-14T13:40:14.000Z' })
    assert.deepEqual(req.body.seven_day, { used_percentage: 12, resets_at: '2026-12-21T03:40:14.000Z' })

    const shared = await Promise.race([sharedPromise, new Promise((_, reject) => setTimeout(() => reject(new Error('timed out waiting for claude-rate-limits')), 5_000))])
    const { '@timestamp': at, ...sharedBody } = shared.body
    assert.ok(!Number.isNaN(Date.parse(at)))
    assert.deepEqual(sharedBody, {
      project: 'nt-kit',
      session_id: 'conv-rl',
      model: 'gemini-4-neon-high',
      service: 'antigravity',
      five_hour: { used_percentage: 8, resets_at: Date.parse('2026-12-14T13:40:14Z') / 1000 },
      seven_day: { used_percentage: 12, resets_at: Date.parse('2026-12-21T03:40:14Z') / 1000 },
    })
    // Claude Code と同じテンプレートを置き、既存の索引にも service の型を足す
    assert.ok(received.some(r => r.method === 'PUT' && r.url === '/_index_template/claude-rate-limits' && r.body.template.mappings.properties.service.type === 'keyword'))
    assert.ok(received.some(r => r.method === 'PUT' && r.url === '/claude-rate-limits/_mapping'))

    // 5分以内の 2 回目の Stop ではスロットルされ、agy を再実行しない
    assert.equal(await runHook(payload, env), '{}')
    await new Promise(r => setTimeout(r, 600))
    const rlReqs = received.filter(r => r.url === '/antigravity-rate-limits/_doc' || r.url === '/claude-rate-limits/_doc')
    assert.equal(rlReqs.length, 2)
  } finally {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Elasticsearch が落ちていてもエラー終了せず {} を返す', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nt-otel-down-'))
  try {
    writeFileSync(
      join(dir, 'transcript.jsonl'),
      `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'test' })}\n${JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', input_tokens: 1, content: 'ok' })}\n`,
      'utf8',
    )
    const out = await runHook(
      {
        hookEventName: 'Stop',
        conversationId: 'conv-down',
        artifactDirectoryPath: dir,
        transcriptPath: join(dir, 'transcript.jsonl'),
        cwd: dir,
      },
      { NT_OTEL_ES_URL: 'http://127.0.0.1:1', NT_OTEL_STATE_DIR: dir, NT_OTEL_DISABLE_RATE_LIMITS: '1' },
    )
    assert.equal(out, '{}')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('otel-search.ts の search と session が整形結果を返す', async () => {
  const { server, url } = await startMockEs(req => {
    assert.equal(req.url, '/logs-generic.otel-default/_search')
    if (req.body.highlight) {
      return {
        body: {
          hits: {
            hits: [
              {
                _source: {
                  '@timestamp': '2026-12-14T07:00:00.000Z',
                  attributes: { 'session.id': 'sess-1' },
                  resource: { attributes: { 'service.name': 'antigravity', project: 'nt-kit' } },
                },
                highlight: { 'attributes.prompt': ['これは <em>テスト</em> の発言です'] },
              },
            ],
          },
        },
      }
    }
    return {
      body: {
        hits: {
          hits: [
            {
              _source: {
                '@timestamp': '2026-12-14T07:00:00.000Z',
                event_name: 'user_prompt',
                attributes: { prompt: 'こんにちは' },
                resource: { attributes: { 'service.name': 'antigravity', project: 'nt-kit' } },
              },
            },
            {
              _source: {
                '@timestamp': '2026-12-14T07:00:05.000Z',
                event_name: 'assistant_response',
                attributes: { response: 'はい、こんにちは' },
                resource: { attributes: { 'service.name': 'antigravity', project: 'nt-kit' } },
              },
            },
          ],
        },
      },
    }
  })

  try {
    const { stdout: searchOut } = await execFileAsync(process.execPath, [searchScript, 'search', 'テスト', '--service', 'antigravity'], {
      encoding: 'utf8',
      env: { ...process.env, NT_OTEL_ES_URL: url },
    })
    assert.ok(searchOut.includes('antigravity | sess-1 | nt-kit | 発言 | これは 【テスト】 の発言です'))

    const { stdout: sessionOut } = await execFileAsync(process.execPath, [searchScript, 'session', 'sess-1'], {
      encoding: 'utf8',
      env: { ...process.env, NT_OTEL_ES_URL: url },
    })
    assert.ok(sessionOut.includes('USER\nこんにちは'))
    assert.ok(sessionOut.includes('ASSISTANT\nはい、こんにちは'))
  } finally {
    server.close()
  }
})
