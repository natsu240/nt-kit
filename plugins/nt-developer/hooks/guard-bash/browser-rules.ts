import type { EngineInterface, ToolCallResult } from 'claude-code'
import type { RecordedTarget } from '../../types'
import { addStep, markBroken, recordingOf, rememberRefs } from '../browser/recording'
import { ownPages, resizeTab } from '../browser/tabs'
import { expandLiteralVars, literalAssignments } from '../shell/assignments'
import { quotedCommandWords, quotedSimpleCommands } from '../shell/command'
import { basename } from '../shell/repo'
import { stripQuoted } from '../shell/strip'
import { ORCA_BROWSER } from './skill-commands'

const BROWSER_SUBCOMMANDS = new Set(ORCA_BROWSER.split('|'))
/** `--page` を取らないブラウザ操作コマンド（`orca agent-context --json` の flags に page が無いもの）。 */
const WITHOUT_PAGE = new Set(['tab list', 'tab current', 'tab profile list', 'tab profile create', 'tab profile delete'])

/** コマンドの中の orca のブラウザ操作を、クォートを外した語の並びで返す。同じコマンドで値の決まる変数（`P=page-1; orca click --page $P`）は値に置き換える。 */
function orcaBrowserCalls(command: string): string[][] {
  const vars = literalAssignments(command)
  return quotedSimpleCommands(stripQuoted(command, true))
    .filter(ws => basename(ws[0] ?? '') === 'orca' && BROWSER_SUBCOMMANDS.has(ws[1] ?? ''))
    .map(ws => ws.map(w => expandLiteralVars(w, vars)))
}

/** `--name <値>` か `--name=<値>` の値。 */
function flagValue(ws: readonly string[], name: string): string | undefined {
  const joined = ws.find(w => w.startsWith(`${name}=`))
  if (joined !== undefined) return joined.slice(name.length + 1)
  const index = ws.indexOf(name)
  return index === -1 ? undefined : ws[index + 1]
}

/** `tab profile set` のように、フラグの手前までのサブコマンド。 */
function subcommand(ws: readonly string[]): string {
  const end = ws.findIndex((w, i) => i > 0 && w.startsWith('-'))
  return ws.slice(1, end === -1 ? undefined : end).join(' ')
}

function isHelp(ws: readonly string[]): boolean {
  return ws.includes('--help') || ws.includes('-h')
}

/** 1つの orca のブラウザ操作コマンドの拒否文。own は自分が browser_open で開いた page。 */
function callDenial(ws: readonly string[], own: readonly string[]): string | undefined {
  if (isHelp(ws)) return undefined
  if (ws[1] === 'exec' && flagValue(ws, '--command') === 'tab') {
    return '🚫 orca exec --command "tab ..." は Orca の画面とずれるので使うな。タブの開閉は browser_open / browser_close、切り替えは orca tab switch --page <page> でやれ。'
  }
  if (subcommand(ws) === 'tab create') return '🚫 orca tab create でタブを作るな。自分のタブは browser_open で開け。'
  if (WITHOUT_PAGE.has(subcommand(ws))) return undefined
  const page = flagValue(ws, '--page')
  if (page === undefined) return `🚫 orca ${subcommand(ws)} に --page が無い。browser_open が返した page を --page <page> で付けろ（付けないと他の操作者のタブを触る）。`
  if (!own.includes(page)) return `🚫 page=${page} は自分が browser_open で開いたタブではない。自分のタブだけを操作しろ。開いていなければ browser_open で開け。`
  return undefined
}

/** orca のブラウザ操作の拒否文を1つ返す。agentId のループ（メインは undefined）が開いたタブだけを操作させる。 */
export async function orcaBrowserDenial($: EngineInterface, agentId: string | undefined, command: string): Promise<string | undefined> {
  const calls = orcaBrowserCalls(command)
  if (calls.length === 0) return undefined
  const own = await ownPages($, agentId)
  return calls.map(ws => callDenial(ws, own)).find(d => d !== undefined)
}

/** orca は失敗すると `--json` の出力の ok を false にする。 */
function failed(result: ToolCallResult): boolean {
  if (result.isError === true) return true
  const stdout = (result.result as { stdout?: unknown } | undefined)?.stdout
  return typeof stdout === 'string' && /"ok"\s*:\s*false/.test(stdout)
}

/** browser_replay で流し直す orca の操作。 */
const REPLAYED = new Set(['goto', 'back', 'reload', 'click', 'fill', 'select', 'check', 'uncheck', 'hover', 'dblclick', 'scrollintoview', 'type', 'keypress', 'scroll', 'wait', 'eval', 'viewport', 'drag', 'upload'])
/** 画面の状態を変えるのに browser_replay で流し直せない orca の操作。 */
const UNREPLAYABLE = new Set(['mouse', 'dialog', 'exec', 'cookie', 'set', 'clipboard', 'storage', 'download', 'find'])
const TARGET_FLAGS = ['--element', '--from', '--to']
const RUNTIME_FLAGS = ['--page', '--json', '--worktree']

/** サブコマンドの後ろの `--名前 値` と `--名前=値` を表にする。値の無いフラグは null。 */
function flagsOf(ws: readonly string[]): Record<string, string | null> {
  const flags: Record<string, string | null> = {}
  for (let i = 2; i < ws.length; i++) {
    const w = ws[i] ?? ''
    if (!w.startsWith('--')) continue
    const eq = w.indexOf('=')
    if (eq !== -1) {
      flags[w.slice(0, eq)] = w.slice(eq + 1)
      continue
    }
    const next = ws[i + 1]
    if (next !== undefined && !next.startsWith('--')) {
      flags[w] = next
      i++
    } else flags[w] = null
  }
  return flags
}

/** `orca snapshot --json` の出力の要素の表。読めなければ undefined。 */
function snapshotRefs(stdout: string | undefined): Record<string, { role: string; name: string }> | undefined {
  try {
    return (JSON.parse(stdout ?? '') as { result?: { refs?: Record<string, { role: string; name: string }> } }).result?.refs
  } catch {
    return undefined
  }
}

/** browser_open で開いたタブへの orca の操作を1つ記録する。要素の参照は直前の snapshot の role と name に置き換える。 */
async function recordCall($: EngineInterface, ws: readonly string[], stdout: string | undefined): Promise<void> {
  const page = flagValue(ws, '--page')
  const state = page === undefined ? undefined : await recordingOf($, page)
  if (page === undefined || state === undefined) return
  const sub = ws[1] ?? ''
  if (sub === 'snapshot') {
    await rememberRefs($, page, snapshotRefs(stdout) ?? {})
    return
  }
  if (UNREPLAYABLE.has(sub)) return markBroken($, page, `orca ${subcommand(ws)} は再生できない`)
  if (!REPLAYED.has(sub)) return
  const flags = flagsOf(ws)
  const targets: Record<string, RecordedTarget> = {}
  for (const name of TARGET_FLAGS) {
    const ref = flags[name]
    if (ref === undefined) continue
    const target = ref === null ? undefined : state.refs?.[ref.replace(/^@/, '')]
    if (target === undefined) return markBroken($, page, `orca ${sub} の ${ref ?? name} が直前の snapshot に無い（snapshot を orca のほかのコマンドやパイプとつながずに撮れ）`)
    targets[name] = target
    delete flags[name]
  }
  for (const name of RUNTIME_FLAGS) delete flags[name]
  await addStep($, page, { do: sub, flags, ...(Object.keys(targets).length > 0 ? { targets } : {}) })
}

/** 実行した orca のブラウザ操作の結果から、`orca viewport` で変えたタブの画面サイズ・browser_open のタブへの操作を記録する。 */
export async function recordOrcaResult($: EngineInterface, agentId: string | undefined, command: string, result: ToolCallResult): Promise<void> {
  const calls = orcaBrowserCalls(command)
  if (calls.length === 0 || result.deny !== undefined) return
  const isFailed = failed(result)
  const quoted = quotedCommandWords(stripQuoted(command, true)).filter(ws => basename(ws[0] ?? '') === 'orca' && BROWSER_SUBCOMMANDS.has(ws[1] ?? ''))
  if (isFailed) {
    // どの操作が成功したかは、つないだコマンドの出力からは切り分けられない。
    if (quoted.length > 1) for (const page of new Set(quoted.map(ws => flagValue(ws, '--page')))) if (page !== undefined) await markBroken($, page, 'つないだ orca のコマンドの途中で失敗した')
    return
  }
  for (const ws of calls.filter(c => c[1] === 'viewport')) {
    const [page, width, height] = [flagValue(ws, '--page'), Number(flagValue(ws, '--width')), Number(flagValue(ws, '--height'))]
    if (page !== undefined && width > 0 && height > 0) await resizeTab($, page, { width, height })
  }
  const stdout = (result.result as { stdout?: unknown } | undefined)?.stdout
  for (const ws of quoted) await recordCall($, ws, quoted.length === 1 && typeof stdout === 'string' ? stdout : undefined)
}
