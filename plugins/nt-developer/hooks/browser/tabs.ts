import { update } from 'claude-code'
import type { EngineInterface } from 'claude-code'
import type { BrowserTab, HeadlessChrome, RecordLoop } from '../../types'
import { run, type RunResult } from '../shell/process'
import { isIgnored, localConfig, nearestExistingDir, resolvePath, worktreeRoot } from '../shell/repo'
import { HIDE_DEV_TOOLBARS, startHeadlessChrome, stopHeadlessChrome } from './chrome'

const TABS = { plugin: 'nt-developer', key: 'browserTabs' } as const
const CHROMES = { plugin: 'nt-developer', key: 'headlessChromes' } as const

/**
 * loop を渡せばそのループ（メインは agentId が undefined）が開いたタブ、渡さなければ全部。
 */
export async function tabsOf($: EngineInterface, loop?: { agentId: string | undefined }): Promise<BrowserTab[]> {
  const tabs = (await $.state.get(TABS)).value ?? []
  return loop === undefined ? tabs : tabs.filter(t => t.agentId === loop.agentId)
}

/**
 * loop を渡せばそのループ（メインは agentId が undefined）が起動した Chrome、渡さなければ全部。
 */
export async function chromesOf($: EngineInterface, loop?: { agentId: string | undefined }): Promise<HeadlessChrome[]> {
  const chromes = (await $.state.get(CHROMES)).value ?? []
  return loop === undefined ? chromes : chromes.filter(c => c.agentId === loop.agentId)
}

/**
 * orca を `--json` 付きで実行し、`result` を返す。失敗したら undefined。
 */
export async function orca($: EngineInterface, args: readonly string[]): Promise<Record<string, unknown> | undefined> {
  const r = await orcaCall($, args)
  return 'result' in r ? r.result : undefined
}

/**
 * orca を `--json` 付きで実行し、成功なら `result`、失敗なら `error.code`（読めなければ undefined）を返す。
 */
async function orcaCall($: EngineInterface, args: readonly string[]): Promise<{ result: Record<string, unknown> | undefined } | { error: string | undefined }> {
  const r = await run($, ['orca', ...args, '--json'], { timeoutMs: 60_000 })
  try {
    const parsed = JSON.parse(r.stdout) as { result?: Record<string, unknown>; error?: { code?: string } }
    return r.ok ? { result: parsed.result } : { error: parsed.error?.code }
  } catch {
    return r.ok ? { result: undefined } : { error: undefined }
  }
}

const loopOf = (agentId: string | undefined): RecordLoop => (agentId === undefined ? {} : { agentId })

/**
 * タブを閉じてプロファイルを消す。どちらかが残ったら記録に残し、閉じ直せるようにする。
 * Orca は消し終えてもエラーを返すことがあるので、既に無いものは消えたとみなす。
 */
export async function closeTab($: EngineInterface, tab: BrowserTab): Promise<boolean> {
  const close = await orcaCall($, ['tab', 'close', '--page', tab.page])
  const closed = ('result' in close && close.result !== undefined) || ('error' in close && close.error === 'browser_tab_not_found')
  const deleted = (await orca($, ['tab', 'profile', 'delete', '--profile', tab.profile])) !== undefined || (await profileGone($, tab.profile))
  if (!closed || !deleted) return false
  await update($, TABS, (tabs = []) => tabs.filter(t => t.page !== tab.page))
  return true
}

async function profileGone($: EngineInterface, profile: string): Promise<boolean> {
  const listed = (await orca($, ['tab', 'profile', 'list']))?.profiles
  return Array.isArray(listed) && !listed.some(p => (p as { id?: unknown }).id === profile)
}

/**
 * Chrome を止める。失敗したら記録に残し、止め直せるようにする。
 */
export async function stopChrome($: EngineInterface, chrome: HeadlessChrome): Promise<RunResult> {
  const r = await stopHeadlessChrome($, chrome.folder)
  if (r.ok) await update($, CHROMES, (chromes = []) => chromes.filter(c => c.folder !== chrome.folder))
  return r
}

export type Size = { width: number; height: number }

/**
 * 本体の `claude.local.json` の browser.viewport に指定があればその画面サイズ。無ければ 1920×1080。
 */
async function configuredSize($: EngineInterface): Promise<Size> {
  const viewport = (await localConfig($, await $.session.cwd())).browser?.viewport
  return { width: viewport?.width ?? 1920, height: viewport?.height ?? 1080 }
}

/**
 * 使い捨てのプロファイルでタブを開き（worktree を渡せばそのワークツリーに付ける）、画面サイズを固定する。途中で失敗したら作ったものを片付ける。
 */
export async function openTab(
  $: EngineInterface,
  agentId: string | undefined,
  input: { url?: string; width?: number; height?: number; worktree?: string },
): Promise<({ page: string } & Size) | { error: string }> {
  const url = input.url ?? ''
  const created = await orca($, ['tab', 'profile', 'create', '--label', `browser-operation-${await $.clock.now()}`, '--scope', 'isolated'])
  const profile = (created?.profile as { id?: string } | undefined)?.id
  if (profile === undefined) return { error: '使い捨てプロファイルを作れなかった。' }
  const worktree = input.worktree ? ['--worktree', `path:${input.worktree}`] : []
  const page = (await orca($, ['tab', 'create', '--url', url, '--profile', profile, ...worktree]))?.browserPageId as string | undefined
  if (page === undefined) {
    await orca($, ['tab', 'profile', 'delete', '--profile', profile])
    return { error: `タブを開けなかった: ${url}` }
  }
  const tab: BrowserTab = { ...loopOf(agentId), page, profile }
  await update($, TABS, (tabs = []) => [...tabs, tab])
  const configured = await configuredSize($)
  const width = input.width ?? configured.width
  const height = input.height ?? configured.height
  if ((await orca($, ['viewport', '--width', String(width), '--height', String(height), '--page', page])) === undefined) {
    await closeTab($, tab)
    return { error: `画面サイズを固定できなかったので閉じた: ${url}` }
  }
  await resizeTab($, page, { width, height })
  return { page, width, height }
}

/**
 * browser_open で開いたタブの記録した画面サイズを変える。記録に無い page なら何もしない。
 */
export async function resizeTab($: EngineInterface, page: string, size: Size): Promise<void> {
  await update($, TABS, (tabs = []) => tabs.map(t => (t.page === page ? { ...t, ...size } : t)))
}

/**
 * agentId のループ（メインは undefined）が browser_open で開いたタブの page。
 */
export async function ownPages($: EngineInterface, agentId: string | undefined): Promise<string[]> {
  return (await tabsOf($, { agentId })).map(t => t.page)
}

/**
 * 保存先が git の管理するリポジトリの中（無視される場所を除く）なら拒否文を返す。
 */
export async function savePathDenial($: EngineInterface, path: string): Promise<string | undefined> {
  const root = await worktreeRoot($, await nearestExistingDir($, path))
  if (root === undefined || (await isIgnored($, path))) return undefined
  return `🚫 保存先がリポジトリ（${root}）の中なので保存しなかった。スクラッチパッドの下に保存しろ: ${path}`
}

/**
 * 画面の内側の大きさが固定したサイズと違えば、その説明を返す。サイズを記録していないタブは測らない。
 */
async function sizeMismatch($: EngineInterface, page: string): Promise<string | undefined> {
  const tab = (await tabsOf($)).find(t => t.page === page)
  if (tab?.width === undefined || tab.height === undefined) return undefined
  const measured = (await orca($, ['eval', '--expression', '[innerWidth, innerHeight]', '--page', page]))?.result
  const want = `[${tab.width},${tab.height}]`
  if (measured === want) return undefined
  return `🚫 画面の内側が ${String(measured ?? '測れなかった')} で、固定したサイズ ${want} と違うので撮らなかった。Orca ではこのサイズで描けないので、nt-developer:browser-operation の references/headless.md の手順で、headless_chrome_start で headless の Chrome を同じサイズで起動して撮り直せ。`
}

/**
 * タブの画面を撮って保存する。保存できたら ok を返す。
 */
export async function screenshot($: EngineInterface, input: { page?: string; path?: string; full?: boolean }): Promise<{ ok: boolean; text: string }> {
  if (!input.page || !input.path) return { ok: false, text: 'page と path を渡せ' }
  const path = resolvePath(input.path, await $.session.cwd())
  const denial = (await savePathDenial($, path)) ?? (await sizeMismatch($, input.page))
  if (denial !== undefined) return { ok: false, text: denial }
  await orca($, ['eval', '--expression', HIDE_DEV_TOOLBARS, '--page', input.page])
  const shot = await orca($, [input.full === true ? 'full-screenshot' : 'screenshot', '--page', input.page])
  const { path: taken, data } = (shot ?? {}) as { path?: unknown; data?: unknown }
  const hasPath = typeof taken === 'string' && taken !== ''
  if (!hasPath && (typeof data !== 'string' || data === '')) return { ok: false, text: `画面を撮れなかった: page=${input.page}` }
  await run($, ['mkdir', '-p', path.slice(0, path.lastIndexOf('/'))])
  const written = hasPath ? await run($, ['mv', taken, path]) : await run($, ['base64', '-d', '-o', path], { stdin: data as string })
  return written.ok ? { ok: true, text: `保存した: ${path}` } : { ok: false, text: `保存できなかった: ${written.stderr.trim()}` }
}

/**
 * headless の Chrome を起動して記録に残す。
 */
export async function startChrome($: EngineInterface, agentId: string | undefined, input: { width?: number; height?: number }): Promise<({ folder: string } & Size) | { error: string }> {
  const configured = await configuredSize($)
  const width = input.width ?? configured.width
  const height = input.height ?? configured.height
  const { folder, error } = await startHeadlessChrome($, width, height)
  if (folder === undefined) return { error: `Chrome を起動できなかった: ${error ?? ''}` }
  await update($, CHROMES, (chromes = []) => [...chromes, { ...loopOf(agentId), folder }])
  return { folder, width, height }
}
