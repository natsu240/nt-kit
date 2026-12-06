import type { EngineInterface } from 'claude-code'
import { run, type RunResult } from '../shell/process'

const CHROME_CANDIDATES = ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium', 'google-chrome', 'chromium']

/** headless で使う Chrome の実行ファイル。見つからなければ undefined。 */
export async function findChrome($: EngineInterface): Promise<string | undefined> {
  for (const candidate of CHROME_CANDIDATES) {
    if (candidate.startsWith('/')) {
      if (await $.fs.exists(candidate)) return candidate
      continue
    }
    const which = await run($, ['which', candidate])
    if (which.ok) return which.stdout.trim()
  }
  return undefined
}

/** DevTools Protocol で Chrome のページへ1コマンドだけ送る。WebSocket が要るので node の実行ファイルで送る。 */
export async function cdp($: EngineInterface, folder: string, args: readonly string[], env: Record<string, string> = {}): Promise<RunResult> {
  return run($, ['node', `${$.plugin.root}/skills/browser-operation/scripts/cdp.mjs`, folder, ...args], { env, timeoutMs: 60_000 })
}

async function sleep($: EngineInterface): Promise<void> {
  await run($, ['sleep', '0.1'])
}

/** start が作ったフォルダか。止める・操作するときに、関係の無いフォルダを消さないよう確かめる。 */
export async function isChromeFolder($: EngineInterface, folder: string): Promise<boolean> {
  return /\/headless-chrome\.[^/]+$/.test(folder) && (await $.fs.exists(`${folder}/pid`))
}

/** Chrome を止めてフォルダを消す。止まりきる前に消すと、書き込み中のファイルが残って消せない。 */
export async function stopHeadlessChrome($: EngineInterface, folder: string): Promise<RunResult> {
  if (!(await isChromeFolder($, folder))) return { ok: false, stdout: '', stderr: `headless_chrome_start が作ったフォルダではない: ${folder}`, exitCode: 1 }
  const pid = (await $.fs.read(`${folder}/pid`)).trim()
  await run($, ['kill', pid])
  for (let i = 0; i < 50 && (await run($, ['kill', '-0', pid])).ok; i++) await sleep($)
  return run($, ['rm', '-rf', folder])
}

/** 引数は Claude Code・Chrome の pid とフォルダ。Claude Code が後片付けせずに終わったら Chrome を止めてフォルダを消す。 */
const WATCH =
  'while kill -0 "$1" 2>/dev/null; do kill -0 "$2" 2>/dev/null || exit 0; sleep 5; done; kill "$2"; for _ in $(seq 50); do kill -0 "$2" 2>/dev/null || break; sleep 0.1; done; rm -rf "$3"'

/**
 * headless の Chrome を使い捨てのプロファイルで起動し、画面の内側を width×height にする。作ったフォルダを返す。
 *
 * 画面サイズは node の常駐プロセスが DevTools Protocol で押さえ続ける（ウィンドウの指定だけでは内側の大きさが揃わない）。
 */
export async function startHeadlessChrome($: EngineInterface, width: number, height: number): Promise<{ folder?: string; error?: string }> {
  const chrome = await findChrome($)
  if (chrome === undefined) return { error: 'headless Chrome が見つからない（Google Chrome / Chromium を確認しろ）' }
  const tmp = ((await $.env.get('TMPDIR')) ?? '/tmp').replace(/\/$/, '')
  const folder = (await run($, ['mktemp', '-d', `${tmp}/headless-chrome.XXXXXX`])).stdout.trim()
  if (folder === '') return { error: '作業フォルダを作れなかった' }
  const launched = await run($, [
    'bash',
    '-c',
    // mod が起動したコマンドの親は Claude Code 本体なので、$PPID がそれを指す。
    'nohup "$@" >"$NT_DIR/chrome.log" 2>&1 & echo $! >"$NT_DIR/pid"; nohup bash -c "$NT_WATCH" watch "$PPID" "$!" "$NT_DIR" >/dev/null 2>&1 &',
    'chrome',
    chrome,
    '--headless',
    '--remote-debugging-port=0',
    `--user-data-dir=${folder}`,
    `--window-size=${width},${height}`,
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    'about:blank',
  ], { env: { NT_DIR: folder, NT_WATCH: WATCH } })
  if (!launched.ok) return { error: launched.stderr }
  for (let i = 0; i < 100 && !(await $.fs.exists(`${folder}/DevToolsActivePort`)); i++) await sleep($)
  const cdpPath = `${$.plugin.root}/skills/browser-operation/scripts/cdp.mjs`
  await run($, ['bash', '-c', 'nohup node "$@" >"$NT_DIR/hold.log" 2>&1 &', 'node', cdpPath, folder, 'hold', String(width), String(height)], { env: { NT_DIR: folder } })
  const want = `[${width},${height}]`
  for (let i = 0; i < 100; i++) {
    if ((await cdp($, folder, ['eval', '[innerWidth, innerHeight]'])).stdout.trim() === want) return { folder }
    await sleep($)
  }
  await stopHeadlessChrome($, folder)
  return { error: `Chrome を ${width}×${height} で起動できなかった` }
}

/** 開発環境でだけ出るツールバー（Laravel Debugbar）を消す式。 */
export const HIDE_DEV_TOOLBARS = "document.querySelectorAll('.phpdebugbar').forEach(e => e.remove()), true"

export type ChromeAction = { action: 'goto' | 'click' | 'wait' | 'eval' | 'screenshot'; folder: string; arg?: string; path?: string; full?: boolean }

/** 起動した Chrome を操作する。goto は URL、click・wait は CSS セレクタ、eval は式、screenshot は保存先を取る。 */
export async function operateChrome($: EngineInterface, input: ChromeAction): Promise<{ ok: boolean; text: string }> {
  if (!(await isChromeFolder($, input.folder))) return { ok: false, text: `headless_chrome_start が作ったフォルダではない: ${input.folder}` }
  if (input.action === 'screenshot') {
    if (!input.path) return { ok: false, text: 'path に保存先を渡せ' }
    await run($, ['mkdir', '-p', input.path.slice(0, input.path.lastIndexOf('/'))])
    await cdp($, input.folder, ['eval', HIDE_DEV_TOOLBARS])
    const r = await cdp($, input.folder, ['screenshot', input.path, ...(input.full ? ['full'] : [])])
    return { ok: r.ok, text: r.ok ? r.stdout.trim() : `撮れなかった: ${r.stderr.trim()}` }
  }
  if (!input.arg) return { ok: false, text: `arg に${input.action === 'goto' ? ' URL' : input.action === 'eval' ? '式' : ' CSS セレクタ'}を渡せ` }
  const r = await cdp($, input.folder, [input.action, input.arg])
  return { ok: r.ok, text: r.ok ? r.stdout.trim() : `失敗した: ${r.stderr.trim()}` }
}
