// @ts-nocheck
import { readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, extname, join, normalize, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const [port, root, dataPath] = process.argv.slice(2)
const htmlPath = dataPath?.replace(/\.json$/, '.html')
const HOSTS = [`localhost:${port}`, `127.0.0.1:${port}`]
const REBUILD_TIMEOUT_MS = 10_000
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' }

/**
 * mod が組み立て直した結果を待っている保存の応え先。
 */
let waiting

async function isDiagram() {
  if (dataPath === undefined) return false
  try {
    return JSON.parse(await readFile(dataPath, 'utf8')).type === 'diagram'
  } catch {
    return false
  }
}

async function serveFile(res, urlPath) {
  const base = normalize(root)
  const path = normalize(join(base, decodeURIComponent(urlPath)))
  if (path !== base && !path.startsWith(base.endsWith(sep) ? base : base + sep)) return send(res, 403, 'forbidden')
  let body
  try {
    body = await readFile(path)
  } catch {
    return send(res, 404, 'not found')
  }
  if (path === htmlPath && (await isDiagram())) {
    const editor = await readFile(join(dirname(fileURLToPath(import.meta.url)), 'edit.js'), 'utf8')
    body = `${body}\n<script>\n${editor}\n</script>\n`
  }
  res.writeHead(200, { 'Content-Type': TYPES[extname(path)] ?? 'application/octet-stream', 'Cache-Control': 'no-store' })
  res.end(body)
}

function send(res, status, message) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' })
  res.end(message)
}

async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/**
 * 組み立て直しの結果を待つ。mod が結果を返さないまま時間が過ぎたら失敗にする。
 */
function waitForRebuild() {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve({ ok: false, reason: '組み立て直せなかった。Claude の画面の通知を見ろ' }), REBUILD_TIMEOUT_MS)
    waiting = result => {
      clearTimeout(timer)
      resolve(result)
    }
  })
}

async function save(req, res) {
  if (dataPath === undefined) return send(res, 404, 'JSON を渡さずに起動している')
  if (!HOSTS.some(host => req.headers.origin === `http://${host}`)) return send(res, 403, 'forbidden')
  if (waiting !== undefined) return send(res, 409, '前の保存を組み立て直している。終わってから動かせ')
  const { base, next } = await readBody(req)
  const current = JSON.parse(await readFile(dataPath, 'utf8'))
  if (JSON.stringify(current) !== JSON.stringify(base)) return send(res, 409, 'JSON が開いた後に書き換わった。ページを読み直してから動かせ')
  await writeFile(dataPath, `${JSON.stringify(next, null, 2)}\n`)
  const result = waitForRebuild()
  // mod は stdout のこの1行を受けて組み立て直し、結果を POST /__built で返す。
  process.stdout.write('saved\n')
  const { ok, reason } = await result
  waiting = undefined
  send(res, ok ? 200 : 500, ok ? 'saved' : reason)
}

/**
 * ページのスクリプトから呼べないよう、Origin の付かない mod の要求だけを受ける。
 */
async function built(req, res) {
  if (req.headers.origin !== undefined) return send(res, 403, 'forbidden')
  const result = await readBody(req)
  waiting?.(result)
  send(res, 200, 'ok')
}

function route(req, res) {
  if (!HOSTS.includes(req.headers.host ?? '')) return send(res, 403, 'forbidden')
  const url = new URL(req.url ?? '/', 'http://localhost')
  if (req.method === 'POST' && url.pathname === '/__save') return save(req, res)
  if (req.method === 'POST' && url.pathname === '/__built') return built(req, res)
  return serveFile(res, url.pathname)
}

createServer((req, res) => {
  Promise.resolve(route(req, res)).catch(error => send(res, 500, String(error)))
}).listen(Number(port), '127.0.0.1')
