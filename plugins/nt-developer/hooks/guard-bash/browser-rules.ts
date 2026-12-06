import { update } from 'claude-code'
import type { EngineInterface, ToolCallResult } from 'claude-code'
import type { RecordedTarget } from '../../types'
import { addStep, markBroken, recordingOf, rememberRefs } from '../browser/recording'
import { ownPages, resizeTab } from '../browser/tabs'
import { quotedCommandWords, quotedSimpleCommands, simpleCommands } from '../shell/command'
import { basename } from '../shell/repo'
import { stripQuoted } from '../shell/strip'
import { currentTurn } from '../shell/turn'
import { ORCA_BROWSER } from './skill-commands'

const FAILURES = { plugin: 'nt-developer', key: 'orcaFailures' } as const
const BROWSER_SUBCOMMANDS = new Set(ORCA_BROWSER.split('|'))
/** `--page` を取らないブラウザ操作コマンド（`orca agent-context --json` の flags に page が無いもの）。 */
const WITHOUT_PAGE = new Set(['tab list', 'tab current', 'tab profile list', 'tab profile create', 'tab profile delete'])
const FAILURE_LIMIT = 2

/** コマンドの中の orca のブラウザ操作を、クォートを外した語の並びで返す。 */
function orcaBrowserCalls(command: string): string[][] {
  return quotedSimpleCommands(stripQuoted(command, true)).filter(ws => basename(ws[0] ?? '') === 'orca' && BROWSER_SUBCOMMANDS.has(ws[1] ?? ''))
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

/** 同じコマンドが続けて失敗した回数が上限に届いていれば拒否文を返す。 */
async function repeatedFailureDenial($: EngineInterface, agentId: string | undefined, command: string): Promise<string | undefined> {
  const turn = (await currentTurn($)).index
  const failure = ((await $.state.get(FAILURES)).value ?? []).find(f => f.agentId === agentId && f.command === command && f.turn === turn)
  if (failure === undefined || failure.count < FAILURE_LIMIT) return undefined
  return `🚫 同じ orca コマンドが ${failure.count} 回続けて失敗したので止めた。orca snapshot で今の画面を確かめ、orca wait で描画を待ってから、取り直した @e<番号> で別のコマンドを組め。それでも進めないなら、どこで失敗したかを報告しろ。`
}

/** orca のブラウザ操作の拒否文を1つ返す。agentId のループ（メインは undefined）が開いたタブだけを操作させる。 */
export async function orcaBrowserDenial($: EngineInterface, agentId: string | undefined, command: string): Promise<string | undefined> {
  const calls = orcaBrowserCalls(command)
  if (calls.length === 0) return undefined
  if (simpleCommands(stripQuoted(command)).some(ws => basename(ws[0] ?? '') === 'sleep')) {
    return '🚫 orca のブラウザ操作と sleep を一緒に打つな。非同期の変化は orca wait --text / --selector / --url / --load networkidle で待て。'
  }
  const own = await ownPages($, agentId)
  for (const ws of calls) {
    const denial = callDenial(ws, own)
    if (denial !== undefined) return denial
  }
  return repeatedFailureDenial($, agentId, command)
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

/** 実行した orca のブラウザ操作の結果から、続けて失敗した回数・`orca viewport` で変えたタブの画面サイズ・browser_open のタブへの操作を記録する。 */
export async function recordOrcaResult($: EngineInterface, agentId: string | undefined, command: string, result: ToolCallResult): Promise<void> {
  const calls = orcaBrowserCalls(command)
  if (calls.length === 0 || result.deny !== undefined) return
  const turn = (await currentTurn($)).index
  const isFailed = failed(result)
  await update($, FAILURES, (failures = []) => {
    const others = failures.filter(f => f.agentId !== agentId)
    const last = failures.find(f => f.agentId === agentId)
    if (!isFailed) return last?.command === command ? others : failures
    const count = last?.command === command && last.turn === turn ? last.count + 1 : 1
    return [...others, { ...(agentId === undefined ? {} : { agentId }), command, count, turn }]
  })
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
