import { atCommandHead, CMD_HEAD, GH_SUB, GIT_SUB, SP } from '../shell/command'
import type { Fix } from '../shell/fixes'
import { isGhBodyPostCommand } from '../shell/patterns'
import { addPeriods } from '../shell/period'
import { stripQuoted } from '../shell/strip'
import { withComputerNoScreenshot, withOrcaComputer } from './desktop'
import { ORCA_BROWSER } from './skill-commands'

/** 付け忘れると困るフラグ。対象のコマンドに無ければ、コマンドの区間の末尾へ書き足す。 */
const REQUIRED_FLAGS = [
  {
    // 初回作成時の取りこぼしだけが問題なので、gh pr edit は対象にしない。
    target: atCommandHead(`${GH_SUB}pr${SP}+create(${SP}|$)`),
    present: /(--assignee[ \t=]|-a[ \t])/,
    flag: '--assignee @me',
    what: 'gh pr create に担当者を付けた',
  },
  {
    // 無いとリポジトリに登録した archive フック（Docker のコンテナ・ボリュームの削除等）が黙って飛ばされる。
    target: atCommandHead(`orca${SP}+worktree${SP}+rm(${SP}|$)`),
    present: /(^|[ \t])(--run-hooks([ \t]|=|$)|--help([ \t]|$)|-h([ \t]|$))/,
    flag: '--run-hooks',
    what: 'orca worktree rm に archive フックを走らせるフラグを付けた',
  },
  {
    // 無いと DB 設計書が公開される。
    target: atCommandHead(`dbdocs${SP}+build(${SP}|$)`),
    present: /(^|[ \t])--private([ \t]|$)/,
    flag: '--private',
    what: 'dbdocs build を非公開にした',
  },
] as const

/** start から、クォートの外にある最初の区切り（`;` `&` `|` 改行 `)`）までの位置。 */
function segmentEnd(command: string, start: number): number {
  let quote: string | undefined
  for (let i = start; i < command.length; i++) {
    const c = command[i]
    if (quote !== undefined) {
      if (c === quote) quote = undefined
      else if (c === '\\' && quote === '"') i++
      continue
    }
    if (c === "'" || c === '"') quote = c
    else if (c === '\\') i++
    else if (c !== undefined && ';&|\n)'.includes(c)) return i
  }
  return command.length
}

/** position がクォートの中か。 */
function isQuotedAt(command: string, position: number): boolean {
  let quote: string | undefined
  for (let i = 0; i < position; i++) {
    const c = command[i]
    if (quote !== undefined) {
      if (c === quote) quote = undefined
      else if (c === '\\' && quote === '"') i++
      continue
    }
    if (c === "'" || c === '"') quote = c
    else if (c === '\\') i++
  }
  return quote !== undefined
}

const DATE = /(^|[;&|(]|\$\()([ \t]*(?:[A-Za-z_][A-Za-z0-9_]*=[^ \t;&|\n]*[ \t]+)*)date(?=$|[ \t;&|)\n])/gm
const TZ_ASSIGNED = /(^|[ \t])TZ=/
const UTC = /(^|[ \t])(-u|--utc|--universal)([ \t=]|$)/
const TOKYO = 'TZ=Asia/Tokyo '
const HEREDOC = /<<-?[ \t]*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/g

/** ヒアドキュメントの本文の範囲（始まりと終わりの位置）。quoted が false なら、クォートの中で始まるもの（`"$(cat <<EOF` 等）は除く。 */
function heredocBodies(command: string, quoted = false): [number, number][] {
  return [...command.matchAll(HEREDOC)].flatMap(m => {
    const start = command.indexOf('\n', m.index) + 1
    if (start === 0 || (!quoted && isQuotedAt(command, m.index))) return []
    const end = new RegExp(`^[ \\t]*${m[2] ?? ''}$`, 'm').exec(command.slice(start))
    return [[start, end === null ? command.length : start + end.index] as [number, number]]
  })
}

/** TZ を付けずに実行する date の前に TZ=Asia/Tokyo を付ける。UTC で出す指定のある date・クォートとヒアドキュメントの本文の中は対象外。 */
function withTokyoDate(command: string): { command: string; fixes: Fix[] } {
  const bodies = heredocBodies(command)
  const starts = [...command.matchAll(DATE)]
    .filter(m => !TZ_ASSIGNED.test(m[2] ?? ''))
    .map(m => m.index + (m[1] ?? '').length + (m[2] ?? '').length)
    .filter(start => !isQuotedAt(command, start) && !bodies.some(([from, to]) => from <= start && start < to))
    .filter(start => !UTC.test(stripQuoted(command.slice(start, segmentEnd(command, start)))))
  let out = command
  for (const start of starts.reverse()) out = `${out.slice(0, start)}${TOKYO}${out.slice(start)}`
  const fixes = starts.map(() => ({ path: 'command', what: 'date を日本時間で出すよう TZ=Asia/Tokyo を付けた', before: 'date', after: `${TOKYO}date` }))
  return { command: out, fixes }
}

const ORCA_BROWSER_HEAD = new RegExp(`${CMD_HEAD}orca${SP}+(${ORCA_BROWSER})(?=${SP}|$|[;&|)\n])`, 'gm')
const ORCA_JSON_PRESENT = /(^|[ \t])(--json|--help|-h)([ \t=]|$)/

/** `--json` の無い orca のブラウザ操作コマンドのサブコマンドの直後に `--json` を付ける（末尾に付けると `2>&1` 等のリダイレクトの間に入る）。クォートとヒアドキュメントの本文の中は対象外。 */
function withOrcaJson(command: string): { command: string; fixes: Fix[] } {
  const bodies = heredocBodies(command)
  const spans = [...command.matchAll(ORCA_BROWSER_HEAD)]
    .map(m => ({ head: m.index + m[0].lastIndexOf('orca'), start: m.index + m[0].length }))
    .filter(({ start }) => !isQuotedAt(command, start) && !bodies.some(([from, to]) => from <= start && start < to))
    .filter(({ head, start }) => !ORCA_JSON_PRESENT.test(stripQuoted(command.slice(head, segmentEnd(command, start)))))
  let out = command
  const fixes: Fix[] = []
  for (const { head, start } of spans.reverse()) {
    const before = out.slice(head, start)
    out = `${out.slice(0, start)} --json${out.slice(start)}`
    fixes.unshift({ path: 'command', what: 'orca のブラウザ操作コマンドに --json を付けた', before, after: `${before} --json` })
  }
  return { command: out, fixes }
}

const GIT_MV_HEAD = new RegExp(`${CMD_HEAD}${GIT_SUB}mv(?=${SP}|$|[;&|)\n])`, 'gm')
// git は長いオプションの頭の部分（--forc 等）も受け付け、シェルはクォートを外して渡す。
const GIT_MV_FORCE = /(?<=[ \t])(['"]?)(--f(?:o(?:r(?:ce?)?)?)?|-[knv]*f[fknv]*)\1(?=[ \t;&|)\n]|$)/g
export const GIT_MV_FORCE_FIX = 'git mv が移動先のファイルを上書きしないよう -f を外した'

/** git mv の `-f` / `--force`（束ねた短いオプションの `f` を含む）を外し、移動先のファイルを上書きしない形にする。`--` より後ろ・git mv 自体がクォートとヒアドキュメントの本文の中にあるものは対象外。 */
function withoutGitMvForce(command: string): { command: string; fixes: Fix[] } {
  const bodies = heredocBodies(command)
  const removals: { start: number; end: number; flag: string }[] = []
  for (const m of command.matchAll(GIT_MV_HEAD)) {
    const start = m.index + m[0].length
    if (isQuotedAt(command, start) || bodies.some(([from, to]) => from <= start && start < to)) continue
    const segment = command.slice(start, segmentEnd(command, start))
    const separator = segment.search(/[ \t]--([ \t]|$)/)
    const options = separator === -1 ? segment : segment.slice(0, separator)
    for (const f of options.matchAll(GIT_MV_FORCE)) {
      removals.push({ start: start + f.index, end: start + f.index + f[0].length, flag: f[2] ?? '' })
    }
  }
  let out = command
  const fixes: Fix[] = []
  for (const { start, end, flag } of removals.reverse()) {
    const rest = flag.startsWith('--') ? '' : flag.replace(/f/g, '')
    const kept = rest === '-' ? '' : rest
    out = kept === '' ? `${out.slice(0, start - 1)}${out.slice(end)}` : `${out.slice(0, start)}${kept}${out.slice(end)}`
    fixes.unshift({ path: 'command', what: GIT_MV_FORCE_FIX, before: flag, after: kept })
  }
  return { command: out, fixes }
}

const BODY_ARG = /(?<=[ \t])(?:--body[ \t=]|-b[ \t]|(?:-f|-F|--field|--raw-field)[ \t]+body=)[ \t]*(['"])/g

/** quote の開きの直後の start から、閉じるクォートの位置。 */
function closingQuote(command: string, start: number, quote: string): number {
  for (let i = start; i < command.length; i++) {
    if (command[i] === quote) return i
    if (quote === '"' && command[i] === '\\') i++
  }
  return -1
}

/** position より前の、クォートとヒアドキュメントの本文の外にある最後の区切りから position までのコマンド。 */
function commandBefore(command: string, position: number): string {
  const head = stripQuoted(command.slice(0, position))
  return head.slice(Math.max(...[';', '&', '|', '\n', '('].map(c => head.lastIndexOf(c))) + 1)
}

/** 本文の引数の中身に句点を足す。コマンド置換で渡す本文は、その中のヒアドキュメントの本文だけを直す。 */
function bodyArgPeriods(body: string): { text: string; fixes: Fix[] } {
  if (!/\$\(|`/.test(body)) return addPeriods('command', body)
  const fixes: Fix[] = []
  let text = body
  for (const [from, to] of heredocBodies(text, true).reverse()) {
    const fixed = addPeriods('command', text.slice(from, to))
    fixes.unshift(...fixed.fixes)
    text = `${text.slice(0, from)}${fixed.text}${text.slice(to)}`
  }
  return { text, fixes }
}

/** PR・Issue の本文かコメントを書く gh の、本文の引数（`--body` / `-b` / `-f body=`）の箇条書きに句点を足す。 */
function withGhBodyPeriods(command: string): { command: string; fixes: Fix[] } {
  if (!isGhBodyPostCommand(stripQuoted(command))) return { command, fixes: [] }
  const fixes: Fix[] = []
  let out = command
  for (const m of [...out.matchAll(BODY_ARG)].reverse()) {
    if (!isGhBodyPostCommand(commandBefore(out, m.index))) continue
    const from = m.index + m[0].length
    const to = closingQuote(out, from, m[1] ?? '"')
    if (to === -1) continue
    const fixed = bodyArgPeriods(out.slice(from, to))
    fixes.unshift(...fixed.fixes)
    out = `${out.slice(0, from)}${fixed.text}${out.slice(to)}`
  }
  return { command: out, fixes }
}

/** 付け忘れのフラグ・TZ を書き足し、git mv の上書きの指定を外し、画面操作を orca computer にして操作のスクリーンショットを止めたコマンドと、直した箇所。クォートの中に書いただけの語では直さない。 */
export function rewriteBashCommand(command: string): { command: string; fixes: Fix[] } {
  const desktop = withOrcaComputer(command)
  const quiet = withComputerNoScreenshot(desktop.command)
  let out = quiet.command
  const fixes: Fix[] = [...desktop.fixes, ...quiet.fixes]
  for (const rule of REQUIRED_FLAGS) {
    if (!rule.target.test(stripQuoted(out))) continue
    const m = rule.target.exec(out)
    if (m === null) continue
    const end = segmentEnd(out, m.index + m[0].length)
    const segment = stripQuoted(out.slice(m.index, end))
    if (rule.present.test(segment)) continue
    const before = out.slice(m.index, end).trimEnd()
    out = `${out.slice(0, m.index)}${before} ${rule.flag}${out.slice(m.index + before.length)}`
    fixes.push({ path: 'command', what: rule.what, before, after: `${before} ${rule.flag}` })
  }
  const json = withOrcaJson(out)
  const dated = withTokyoDate(json.command)
  const moved = withoutGitMvForce(dated.command)
  const periods = withGhBodyPeriods(moved.command)
  return { command: periods.command, fixes: [...fixes, ...json.fixes, ...dated.fixes, ...moved.fixes, ...periods.fixes] }
}
