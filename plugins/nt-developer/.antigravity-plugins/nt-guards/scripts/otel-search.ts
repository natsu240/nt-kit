#!/usr/bin/env node
// ローカルの Elasticsearch（logs-generic.otel-default、kuromoji 対応）から
// Claude Code と Antigravity 両方の過去会話を検索・閲覧する CLI。

const ES_URL = (process.env.NT_OTEL_ES_URL || 'http://127.0.0.1:9200').replace(/\/+$/, '')
const LOG_INDEX = 'logs-generic.otel-default'
const SNIPPET_LENGTH = 200
const SESSION_OUTPUT_LIMIT = 40_000

const MAIN_QUERY_SOURCE = {
  bool: {
    should: [
      { prefix: { 'attributes.query_source.keyword': 'repl_main_thread' } },
      { term: { 'attributes.query_source.keyword': 'sdk' } },
    ],
    minimum_should_match: 1,
  },
}

const TARGETS = {
  prompt: { label: '発言', field: 'attributes.prompt', filter: [{ term: { event_name: 'user_prompt' } }] },
  response: { label: '返事', field: 'attributes.response', filter: [{ term: { event_name: 'assistant_response' } }, MAIN_QUERY_SOURCE] },
  answer: {
    label: 'Askの答え',
    field: 'attributes.tool_input',
    filter: [{ term: { event_name: 'tool_result' } }, { term: { 'attributes.tool_name.keyword': 'AskUserQuestion' } }],
  },
}

function toTimestampMs(raw) {
  const s = String(raw ?? '')
  return /^\d+(\.\d+)?$/.test(s) ? Number(s) : Date.parse(s)
}

function jstMinute(ms) {
  if (!Number.isFinite(ms)) return '?'
  const d = new Date(ms + 9 * 60 * 60 * 1000)
  const pad = n => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`
}

function emphasize(text) {
  return String(text ?? '')
    .replaceAll('<em>', '【')
    .replaceAll('</em>', '】')
    .replace(/\s+/g, ' ')
    .replace(/】([\s\-_./:]*)【/g, '$1')
}

async function esSearch(body) {
  const res = await fetch(`${ES_URL}/${LOG_INDEX}/_search`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  })
  if (!res.ok) {
    throw new Error(`Elasticsearch error ${res.status}: ${(await res.text()).slice(0, 300)}`)
  }
  return res.json()
}

function parseFlags(args) {
  const positional = []
  const flags = {}
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a.startsWith('--')) {
      const key = a.slice(2)
      if (['all-words', 'by-session'].includes(key)) {
        flags[key] = true
      } else {
        flags[key] = args[++i]
      }
    } else {
      positional.push(a)
    }
  }
  return { positional, flags }
}

/** 当たった発言を1件ずつ返す。from・to は YYYY-MM-DD（JST）。 */
export async function searchHits(keyword, flags = {}) {
  const targetList = flags.target && TARGETS[flags.target] ? [TARGETS[flags.target]] : Object.values(TARGETS)
  const filters = []
  if (flags.project) filters.push({ term: { 'resource.attributes.project.keyword': flags.project } })
  if (flags.service) filters.push({ term: { 'resource.attributes.service.name.keyword': flags.service } })
  const range = {}
  const days = Number(flags.days)
  if (flags.days && Number.isFinite(days) && days > 0) range.gte = `now-${days}d`
  if (flags.from) range.gte = `${flags.from}T00:00:00+09:00`
  if (flags.to) range.lte = `${flags.to}T23:59:59+09:00`
  if (Object.keys(range).length > 0) filters.push({ range: { '@timestamp': range } })

  const size = Math.min(100, Math.max(1, Number(flags.limit) || 20))
  const bySession = Boolean(flags['by-session'])
  const allWords = Boolean(flags['all-words'])

  const body = {
    size,
    query: {
      bool: {
        should: targetList.map(t => ({
          bool: {
            filter: t.filter,
            must: [{ match: { [t.field]: allWords ? { query: keyword, operator: 'and' } : keyword } }],
          },
        })),
        minimum_should_match: 1,
        ...(filters.length > 0 ? { filter: filters } : {}),
      },
    },
    ...(bySession ? { sort: [{ '@timestamp': 'desc' }], collapse: { field: 'attributes.session.id.keyword' } } : {}),
    highlight: {
      fields: Object.fromEntries(targetList.map(t => [t.field, { fragment_size: SNIPPET_LENGTH, number_of_fragments: 1 }])),
    },
    _source: ['@timestamp', 'attributes.session.id', 'resource.attributes.project', 'resource.attributes.service.name'],
  }

  const data = await esSearch(body)

  return (data.hits?.hits ?? []).map(h => {
    const src = h._source ?? {}
    const resAttrs = src.resource?.attributes ?? {}
    const target = targetList.find(t => h.highlight?.[t.field] !== undefined)

    return {
      at: jstMinute(toTimestampMs(src['@timestamp'])),
      service: resAttrs['service.name'] ?? '?',
      session: src.attributes?.['session.id'] ?? '?',
      project: resAttrs.project ?? '?',
      kind: target?.label ?? '?',
      snippet: emphasize(h.highlight?.[target?.field ?? '']?.[0] ?? ''),
    }
  })
}

export async function runSearch(keyword, flags = {}) {
  const hits = await searchHits(keyword, flags)
  if (hits.length === 0) return `「${keyword}」に一致する過去会話は見つからなかった。`

  const lines = hits.map(h => `${h.at} | ${h.service} | ${h.session} | ${h.project} | ${h.kind} | ${h.snippet}`)
  const order = flags['by-session'] ? '新しい順、1セッション1件' : '関連度順'
  return [`「${keyword}」の検索結果（${order}、${hits.length}件。日時 JST | サービス | セッション | プロジェクト | 種類 | 抜粋）:`, ...lines].join('\n')
}

export async function runSession(sessionId, flags = {}) {
  const limit = Math.min(200, Math.max(1, Number(flags.limit) || 80))
  const data = await esSearch({
    size: limit,
    sort: [{ '@timestamp': 'asc' }],
    query: {
      bool: {
        filter: [
          { term: { 'attributes.session.id.keyword': sessionId } },
          {
            bool: {
              should: [
                { term: { event_name: 'user_prompt' } },
                { bool: { filter: [{ term: { event_name: 'assistant_response' } }, MAIN_QUERY_SOURCE] } },
              ],
              minimum_should_match: 1,
            },
          },
        ],
      },
    },
    _source: ['@timestamp', 'event_name', 'attributes.prompt', 'attributes.response', 'resource.attributes.service.name', 'resource.attributes.project'],
  })

  const hits = data.hits?.hits ?? []
  if (hits.length === 0) return `セッション ${sessionId} の発言は見つからなかった。`

  const firstRes = hits[0]._source?.resource?.attributes ?? {}
  const header = `セッション ${sessionId}（service=${firstRes['service.name'] ?? '?'}, project=${firstRes.project ?? '?'}, ${hits.length}件）:`
  const lines = [header]
  let totalLen = header.length

  for (let i = 0; i < hits.length; i++) {
    const src = hits[i]._source ?? {}
    const attrs = src.attributes ?? {}
    const speaker = src.event_name === 'user_prompt' ? 'USER' : 'ASSISTANT'
    const text = String(src.event_name === 'user_prompt' ? attrs.prompt ?? '' : attrs.response ?? '').trim()
    if (!text) continue
    const block = `\n[${i + 1}] ${jstMinute(toTimestampMs(src['@timestamp']))} ${speaker}\n${text}`
    if (totalLen + block.length > SESSION_OUTPUT_LIMIT) {
      lines.push(`\n...（上限に達したため残り ${hits.length - i} 件を省略）`)
      break
    }
    lines.push(block)
    totalLen += block.length
  }
  return lines.join('\n')
}

function usage() {
  return [
    'Usage:',
    '  otel-search.ts search <keyword> [--project <name>] [--service claude-code|antigravity] [--target prompt|response|answer] [--all-words] [--by-session] [--limit 20] [--days 90] [--from YYYY-MM-DD] [--to YYYY-MM-DD]',
    '  otel-search.ts session <session-id> [--limit 80]',
  ].join('\n')
}

import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

function isDirectRun() {
  if (!process.argv[1]) return false
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])
  } catch {
    return false
  }
}

if (isDirectRun()) {
  const [cmd, ...rest] = process.argv.slice(2)
  const { positional, flags } = parseFlags(rest)
  try {
    if (cmd === 'search' && positional.length > 0) {
      console.log(await runSearch(positional.join(' '), flags))
    } else if (cmd === 'session' && positional[0]) {
      console.log(await runSession(positional[0], flags))
    } else {
      console.error(usage())
      process.exit(1)
    }
  } catch (err) {
    console.error(String(err))
    process.exit(1)
  }
}
