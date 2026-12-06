import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, beforeEach, test } from 'node:test'
import { CHROME, SKIP_WITHOUT_CHROME } from './chrome.js'

const SERVER = new URL('../hooks/artifact-preview/server.mjs', import.meta.url).pathname
const PORT = 18932
const NODE = { w: 80, h: 40 }
const DIAGRAM = {
  type: 'diagram',
  title: 't',
  figures: [
    {
      title: '図',
      width: 400,
      height: 300,
      zones: [{ kind: 'other', x: 16, y: 16, w: 200, h: 160 }],
      nodes: [
        { id: 'a', x: 40, y: 40, label: 'a' },
        { id: 'b', x: 280, y: 200, label: 'b' },
        { id: 'c', x: 40, y: 120, label: 'c' },
      ],
      edges: [
        { from: 'a', to: 'b' },
        {
          from: 'c',
          to: 'b',
          via: [
            [160, 140],
            [160, 220],
          ],
        },
      ],
    },
  ],
}

let dir
let server
let chrome
let page

/**
 * 構成図の組み立てと同じ data 属性を持つ、座標が画面の px と一致するページを作る。
 */
function render(data) {
  const figure = data.figures[0]
  const nodes = new Map(figure.nodes.map(n => [n.id, n]))
  const zones = figure.zones.map((z, i) => `<g data-zone="${i}"><rect x="${z.x}" y="${z.y}" width="${z.w}" height="${z.h}" fill="none" stroke="#000"/></g>`)
  const boxes = figure.nodes.map((n, i) => `<g data-node="${i}" data-x="${n.x}" data-y="${n.y}" data-w="${NODE.w}" data-h="${NODE.h}"><rect x="${n.x}" y="${n.y}" width="${NODE.w}" height="${NODE.h}" fill="#eee"/></g>`)
  const edges = figure.edges.map((e, i) => {
    const from = nodes.get(e.from)
    const to = nodes.get(e.to)
    const start = [from.x + NODE.w, from.y + NODE.h / 2]
    const via = e.via ?? [[to.x + NODE.w / 2, start[1]]]
    const points = [start, ...via, [to.x + NODE.w / 2, to.y]]
    return `<path data-edge="${i}" d="${points.map(([x, y], j) => `${j === 0 ? 'M' : 'L'}${x},${y}`).join(' ')}" fill="none" stroke="#000"/>`
  })
  const svg = `<svg data-figure="0" viewBox="0 0 ${figure.width} ${figure.height}" width="${figure.width}" height="${figure.height}" style="display:block">${zones.join('')}${boxes.join('')}${edges.join('')}</svg>`
  return `<!doctype html><meta charset="utf-8"><body style="margin:0">${svg}<script type="application/json" id="artifact-data">${JSON.stringify(data)}</script></body>`
}

/**
 * stdout に saved の行が出たら、mod の代わりにページを組み立て直して結果を返す。
 */
function rebuildOnSave() {
  server.stdout.on('data', async chunk => {
    if (!String(chunk).split('\n').includes('saved')) return
    await writeFile(join(dir, 'page.html'), render(JSON.parse(await readFile(join(dir, 'page.json'), 'utf8'))))
    await fetch(`http://127.0.0.1:${PORT}/__built`, { method: 'POST', body: JSON.stringify({ ok: true }) })
  })
}

/**
 * DevTools Protocol で1つのタブを操作する。
 */
async function openPage(wsUrl) {
  const ws = new WebSocket(wsUrl)
  await new Promise(resolve => ws.addEventListener('open', resolve, { once: true }))
  let id = 0
  const replies = new Map()
  const listeners = new Map()
  ws.addEventListener('message', event => {
    const message = JSON.parse(event.data)
    if (message.id !== undefined) return replies.get(message.id)?.(message)
    listeners.get(message.method)?.splice(0).forEach(resolve => resolve(message.params))
  })
  let sessionId
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      id += 1
      replies.set(id, message => (message.error ? reject(new Error(message.error.message)) : resolve(message.result)))
      ws.send(JSON.stringify({ id, method, params, sessionId }))
    })
  const once = method => new Promise(resolve => listeners.set(method, [...(listeners.get(method) ?? []), resolve]))
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
  sessionId = (await send('Target.attachToTarget', { targetId, flatten: true })).sessionId
  await send('Page.enable')
  return { send, once, close: () => ws.close() }
}

/**
 * 実際のマウス操作で from から to までドラッグし、保存して読み直すのを待つ。
 */
async function dragAndSave(from, to) {
  const loaded = page.once('Page.loadEventFired')
  const mouse = (type, [x, y]) => page.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 })
  await mouse('mouseMoved', from)
  await mouse('mousePressed', from)
  await mouse('mouseMoved', [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2])
  await mouse('mouseMoved', to)
  await mouse('mouseReleased', to)
  await loaded
  return JSON.parse(await readFile(join(dir, 'page.json'), 'utf8')).figures[0]
}

before(async () => {
  if (!CHROME) return
  dir = await mkdtemp(join(tmpdir(), 'preview-edit-'))
  await writeFile(join(dir, 'page.json'), JSON.stringify(DIAGRAM))
  server = spawn('node', [SERVER, String(PORT), dir, join(dir, 'page.json')])
  rebuildOnSave()
  chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${join(dir, 'profile')}`, '--no-first-run', '--no-default-browser-check', 'about:blank'])
  const wsUrl = await new Promise(resolve => {
    let log = ''
    chrome.stderr.setEncoding('utf8')
    chrome.stderr.on('data', chunk => {
      log += chunk
      const found = /DevTools listening on (ws:\/\/\S+)/.exec(log)
      if (found) resolve(found[1])
    })
  })
  page = await openPage(wsUrl)
})

beforeEach(async () => {
  if (!CHROME) return
  await writeFile(join(dir, 'page.json'), JSON.stringify(DIAGRAM))
  await writeFile(join(dir, 'page.html'), render(DIAGRAM))
  const loaded = page.once('Page.loadEventFired')
  await page.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/page.html` })
  await loaded
})

after(() => {
  page?.close()
  chrome?.kill()
  server?.kill()
})

test('箱をドラッグすると、8 の倍数に吸着した座標を書き戻す', { skip: SKIP_WITHOUT_CHROME }, async () => {
  const figure = await dragAndSave([60, 60], [97, 81])
  assert.deepEqual(figure.nodes[0], { id: 'a', x: 80, y: 64, label: 'a' })
  assert.deepEqual(figure.nodes[1], DIAGRAM.figures[0].nodes[1])
})

test('枠をドラッグすると、枠に収まる箱と曲がり角だけを一緒に動かす', { skip: SKIP_WITHOUT_CHROME }, async () => {
  const figure = await dragAndSave([100, 20], [121, 33])
  assert.deepEqual(figure.zones[0], { kind: 'other', x: 40, y: 32, w: 200, h: 160 })
  assert.deepEqual(
    figure.nodes.map(n => [n.x, n.y]),
    [
      [64, 56],
      [280, 200],
      [64, 136],
    ],
  )
  assert.deepEqual(figure.edges[1].via, [
    [184, 156],
    [160, 220],
  ])
})

test('枠の右下の角をドラッグすると、大きさを書き戻す', { skip: SKIP_WITHOUT_CHROME }, async () => {
  const figure = await dragAndSave([216, 176], [246, 226])
  assert.deepEqual(figure.zones[0], { kind: 'other', x: 16, y: 16, w: 232, h: 208 })
})

test('自動で引いた角をドラッグすると、その点を via に書く', { skip: SKIP_WITHOUT_CHROME }, async () => {
  const figure = await dragAndSave([320, 60], [333, 90])
  assert.deepEqual(figure.edges[0].via, [[336, 88]])
})

test('via の点をドラッグすると、その点だけを動かす', { skip: SKIP_WITHOUT_CHROME }, async () => {
  const figure = await dragAndSave([160, 220], [170, 230])
  assert.deepEqual(figure.edges[1].via, [
    [160, 140],
    [168, 232],
  ])
})
