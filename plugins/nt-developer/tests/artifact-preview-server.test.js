import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { after, before, test } from 'node:test'

const SERVER = new URL('../hooks/artifact-preview/server.mjs', import.meta.url).pathname
const PORT = 18931
const ORIGIN = `http://127.0.0.1:${PORT}`
const DIAGRAM = { type: 'diagram', title: 't', figures: [{ title: '図', width: 200, height: 100, nodes: [{ id: 'a', x: 0, y: 0, label: 'a' }] }] }

let dir
let server
/**
 * mod の代わりに確認用サーバーへ返す、次の組み立て直しの結果。
 */
let rebuildResult = { ok: true }
const url = path => `${ORIGIN}/${path}`
const save = (base, next, headers = { Origin: ORIGIN }) => fetch(url('__save'), { method: 'POST', headers, body: JSON.stringify({ base, next }) })

/**
 * stdout に saved の行が出たら、mod の代わりに組み立て直しの結果を返す。
 */
function reportOnSave() {
  server.stdout.on('data', chunk => {
    if (String(chunk).split('\n').includes('saved')) void fetch(url('__built'), { method: 'POST', body: JSON.stringify(rebuildResult) })
  })
}

/**
 * Host ヘッダーを書き換えて GET し、状態コードを返す。
 */
function statusWithHost(host) {
  return new Promise((resolve, reject) => {
    request({ host: '127.0.0.1', port: PORT, path: '/page.html', headers: { Host: host } }, res => {
      res.resume()
      resolve(res.statusCode)
    })
      .on('error', reject)
      .end()
  })
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'preview-'))
  await writeFile(join(dir, 'page.json'), JSON.stringify(DIAGRAM))
  await writeFile(join(dir, 'page.html'), '<p>built</p>')
  await writeFile(join(dir, 'other.html'), '<p>other</p>')
  await mkdir(`${dir}2`)
  await writeFile(join(`${dir}2`, 'secret.txt'), 'secret')
  server = spawn('node', [SERVER, String(PORT), dir, join(dir, 'page.json')])
  reportOnSave()
  for (let i = 0; i < 50; i++) {
    if (await fetch(url('other.html')).then(() => true, () => false)) return
    await new Promise(resolve => setTimeout(resolve, 100))
  }
})

after(() => server.kill())

test('組み立て元の構成図のページにだけ edit.js を差し込む', async () => {
  const page = await (await fetch(url('page.html'))).text()
  assert.match(page, /^<p>built<\/p>\n<script>\n/)
  assert.match(page, /\/__save/)
  assert.equal(await (await fetch(url('other.html'))).text(), '<p>other</p>')
})

test('配るフォルダの外と、localhost 以外の Host には応えない', async () => {
  assert.equal((await fetch(url(`..%2F${basename(dir)}2%2Fsecret.txt`))).status, 403)
  assert.equal(await statusWithHost('evil.example:18931'), 403)
  assert.equal(await statusWithHost(`localhost:${PORT}`), 200)
})

test('開いた時の JSON と今の JSON が同じなら書き換え、組み立て直しの結果を待って応える', async () => {
  const moved = structuredClone(DIAGRAM)
  moved.figures[0].nodes[0].x = 80
  const res = await save(DIAGRAM, moved)
  assert.equal(res.status, 200)
  assert.equal(await readFile(join(dir, 'page.json'), 'utf8'), `${JSON.stringify(moved, null, 2)}\n`)
})

test('組み立て直しに失敗したら、mod が返した理由をそのまま返す', async () => {
  const current = JSON.parse(await readFile(join(dir, 'page.json'), 'utf8'))
  rebuildResult = { ok: false, reason: '型に合わない' }
  const res = await save(current, current)
  rebuildResult = { ok: true }
  assert.equal(res.status, 500)
  assert.equal(await res.text(), '型に合わない')
})

test('マルチバイト文字の途中で本文が分かれて届いても、化けずに読んで書き戻す', async () => {
  const labeled = structuredClone(DIAGRAM)
  labeled.figures[0].nodes[0].label = '定期の版上げ'
  await writeFile(join(dir, 'page.json'), JSON.stringify(labeled))
  const body = Buffer.from(JSON.stringify({ base: labeled, next: labeled }))
  const split = body.lastIndexOf(Buffer.from('版')) + 1
  const status = await new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: PORT, method: 'POST', path: '/__save', headers: { Origin: ORIGIN } }, res => {
      res.resume()
      resolve(res.statusCode)
    }).on('error', reject)
    req.write(body.subarray(0, split))
    setTimeout(() => req.end(body.subarray(split)), 50)
  })
  assert.equal(status, 200)
  assert.equal(await readFile(join(dir, 'page.json'), 'utf8'), `${JSON.stringify(labeled, null, 2)}\n`)
})

test('開いた後に JSON が書き換わっていた・Origin が違うときは書かずに断る', async () => {
  const current = await readFile(join(dir, 'page.json'), 'utf8')
  assert.equal((await save(DIAGRAM, DIAGRAM)).status, 409)
  assert.equal((await save(JSON.parse(current), DIAGRAM, { Origin: 'http://evil.example' })).status, 403)
  assert.equal((await save(JSON.parse(current), DIAGRAM, {})).status, 403)
  assert.equal(await readFile(join(dir, 'page.json'), 'utf8'), current)
})
