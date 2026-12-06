import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { test } from 'node:test'
import { CHROME, SKIP_WITHOUT_CHROME } from './chrome.js'

const VERIFY = new URL('../skills/artifact/scripts/verify-svg.js', import.meta.url).pathname
// 絵が viewBox の上下に余白を持つアイコン。getBBox は箱より狭くなる。
const SYMBOL = '<symbol id="ic" viewBox="0 0 24 24"><path d="M2 1h20v22H2z"/></symbol>'
const MARKER = '<marker id="m" viewBox="0 0 10 10"><path d="M0,0 L10,5 L0,10 z"/></marker>'

/**
 * SVG の中身を置いたページで検査を走らせ、指摘を返す。
 */
async function verify(content) {
  return run(content, (await readFile(VERIFY, 'utf8')).replace(/^(\s*\/\/[^\n]*\n)+/, '').trim().replace(/;$/, ''))
}

/**
 * SVG の中身を置いたページで関数の文字列を評価し、戻り値を返す。
 */
async function run(content, fn) {
  const dir = await mkdtemp(join(tmpdir(), 'verify-svg-'))
  const svg = `<svg viewBox="0 0 400 400" width="400" height="400"><defs>${SYMBOL}${MARKER}</defs>${content}</svg>`
  const script = `document.getElementById('out').textContent = JSON.stringify((${fn})())`
  await writeFile(join(dir, 'page.html'), `<!doctype html><meta charset="utf-8"><body><div>${svg}</div><pre id="out"></pre><script>${script}</script></body>`)
  const { stdout } = await promisify(execFile)(CHROME, ['--headless', '--disable-gpu', `--user-data-dir=${join(dir, 'profile')}`, '--dump-dom', `file://${join(dir, 'page.html')}`])
  return JSON.parse(/<pre id="out">(.*)<\/pre>/.exec(stdout)[1])
}

async function danglingEnds(content) {
  return (await verify(content)).filter(i => i.type === 'dangling-path-end').map(i => [i.endX, i.endY])
}

async function textIssues(content) {
  return (await verify(content)).filter(i => i.type === 'text-overlap' || i.type === 'tight-text-gap').map(i => i.type)
}

const arrow = (x, y1, y2) => `<path d="M${x},${y1} L${x},${y2}" marker-end="url(#m)" fill="none" stroke="#000"/>`
const icon = '<use href="#ic" x="100" y="192" width="56" height="56"/>'

test('構成図のアイコンの箱の上端の手前で止まる矢印は、絵の余白があっても着地とみなす', { skip: SKIP_WITHOUT_CHROME }, async () => {
  const node = `<g data-node="0" data-x="100" data-y="192" data-w="56" data-h="56">${icon}</g>`
  assert.deepEqual(await danglingEnds(`${node}${arrow(128, 40, 188)}`), [])
})

test('どこにも着地しない矢印は dangling-path-end にする', { skip: SKIP_WITHOUT_CHROME }, async () => {
  const node = `<g data-node="0" data-x="100" data-y="192" data-w="56" data-h="56">${icon}</g>`
  assert.deepEqual(await danglingEnds(`${node}${arrow(300, 40, 188)}`), [[300, 188]])
})

test('data-node の無いアイコンは、絵の大きさで着地先を測る', { skip: SKIP_WITHOUT_CHROME }, async () => {
  assert.deepEqual(await danglingEnds(`${icon}${arrow(128, 40, 188)}`), [[128, 188]])
})

// 構成図のアイコンの箱と同じく、名前と説明を中央揃えで縦に積む。
const iconText = (x, label, sub) =>
  `<text font-size="13.5" font-weight="700" x="${x}" y="270" text-anchor="middle">${label}</text><text font-size="11.5" x="${x}" y="287" text-anchor="middle">${sub}</text>`

test('隣の箱の名前・説明と文字が重なれば text-overlap にする', { skip: SKIP_WITHOUT_CHROME }, async () => {
  const issues = await textIssues(`${iconText(100, 'EventBridge Scheduler', '毎日 3:00 に起動する')}${iconText(200, 'Step Functions（開始）', '後始末の処理を流す')}`)
  assert.deepEqual(issues, ['text-overlap', 'text-overlap'])
})

// Osaka は行の高さが文字の大きさより広く、getBBox の箱が縦に積んだ名前と説明で交わる。
const stacked = (gap) =>
  `<g font-family="Osaka"><text font-size="13.5" x="200" y="270" text-anchor="middle">Secrets Manager</text><text font-size="11.5" x="200" y="${270 + gap}" text-anchor="middle">DB の接続情報</text></g>`

const bboxesIntersect = `() => { const [a, b] = [...document.querySelectorAll('text')].map((t) => t.getBBox()); return a.y + a.height > b.y }`

test('縦に積んだ名前と説明は、行の高さの箱が交わっても字が離れていれば指摘しない', { skip: SKIP_WITHOUT_CHROME }, async () => {
  assert.equal(await run(stacked(15), bboxesIntersect), true, 'Osaka が無く getBBox の箱が交わらないので、このテストは確かめられない')
  assert.deepEqual(await textIssues(stacked(15)), [])
})

test('縦に積んだ文字が字の高さで交われば text-overlap にする', { skip: SKIP_WITHOUT_CHROME }, async () => {
  assert.deepEqual(await textIssues(stacked(8)), ['text-overlap'])
})

test('横に並ぶ文字の隙間が狭ければ tight-text-gap にする', { skip: SKIP_WITHOUT_CHROME }, async () => {
  const left = '<text font-size="12" x="100" y="100" text-anchor="end">左</text>'
  const right = '<text font-size="12" x="103" y="100">右</text>'
  assert.deepEqual(await textIssues(`${left}${right}`), ['tight-text-gap'])
})

test('縦に積んだ名前と説明・十分離れた横並びの文字は指摘しない', { skip: SKIP_WITHOUT_CHROME }, async () => {
  assert.deepEqual(await textIssues(`${iconText(80, 'Step Functions（開始）', '後始末の処理を流す')}${iconText(320, 'EventBridge', '毎日')}`), [])
})

async function edgeIssues(...ds) {
  const paths = ds.map((d, i) => `<path data-edge="${i}" d="${d}" fill="none" stroke="#000"/>`).join('')
  return (await verify(paths)).filter(i => i.type === 'edge-overlap' || i.type === 'edge-crossing').map(i => i.type)
}

test('同じ点から出て途中で枝分かれする矢印の幹は指摘しない', { skip: SKIP_WITHOUT_CHROME }, async () => {
  assert.deepEqual(await edgeIssues('M100,40 L100,120 L60,120 L60,200', 'M100,40 L100,120 L140,120 L140,200'), [])
})

test('同じ点から同じ向きに出て違う高さで曲がる矢印の幹は指摘しない', { skip: SKIP_WITHOUT_CHROME }, async () => {
  assert.deepEqual(await edgeIssues('M100,40 L100,100 L200,100', 'M100,40 L100,160 L200,160'), [])
})

test('枝分かれした後で重なる矢印は edge-overlap にする', { skip: SKIP_WITHOUT_CHROME }, async () => {
  assert.deepEqual(await edgeIssues('M100,40 L100,120 L200,120 L200,300', 'M100,40 L100,120 L300,120 L300,200 L200,200 L200,260 L260,260'), ['edge-overlap'])
})

test('違う点から出て重なる矢印は edge-overlap にする', { skip: SKIP_WITHOUT_CHROME }, async () => {
  assert.deepEqual(await edgeIssues('M100,40 L100,200', 'M100,80 L100,300'), ['edge-overlap'])
})

test('同じ経路の矢印は edge-overlap にする', { skip: SKIP_WITHOUT_CHROME }, async () => {
  assert.deepEqual(await edgeIssues('M100,40 L100,120 L200,120', 'M100,40 L100,120 L200,120'), ['edge-overlap'])
})

test('曲がらずに他の矢印の線の途中で終わる矢印は edge-overlap にする', { skip: SKIP_WITHOUT_CHROME }, async () => {
  assert.deepEqual(await edgeIssues('M100,40 L100,100', 'M100,40 L100,160 L200,160'), ['edge-overlap'])
})

test('合流してから同じ点へ入る矢印の合流した後の1本は指摘しない', { skip: SKIP_WITHOUT_CHROME }, async () => {
  assert.deepEqual(await edgeIssues('M60,40 L60,120 L100,120 L100,300', 'M140,40 L140,120 L100,120 L100,300'), [])
})

test('同じ向きから違う高さで合流して同じ点へ入る矢印は指摘しない', { skip: SKIP_WITHOUT_CHROME }, async () => {
  assert.deepEqual(await edgeIssues('M0,100 L200,100 L200,300', 'M300,40 L300,200 L200,200 L200,300'), [])
})

test('合流する前に重なる矢印は edge-overlap にする', { skip: SKIP_WITHOUT_CHROME }, async () => {
  assert.deepEqual(await edgeIssues('M60,40 L60,120 L100,120 L100,300', 'M60,80 L60,200 L100,200 L100,300'), ['edge-overlap'])
})
