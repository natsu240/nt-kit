import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { extraResult, parseInput, updatedRange } from '../.antigravity-plugins/nt-guards/scripts/doc-search.ts'
import { handle } from '../.antigravity-plugins/nt-guards/scripts/mcp-stdio.ts'

const here = fileURLToPath(new URL('.', import.meta.url))
const entry = resolve(here, '../.antigravity-plugins/nt-guards/scripts/doc-search-mcp.ts')

test('引数を確かめ、検索語を4つまでにし、日付の形の誤りは直し方を返す', () => {
  assert.deepEqual(parseInput({ keywords: ['a', ' ', 'b', 'c', 'd', 'e'], from: '2026-12-01' }), { keywords: ['a', 'b', 'c', 'd'], from: '2026-12-01' })
  assert.equal(parseInput({ keywords: [] }), 'keywords に検索語を1つ以上渡せ')
  assert.equal(parseInput({ keywords: ['a'], to: '12/01' }), 'from・to は YYYY-MM-DD で渡せ')
})

test('gh search の期間を from・to から組む', () => {
  assert.deepEqual(updatedRange('2026-12-01', '2026-12-10'), ['--updated', '2026-12-01..2026-12-10'])
  assert.deepEqual(updatedRange('2026-12-01'), ['--updated', '>=2026-12-01'])
  assert.deepEqual(updatedRange(undefined, '2026-12-10'), ['--updated', '<=2026-12-10'])
  assert.deepEqual(updatedRange(), [])
})

test('足された情報源の結果は、URL の重複を除いて3件にし、秘密の値がありそうな資料に印を付ける', () => {
  const hits = [
    { title: 'a', url: 'u1' },
    { title: 'a', url: 'u1' },
    { title: 'API キーの置き場所', url: 'u2' },
    { title: 'c', url: 'u3' },
    { title: 'd', url: 'u4' },
  ]
  const r = extraResult({ source: 'slackPrivate', label: 'Slack', open: 'slack_read_thread', hits, private: true })
  assert.deepEqual(
    r.docs.map(d => d.url),
    ['u1', 'u2', 'u3'],
  )
  assert.equal(r.docs[1].secret, true)
  assert.equal(r.private, true)
})

test('MCP の initialize・tools/list・未知のツール・通知に答える', async () => {
  const tool = { name: 'doc_search', description: 'd', inputSchema: { type: 'object' }, call: async () => 'ok' }
  const info = { name: 'n', version: '1' }
  const init = await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }, info, [tool])
  assert.equal(init.result.protocolVersion, '2025-03-26')
  const list = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, info, [tool])
  assert.deepEqual(
    list.result.tools.map(t => t.name),
    ['doc_search'],
  )
  assert.equal((await handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'x' } }, info, [tool])).error.code, -32602)
  assert.equal(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' }, info, [tool]), undefined)
})

const FAKE_GOOGLE = `
import { createInterface } from 'node:readline'
const answers = {
  search_drive_files: "Found 1 files for me@example.com matching 'x':\\n- Name: \\"仕様書\\" (ID: 1, Type: application/vnd.google-apps.document, Modified: 2026-12-01T00:00:00Z) Link: https://docs.google.com/document/d/doc1/edit",
  search_gmail_messages: 'Found 1 messages:\\n  1. Message ID: m1\\n     Subject: 件名\\n     From: A\\n     Web Link: https://mail.google.com/mail/#all/m1\\n',
  search_messages: "No messages found for 'x'.",
}
createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line)
  if (m.id === undefined) return
  if (m.params?.arguments?.user_google_email !== undefined && m.params.arguments.user_google_email !== 'me@example.com') throw new Error('account')
  const result = m.method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: {} } : { content: [{ type: 'text', text: answers[m.params.name] }] }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n')
})
`

const EXTRA_SOURCE = `
export async function searchSources(search) {
  return [
    { source: 'notion', label: 'Notion', open: 'notion-fetch', hits: [{ title: search.keywords.join(','), url: 'https://notion.so/p1' }] },
    { source: 'slack', label: 'Slack', open: 'slack_read_thread', hits: [], error: 'トークンが無い' },
  ]
}
`

function startMockEs() {
  return new Promise(resolveServer => {
    const server = createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        const hit = { _source: { '@timestamp': '2026-12-01T01:00:00Z', attributes: { 'session.id': 'aaaaaaaa-1111' }, resource: { attributes: { project: 'repo', 'service.name': 'antigravity' } } }, highlight: { 'attributes.prompt': ['<em>査定</em>の話'] } }
        res.end(JSON.stringify({ hits: { hits: [hit] } }))
      })
    })
    server.listen(0, '127.0.0.1', () => resolveServer({ server, url: `http://127.0.0.1:${server.address().port}` }))
  })
}

function callServer(env, lines) {
  return new Promise((resolveOut, rejectOut) => {
    const child = execFile(process.execPath, [entry], { encoding: 'utf8', env: { ...process.env, ...env }, timeout: 60_000 }, (err, stdout) => (err ? rejectOut(err) : resolveOut(stdout)))
    child.stdin.end(lines.map(l => JSON.stringify(l)).join('\n') + '\n')
  })
}

test('1回の呼び出しで、Google・GitHub・過去の会話と足された情報源を並列に探して1つの本文で返す', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nt-doc-search-'))
  const { server, url } = await startMockEs()
  try {
    const home = join(dir, 'home')
    mkdirSync(join(home, '.google_workspace_mcp/credentials'), { recursive: true })
    writeFileSync(join(home, '.google_workspace_mcp/credentials/me@example.com.json'), '{}')
    writeFileSync(join(dir, 'google.mjs'), FAKE_GOOGLE)
    const bin = join(dir, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'gh'), `#!/bin/sh\necho '[{"title":"査定の PR","url":"https://github.com/o/r/pull/1","body":"本文","state":"MERGED"}]'\n`)
    chmodSync(join(bin, 'gh'), 0o755)
    const plugins = join(dir, 'plugins')
    mkdirSync(join(plugins, 'nt-extra/scripts'), { recursive: true })
    writeFileSync(join(plugins, 'nt-extra/scripts/doc-search-source.ts'), EXTRA_SOURCE)

    const out = await callServer(
      {
        HOME: home,
        PATH: `${bin}:${process.env.PATH}`,
        NT_OTEL_ES_URL: url,
        NT_ANTIGRAVITY_PLUGINS_DIR: plugins,
        NT_INTERNAL_SEARCH_GOOGLE_COMMAND: `${process.execPath} ${join(dir, 'google.mjs')}`,
      },
      [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'doc_search', arguments: { keywords: ['査定'] } } },
      ],
    )
    const reply = JSON.parse(out.trim().split('\n').at(-1))
    const text = reply.result.content[0].text
    assert.match(text, /探した情報源: Notion 1 件 \/ Slack 失敗 \/ Google ドキュメント 1 件 \/ Google Drive（ドキュメント以外） 1 件 \/ Gmail 1 件 \/ Google Chat 0 件 \/ GitHub 1 件 \/ 過去の会話 1 件/)
    assert.match(text, /- Slack: トークンが無い/)
    assert.match(text, /- 仕様書（更新 2026-12-01） https:\/\/docs\.google\.com\/document\/d\/doc1\/edit/)
    assert.match(text, /- 査定の PR（merged） https:\/\/github\.com\/o\/r\/pull\/1/)
    assert.match(text, /- antigravity repo 2026-12-01 10:00 session:aaaaaaaa-1111\n {2}【査定】の話/)
    assert.match(text, /開き方: run_command で gh issue view/)
  } finally {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
