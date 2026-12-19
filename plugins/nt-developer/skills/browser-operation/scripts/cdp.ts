// mod（hooks/browser/chrome.ts）から呼ばれ、<フォルダ> の Chrome のページへ DevTools Protocol で1コマンドだけ送って切断する。
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const TIMEOUT_MS = 30000
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const fail = (message) => {
  console.error(message)
  process.exit(1)
}

const [dir, command, ...args] = process.argv.slice(2)
const port = readFileSync(join(dir, 'DevToolsActivePort'), 'utf8').split('\n')[0]
const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
const page = targets.find((t) => t.type === 'page')
if (!page) fail('ページが見つからない')

const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((resolve, reject) => {
  ws.addEventListener('open', resolve)
  ws.addEventListener('error', () => reject(new Error('Chrome に接続できなかった')))
})
let lastId = 0
const pending = new Map()
const listeners = new Map()
ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data)
  if (msg.id && pending.has(msg.id)) {
    pending.get(msg.id)(msg)
    pending.delete(msg.id)
  } else if (msg.method) {
    listeners.get(msg.method)?.(msg.params)
  }
})
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = ++lastId
    pending.set(id, (msg) => (msg.error ? reject(new Error(`${method}: ${msg.error.message}`)) : resolve(msg.result)))
    ws.send(JSON.stringify({ id, method, params }))
  })
const nextEvent = (method) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${method} が ${TIMEOUT_MS / 1000} 秒以内に来なかった`)), TIMEOUT_MS)
    listeners.set(method, (params) => {
      clearTimeout(timer)
      resolve(params)
    })
  })
const evaluate = async (expression) => {
  const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
  return result.value
}

const KEY_CODES = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39, Space: 32 }

const mouse = async (x, y, type, clickCount = 1) => send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount })

const loadAfter = async (start) => {
  await send('Page.enable')
  const loaded = nextEvent('Page.loadEventFired')
  await start()
  await loaded
}

/** role と name が一致する要素を1つに絞る。読み込み中で無いこともあるので、TIMEOUT_MS まで探し直す。 */
const findByRole = async (role, name) => {
  for (let waited = 0; ; waited += 300) {
    const { root } = await send('DOM.getDocument', { depth: 0 })
    const { nodes } = await send('Accessibility.queryAXTree', { nodeId: root.nodeId, role, accessibleName: name })
    const found = nodes.filter((n) => !n.ignored && n.backendDOMNodeId)
    if (found.length > 1) fail(`${found.length} 件当たる: ${role} "${name}"`)
    if (found.length === 1) return found[0].backendDOMNodeId
    if (waited >= TIMEOUT_MS) fail(`見つからない: ${role} "${name}"`)
    await sleep(300)
  }
}

const centerOf = async (backendNodeId) => {
  await send('DOM.scrollIntoViewIfNeeded', { backendNodeId })
  const { model } = await send('DOM.getBoxModel', { backendNodeId })
  const [x1, y1, , , x3, y3] = model.content
  return { x: (x1 + x3) / 2, y: (y1 + y3) / 2 }
}

const callOn = async (backendNodeId, functionDeclaration, args = []) => {
  const { object } = await send('DOM.resolveNode', { backendNodeId })
  const { result } = await send('Runtime.callFunctionOn', { objectId: object.objectId, functionDeclaration, arguments: args.map((value) => ({ value })), returnByValue: true })
  return result.value
}

// フレームワークが value の代入を拾わないので、ネイティブの setter で入れてから input・change を出す。
const SET_VALUE = `function (value) {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(this), 'value').set.call(this, value)
  this.dispatchEvent(new Event('input', { bubbles: true }))
  this.dispatchEvent(new Event('change', { bubbles: true }))
}`

const roleActions = {
  async click(node) {
    const { x, y } = await centerOf(node)
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await mouse(x, y, type)
  },
  async dblclick(node) {
    const { x, y } = await centerOf(node)
    await mouse(x, y, 'mouseMoved')
    for (const count of [1, 2]) for (const type of ['mousePressed', 'mouseReleased']) await mouse(x, y, type, count)
  },
  async hover(node) {
    const { x, y } = await centerOf(node)
    await mouse(x, y, 'mouseMoved')
  },
  async scrollintoview(node) {
    await send('DOM.scrollIntoViewIfNeeded', { backendNodeId: node })
  },
  async fill(node, value) {
    await send('DOM.scrollIntoViewIfNeeded', { backendNodeId: node })
    await callOn(node, SET_VALUE, [value ?? ''])
  },
  async select(node, value) {
    await roleActions.fill(node, value)
  },
  async check(node) {
    if (!(await callOn(node, 'function () { return this.checked === true }'))) await roleActions.click(node)
  },
  async uncheck(node) {
    if (await callOn(node, 'function () { return this.checked === true }')) await roleActions.click(node)
  },
}

const WAIT_FLAGS = new Set(['--selector', '--state', '--text', '--url', '--fn', '--load', '--timeout'])

/** browser_replay の wait のフラグを満たすまで待つ式。orca wait のフラグのうち、ここで扱えないものが来たら止める。 */
const waitExpression = (flags) => {
  const unknown = Object.keys(flags).filter((name) => !WAIT_FLAGS.has(name))
  if (unknown.length > 0) fail(`headless の Chrome では wait の ${unknown.join(' ')} を再生できない`)
  if (flags['--state'] && flags['--state'] !== 'visible' && flags['--state'] !== 'hidden') fail(`wait の --state ${flags['--state']} を再生できない`)
  if (flags['--selector']) {
    const visible = `(() => { const e = document.querySelector(${JSON.stringify(flags['--selector'])}); if (!e) return false; const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 })()`
    return flags['--state'] === 'hidden' ? `!${visible}` : visible
  }
  if (flags['--text']) return `document.body.innerText.includes(${JSON.stringify(flags['--text'])})`
  if (flags['--url']) return `location.href.includes(${JSON.stringify(flags['--url'])})`
  if (flags['--fn']) return `Boolean(${flags['--fn']})`
  return `document.readyState === 'complete'`
}

const commands = {
  // 画面サイズの上書きは掛けた接続が切れると外れ、ウィンドウは幅 500 未満に縮められないので、Chrome が終わるまで接続を持ち続ける。
  async hold(width, height) {
    await send('Emulation.setDeviceMetricsOverride', { width: Number(width), height: Number(height), deviceScaleFactor: 1, mobile: false })
    await new Promise((resolve) => ws.addEventListener('close', resolve))
  },
  async goto(url) {
    await send('Page.enable')
    const loaded = nextEvent('Page.loadEventFired')
    const { errorText } = await send('Page.navigate', { url })
    if (errorText) fail(`開けなかった: ${url}（${errorText}）`)
    await loaded
    console.log(`開いた: ${await evaluate('location.href')}`)
  },
  async cookie(name, domain, ...flags) {
    const { success } = await send('Network.setCookie', {
      name, value: process.env.NT_COOKIE_VALUE ?? '', domain, path: '/', httpOnly: flags.includes('httponly'), secure: flags.includes('secure'),
    })
    if (!success) fail('Cookie を入れられなかった')
    console.log(`Cookie を入れた: ${name}`)
  },
  async eval(expression) {
    console.log(JSON.stringify(await evaluate(expression)))
  },
  async wait(selector) {
    const visible = `(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return false; const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 })()`
    for (let waited = 0; waited < TIMEOUT_MS; waited += 200) {
      if (await evaluate(visible)) return console.log(`出た: ${selector}`)
      await sleep(200)
    }
    fail(`${TIMEOUT_MS / 1000} 秒待っても出なかった: ${selector}`)
  },
  async click(selector) {
    const center = await evaluate(`(() => {
      const e = document.querySelector(${JSON.stringify(selector)})
      if (!e) return null
      e.scrollIntoView({ block: 'center', inline: 'center' })
      const r = e.getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
    })()`)
    if (!center) fail(`要素が無い: ${selector}`)
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
      await send('Input.dispatchMouseEvent', { type, x: center.x, y: center.y, button: 'left', clickCount: 1 })
    }
    console.log(`押した: ${selector}`)
  },
  async act(action, role, name, value) {
    if (!roleActions[action]) fail(`role と name では ${action} できない`)
    await roleActions[action](await findByRole(role, name), value)
    console.log(`${action}: ${role} "${name}"`)
  },
  async back() {
    await loadAfter(() => evaluate('history.back()'))
    console.log(`戻った: ${await evaluate('location.href')}`)
  },
  async reload() {
    await loadAfter(() => send('Page.reload'))
    console.log(`読み込み直した: ${await evaluate('location.href')}`)
  },
  async key(key) {
    const code = KEY_CODES[key]
    const text = key === 'Enter' ? '\r' : key.length === 1 ? key : undefined
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key, windowsVirtualKeyCode: code, ...(text ? { text } : {}) })
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key, windowsVirtualKeyCode: code })
    console.log(`押した: ${key}`)
  },
  async type(text) {
    await send('Input.insertText', { text })
    console.log('入力した')
  },
  async scroll(direction, amount) {
    const vertical = direction === 'up' || direction === 'down'
    if (!vertical && direction !== 'left' && direction !== 'right') fail(`スクロールの向きが分からない: ${direction}`)
    const distance = `${direction === 'up' || direction === 'left' ? '-' : ''}(${Number(amount) || (vertical ? 'innerHeight' : 'innerWidth')})`
    await evaluate(vertical ? `window.scrollBy(0, ${distance})` : `window.scrollBy(${distance}, 0)`)
    console.log(`スクロールした: ${direction}`)
  },
  async waitfor(json) {
    const flags = JSON.parse(json)
    const conditions = ['--selector', '--text', '--url', '--fn', '--load'].filter((name) => flags[name])
    if (flags['--timeout'] && conditions.length === 0) {
      await sleep(Number(flags['--timeout']))
      return console.log(`待った: ${flags['--timeout']}ms`)
    }
    const expression = waitExpression(flags)
    const limit = Number(flags['--timeout']) || TIMEOUT_MS
    for (let waited = 0; waited < limit; waited += 200) {
      if (await evaluate(expression)) return console.log('待った')
      await sleep(200)
    }
    fail(`${limit / 1000} 秒待っても満たさなかった: ${json}`)
  },
  async screenshot(dest, mode) {
    const params = { format: 'png' }
    if (mode === 'full') {
      const [width, height] = await evaluate('[document.documentElement.scrollWidth, document.documentElement.scrollHeight]')
      Object.assign(params, { captureBeyondViewport: true, clip: { x: 0, y: 0, width, height, scale: 1 } })
    }
    const { data } = await send('Page.captureScreenshot', params)
    writeFileSync(dest, Buffer.from(data, 'base64'))
    console.log(`保存した: ${dest}`)
  },
}

if (!commands[command]) fail(`知らないコマンド: ${command}`)
try {
  await commands[command](...args)
} catch (error) {
  fail(error.message)
} finally {
  ws.close()
}
