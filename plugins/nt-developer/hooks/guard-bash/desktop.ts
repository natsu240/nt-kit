import type { EngineInterface, ToolCallResult } from 'claude-code'
import { COMPUTER_ACTIONS, dropActionSnapshot, trimAppStateJson, trimAppStateText } from '../shell/app-state'
import { atCommandHead, SP, shellQuote, shellWords } from '../shell/command'
import type { Fix } from '../shell/fixes'
import { stripQuoted } from '../shell/strip'

const KEY_CODES: Record<string, string> = {
  '36': 'Return',
  '76': 'Return',
  '48': 'Tab',
  '49': 'Space',
  '51': 'Backspace',
  '53': 'Escape',
  '117': 'Delete',
  '115': 'Home',
  '119': 'End',
  '116': 'PageUp',
  '121': 'PageDown',
  '123': 'Left',
  '124': 'Right',
  '125': 'Down',
  '126': 'Up',
}
const MODIFIERS: Record<string, string> = { command: 'Command', shift: 'Shift', option: 'Alt', control: 'Control' }

const SINGLE_OSASCRIPT = /^[ \t]*osascript[ \t]+-e[ \t]+(?:'([^']*)'|"((?:[^"\\]|\\.)*)")[ \t]*$/
const SYSTEM_EVENTS_KEY =
  /^tell application "System Events" to tell (?:application )?process "([^"]+)" to (?:keystroke "((?:[^"\\]|\\.)*)"|key code ([0-9]+))(?: using \{([^}]*)\})?$/

/** `using {command down, shift down}` を `Command+Shift+` の形にする。読めない修飾キーがあれば undefined。 */
function modifierPrefix(using: string | undefined): string | undefined {
  if (using === undefined) return ''
  const names = using.split(',').map(m => MODIFIERS[m.trim().replace(/[ \t]+down$/, '')])
  return names.every(n => n !== undefined) ? names.map(n => `${n}+`).join('') : undefined
}

/** System Events でアプリを名指ししたキー入力1つだけの osascript を、同じ操作の orca computer に書き換える。書き換えられなければ undefined。 */
function orcaFor(command: string): string | undefined {
  const outer = SINGLE_OSASCRIPT.exec(command)
  if (outer === null) return undefined
  const script = (outer[1] ?? (outer[2] ?? '').replace(/\\(.)/g, '$1')).trim()
  const m = SYSTEM_EVENTS_KEY.exec(script)
  if (m === null) return undefined
  const [, app = '', text, code, using] = m
  const prefix = modifierPrefix(using)
  const key = code === undefined ? text?.replace(/\\(.)/g, '$1') : KEY_CODES[code]
  if (prefix === undefined || key === undefined) return undefined
  const orca = (verb: string, args: string) => `orca computer ${verb} --app ${shellQuote(app)} ${args} --json`
  if (prefix !== '') return orca('hotkey', `--key ${shellQuote(`${prefix}${key.length === 1 ? key.toUpperCase() : key}`)}`)
  if (code !== undefined) return orca('press-key', `--key ${key}`)
  return orca('type-text', `--text ${shellQuote(key)}`)
}

/** System Events のキー入力の osascript を orca computer に書き換える。 */
export function withOrcaComputer(command: string): { command: string; fixes: Fix[] } {
  const orca = orcaFor(command)
  if (orca === undefined) return { command, fixes: [] }
  return { command: orca, fixes: [{ path: 'command', what: '画面操作を orca computer に置き換えた', before: command.trim(), after: orca }] }
}

const STATE_NOTE = '（mod が操作できる要素だけに絞った。本文の文字を探すなら mcp__nt-developer__computer_state の text、全要素なら all: true を使え）'

const MERGE_STDERR = /(^|[ \t])2>&1(?=[ \t]|$)/g

const isComputerAction = (sub: string | undefined): boolean => (COMPUTER_ACTIONS as readonly (string | undefined)[]).includes(sub)

/** `orca computer` 1つだけのコマンドなら、クォートを外した語。パイプ・連結・リダイレクト（`2>&1` を除く）・コメント・`--help` が付けば undefined。 */
function singleComputerCommand(command: string): string[] | undefined {
  const bare = command.replace(MERGE_STDERR, '$1')
  if (/[;&|\n()`<>$]|(^|[ \t])#/.test(stripQuoted(bare))) return undefined
  const ws = shellWords(bare.trim())
  if (ws[0] !== 'orca' || ws[1] !== 'computer' || ws.includes('--help') || ws.includes('-h')) return undefined
  return ws
}

/** 単独の orca computer の操作コマンドに `--no-screenshot` を付ける。 */
export function withComputerNoScreenshot(command: string): { command: string; fixes: Fix[] } {
  const ws = singleComputerCommand(command)
  if (ws === undefined || !isComputerAction(ws[2]) || ws.includes('--no-screenshot')) return { command, fixes: [] }
  const before = command.trim()
  const after = `${before} --no-screenshot`
  return { command: after, fixes: [{ path: 'command', what: 'orca computer の操作でスクリーンショットを撮らないようにした', before, after }] }
}

/** サブコマンドの出力を絞った文字列。絞らないなら undefined。 */
function trimmedStdout(sub: string, stdout: string): string | undefined {
  if (sub === 'get-app-state') return trimAppStateJson(stdout, {}, STATE_NOTE) ?? `${trimAppStateText(stdout)}\n${STATE_NOTE}`
  if (isComputerAction(sub)) return dropActionSnapshot(stdout)
  return undefined
}

type BashOutput = { stdout?: unknown; persistedOutputPath?: unknown; persistedOutputSize?: unknown }

/** 単独の orca computer の get-app-state の出力を操作できる要素だけに絞り、操作コマンドの `--json` の出力から画面の情報を落とす。ファイルに保存された出力は stdout が途中までなので保存先の全文から絞り、保存先も書き直す。 */
export async function trimComputerResult($: EngineInterface, command: string, result: ToolCallResult): Promise<ToolCallResult> {
  const ws = singleComputerCommand(command)
  const output = result.result as BashOutput | undefined
  if (ws === undefined || result.deny !== undefined || result.isError === true || typeof output?.stdout !== 'string') return result
  const path = typeof output.persistedOutputPath === 'string' ? output.persistedOutputPath : undefined
  const saved = path === undefined ? undefined : await $.fs.read(path).catch(() => undefined)
  const trimmed = trimmedStdout(ws[2] ?? '', saved ?? output.stdout)
  if (trimmed === undefined) return result
  const context = result.context === undefined ? {} : { context: result.context }
  if (path === undefined || saved === undefined) return { result: { ...output, stdout: trimmed } as typeof result.result, ...context }
  await $.fs.write(path, trimmed).catch(() => undefined)
  const { persistedOutputPath: _path, persistedOutputSize: _size, ...rest } = output
  return { result: { ...rest, stdout: trimmed } as typeof result.result, ...context }
}

const SCREEN_TOOL = atCommandHead(`(screencapture|cliclick)(${SP}|$)`)
const OSASCRIPT = atCommandHead(`osascript(${SP}|$)`)

/** orca computer に置き換えられなかった画面操作（screencapture・cliclick・System Events の osascript）なら拒否文を返す。 */
export function desktopDenial(command: string): string | undefined {
  const stripped = stripQuoted(command)
  const matched = SCREEN_TOOL.exec(stripped)?.[1] ?? (OSASCRIPT.test(stripped) && command.includes('System Events') ? 'System Events の osascript' : undefined)
  if (matched === undefined) return undefined
  return `🚫 PC の画面操作・画面確認に ${matched} を使うな。mcp__nt-developer__computer_state / computer_action を使え: 対象のアプリを orca computer list-apps で調べ、computer_state で画面の要素を見て（要素に文字が出ない画面は screenshot: true で画像を撮れ）、computer_action で操作しろ。アプリを名指しした keystroke・key code だけの osascript は mod が orca computer に置き換える。`
}
