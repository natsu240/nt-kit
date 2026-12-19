// ~/.claude/scripts に写したジョブのスクリプトが共通で使う、記録・時刻・外部コマンド・持ち主への通知の道具。setup.ts がジョブと一緒に写す。

import { spawnSync } from 'node:child_process'
import { randomInt } from 'node:crypto'
import { appendFileSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const HOME = process.env.HOME ?? ''

process.env.TZ = 'Asia/Tokyo'
// WSL では ~/.local/bin/orca が Windows 側の Orca に繋ぐため、Linux では WSL のランタイムに直接繋ぐ ~/.orca/cli/bin/orca を先に探させる。
const ORCA_CLI_BIN = process.platform === 'linux' ? `${HOME}/.orca/cli/bin:` : ''
process.env.PATH = `${ORCA_CLI_BIN}${HOME}/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${process.env.PATH ?? ''}`

export const SCRIPTS_DIR = `${HOME}/.claude/scripts`
/** setup の owner-notify ジョブが Orca の bot のチャットへ届ける、持ち主宛ての通知の置き場。 */
export const OWNER_NOTIFY_QUEUE = `${HOME}/.claude/state/owner-notify/queue`
/** 持ち主には届けず、nt-setup の sync が人のいるセッションに直させる、ジョブ自身の失敗の記録の置き場。 */
export const FAILURE_DIR = `${HOME}/.claude/state/owner-notify/failures`

/** 今の時刻。NT_JOB_NOW（Date が読める形）があればその時刻にする。 */
export function now(): Date {
  const fake = process.env.NT_JOB_NOW

  return fake ? new Date(fake) : new Date()
}

const pad = (n: number, width = 2): string => String(n).padStart(width, '0')

/** 日時を strftime の %Y・%m・%d・%H・%M・%S・%z・%a・%u だけで書く。 */
export function format(date: Date, pattern: string): string {
  const offset = -date.getTimezoneOffset()
  const parts: Record<string, string> = {
    Y: String(date.getFullYear()),
    m: pad(date.getMonth() + 1),
    d: pad(date.getDate()),
    H: pad(date.getHours()),
    M: pad(date.getMinutes()),
    S: pad(date.getSeconds()),
    z: `${offset < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(offset) / 60))}${pad(Math.abs(offset) % 60)}`,
    a: ['日', '月', '火', '水', '木', '金', '土'][date.getDay()],
    u: String(date.getDay() === 0 ? 7 : date.getDay()),
  }

  return pattern.replace(/%([YmdHMSzau])/g, (_, key: string) => parts[key])
}

export const epochSeconds = (date = now()): number => Math.floor(date.getTime() / 1000)

// 平日 2:00〜7:00 に claude を起動すると利用枠の5時間の区切りがその時刻起点になり、7:00 の session-warmup が効かなくなる。
export function isQuietHour(date = now()): boolean {
  const weekday = date.getDay()
  const hour = date.getHours()

  return weekday >= 1 && weekday <= 5 && hour >= 2 && hour < 7
}

export type Result = { status: number; stdout: string; stderr: string }

/** 外部コマンドを動かして結果を返す。起動できなければ status を 127 にする。 */
export function run(argv: string[], options: { input?: string; cwd?: string; env?: Record<string, string>; timeoutSeconds?: number } = {}): Result {
  const r = spawnSync(argv[0], argv.slice(1), {
    input: options.input,
    cwd: options.cwd,
    env: options.env === undefined ? process.env : { ...process.env, ...options.env },
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    timeout: options.timeoutSeconds === undefined ? undefined : options.timeoutSeconds * 1000,
  })

  return { status: r.status ?? (r.error ? 127 : 1), stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}

/** 外部コマンドの標準出力を末尾の改行を落として返す。失敗したら undefined を返す。 */
export function output(argv: string[], options: Parameters<typeof run>[1] = {}): string | undefined {
  const r = run(argv, options)

  return r.status === 0 ? r.stdout.replace(/\n+$/, '') : undefined
}

export function commandExists(name: string): boolean {
  return run(['/bin/sh', '-c', `command -v "$1" >/dev/null`, '_', name]).status === 0
}

export function readText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

export const isFile = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false

/** 空白以外の文字がある。 */
export const hasText = (text: string | undefined): boolean => /\S/.test(text ?? '')

/** 日付ごとに時刻付きの行を足すログを返す。 */
export function logger(file: string | (() => string)): (message: string) => void {
  return message => {
    const path = typeof file === 'string' ? file : file()
    mkdirSync(dirname(path), { recursive: true })
    appendFileSync(path, `[${format(now(), '%Y-%m-%d %H:%M:%S')}] ${message}\n`)
  }
}

export type StateValue = unknown

/** JSON の記録。書くときは一時ファイルから差し替える。 */
export class JsonState {
  readonly path: string

  constructor(path: string) {
    this.path = path
  }

  read(): Record<string, StateValue> {
    try {
      const value = JSON.parse(readFileSync(this.path, 'utf8')) as unknown

      return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, StateValue>) : {}
    } catch {
      return {}
    }
  }

  /** 値を文字列で返す。無ければ空にする。 */
  get(key: string): string {
    const value = this.read()[key]

    return value === undefined || value === null ? '' : String(value)
  }

  /** 数で返す。無ければ 0 にする。 */
  count(key: string): number {
    return Number(this.get(key)) || 0
  }

  /** 渡した値で書き換える。undefined の値は消す。 */
  update(changes: Record<string, StateValue>): void {
    const next = { ...this.read(), ...changes }
    for (const [key, value] of Object.entries(changes)) {
      if (value === undefined) delete next[key]
    }

    mkdirSync(dirname(this.path), { recursive: true })
    writeFileSync(`${this.path}.tmp`, `${JSON.stringify(next, null, 2)}\n`)
    renameSync(`${this.path}.tmp`, this.path)
  }
}

/** 他のジョブと重ならない通知のファイル名。 */
const noticeName = (): string => `${epochSeconds()}000-${randomInt(1_000_000_000)}.md`

// owner-notify は *.md だけを取り出すので、書き終える前の本文を拾わないよう別名で書いてから移す。
export function queueOwnerNotify(body: string): boolean {
  try {
    const name = noticeName()
    mkdirSync(OWNER_NOTIFY_QUEUE, { recursive: true })
    writeFileSync(join(OWNER_NOTIFY_QUEUE, `.${name}.tmp`), body)
    renameSync(join(OWNER_NOTIFY_QUEUE, `.${name}.tmp`), join(OWNER_NOTIFY_QUEUE, name))

    return true
  } catch {
    return false
  }
}

/** ジョブ自身の失敗を、持ち主に届けずに記録する。 */
export function recordFailure(body: string): boolean {
  try {
    mkdirSync(FAILURE_DIR, { recursive: true })
    writeFileSync(join(FAILURE_DIR, noticeName()), body)

    return true
  } catch {
    return false
  }
}

/** テンプレートの __<キー>__ を値に置き換える。 */
export function fill(template: string, values: Record<string, string>): string {
  let out = template
  for (const [key, value] of Object.entries(values)) out = out.replaceAll(`__${key}__`, () => value)

  return out
}

/** setup が置き換えなかった __<キー>__ を空にする。 */
export const rendered = (value: string, key: string): string => (value === `__${key}__` ? '' : value)

/** 日数より古いファイルを消す。 */
export function removeOlderThan(dir: string, days: number, match: (name: string) => boolean = () => true): void {
  const limit = Date.now() - days * 24 * 60 * 60 * 1000
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return
  }

  for (const name of names) {
    const stat = statSync(join(dir, name), { throwIfNoEntry: false })
    if (stat?.isFile() && match(name) && stat.mtimeMs < limit) rmSync(join(dir, name), { force: true })
  }
}

/** ファイルが dir の直下にあれば true を返す。外から渡されたパスを読む前に確かめる。 */
export function isDirectlyIn(file: string, dir: string): boolean {
  try {
    return isFile(file) && realpathSync(dirname(file)) === realpathSync(dir)
  } catch {
    return false
  }
}

// 同じ失敗を毎回繰り返してトークンを使い続けないための打ち切り回数。
const MAX_CONSECUTIVE_FAILURES = 3
// start から finish までの上限。これを過ぎた実行中の印は、落ちた実行の残りとみなす。
const PENDING_TTL_SECONDS = 2 * 60 * 60
const LOG_RETENTION_DAYS = 30

/** 新着を claude に要約させて持ち主への通知に積むジョブの、記録・失敗の数え方・要約の積み方。 */
export class SummaryJob {
  readonly name: string
  readonly stateDir: string
  readonly logDir: string
  readonly summaryFile: string
  readonly state: JsonState
  readonly log: (message: string) => void
  /** start で付け、finish か期限切れで消す実行中の印。 */
  private readonly pendingKeys: string[]

  constructor(name: string, pendingKeys: string[]) {
    this.name = name
    this.stateDir = `${HOME}/.claude/state/${name}`
    this.logDir = `${this.stateDir}/logs`
    this.summaryFile = `${this.stateDir}/summary.md`
    this.state = new JsonState(`${this.stateDir}/state.json`)
    this.log = logger(() => this.logFile())
    this.pendingKeys = [...pendingKeys, 'pending_at_epoch']
  }

  logFile(): string {
    return `${this.logDir}/${format(now(), '%Y%m%d')}.log`
  }

  /** 好みを聞いていなくても setup は空の写しを置くので、中身の有無で決める。 */
  interestsFile(): string {
    const file = `${SCRIPTS_DIR}/${this.name}-interests.md`

    return hasText(readText(file)) ? file : '（なし）'
  }

  private clearPending(): Record<string, undefined> {
    return Object.fromEntries(this.pendingKeys.map(key => [key, undefined]))
  }

  /** 実行中でなければ true を返す。finish まで辿り着かずに期限が切れた回は失敗として数えて印を消す。 */
  settlePending(): boolean {
    const pendingAt = this.state.get('pending_at_epoch')
    if (pendingAt === '') return true
    if (epochSeconds() - Number(pendingAt) < PENDING_TTL_SECONDS) return false

    this.state.update({ consecutive_failures: this.state.count('consecutive_failures') + 1, ...this.clearPending() })
    this.log('前回の実行が finish を呼ばずに終わったので失敗として数える')

    return true
  }

  /** 続けて失敗しすぎていれば、新着を諦めたことを失敗の記録に書き、advance で記録だけ進めて true を返す。 */
  giveUpIfFailing(label: string, title: string, advance: Record<string, StateValue>): boolean {
    if (this.state.count('consecutive_failures') < MAX_CONSECUTIVE_FAILURES) return false

    this.log(`${MAX_CONSECUTIVE_FAILURES}回続けて失敗したため、この新着（${label}）は諦めて記録だけ進める`)
    const body = `**${this.name}**\n\n${title} ${label} の要約の生成に${MAX_CONSECUTIVE_FAILURES}回続けて失敗した。ログ: ${this.logFile()}\n`
    this.log(recordFailure(body) ? '要約を諦めたことを失敗の記録に書いた' : '要約を諦めたことを失敗の記録に書けなかった')
    this.state.update({ ...advance, consecutive_failures: 0, last_checked_at: format(now(), '%Y-%m-%dT%H:%M:%S%z') })

    return true
  }

  /** 実行中の印を付け、前回の要約と古いログを消す。 */
  begin(pending: Record<string, StateValue>): void {
    this.state.update({ ...pending, pending_at_epoch: epochSeconds() })
    rmSync(this.summaryFile, { force: true })
    removeOlderThan(this.logDir, LOG_RETENTION_DAYS, name => name.endsWith('.log'))
  }

  countFailure(changes: Record<string, StateValue> = {}): void {
    this.state.update({ ...changes, consecutive_failures: this.state.count('consecutive_failures') + 1, last_checked_at: format(now(), '%Y-%m-%dT%H:%M:%S%z') })
  }

  /** 要約を見出しとリンクで挟んで通知に積む。持ち主に関わる変更が無い回は積まずに true を返す。 */
  private sendSummary(heading: string, link: string): boolean {
    const summary = readText(this.summaryFile) ?? ''
    if (summary.replace(/\s/g, '') === '対象の変更なし') return true
    if (queueOwnerNotify(`**${heading}**\n\n${summary}\n${link}\n`)) return true

    this.log('要約を通知に積めなかった')

    return false
  }

  /** finish の本体。成功なら advance で記録を進め、失敗なら数えて印を消す。 */
  finish(status: string, detail: string, label: string, heading: string, link: string, advance: Record<string, StateValue>): number {
    const hasSummary = (statSync(this.summaryFile, { throwIfNoEntry: false })?.size ?? 0) > 0
    if (status === 'ok' && hasSummary && this.sendSummary(heading, link)) {
      this.state.update({ ...advance, consecutive_failures: 0, last_checked_at: format(now(), '%Y-%m-%dT%H:%M:%S%z'), ...this.clearPending() })
      this.log(`完了: ${label} の要約を通知に積んだ`)
      console.log(`完了: ${label} の要約を通知に積んだ`)

      return 0
    }

    const reason = status === 'ok' && !hasSummary ? '要約が書き出されていない' : detail || '通知に積めなかった'
    this.countFailure(this.clearPending())
    this.log(`未完了: ${reason}。記録は進めず次回に回す`)
    console.log(`未完了: ${reason}。記録は進めず次回に回す`)

    return 0
  }
}

/** GitHub の正式リリース（下書きとプレリリースを除く）。 */
export type Release = { tag: string; published_at: string }

/** 正式リリースを公開の古い順に返す。取れなければ空にする。 */
export function stableReleases(repo: string): Release[] {
  const out = output(['gh', 'api', `repos/${repo}/releases?per_page=30`])
  if (out === undefined) return []

  try {
    const list = JSON.parse(out) as { tag_name: string; published_at: string; draft: boolean; prerelease: boolean }[]

    return list
      .filter(r => !r.draft && !r.prerelease)
      .map(r => ({ tag: r.tag_name, published_at: r.published_at }))
      .sort((a, b) => a.published_at.localeCompare(b.published_at))
  } catch {
    return []
  }
}

/** 記録より後に公開された正式リリースを返す。記録が無ければ最新の1件だけにする。 */
export function newReleases(repo: string, last: string): Release[] {
  const releases = stableReleases(repo)
  if (last === '') return releases.slice(-1)

  return releases.filter(r => r.published_at > last)
}

/** 各リリースのリリースノートを見出し付きで返す。1件でも取れなければ undefined を返す。 */
export function releaseNotes(repo: string, releases: Release[]): string | undefined {
  let text = ''
  for (const { tag } of releases) {
    const body = output(['gh', 'api', `repos/${repo}/releases/tags/${tag}`, '--jq', '.body'])
    if (body === undefined) return undefined

    text += `# ${tag}\n\n${body}\n\n`
  }

  return text
}

/** サブコマンドを振り分け、返した数を終了コードにする（数を返さなければ 0）。macOS のパイプへの出力は非同期なので process.exit で切らない。 */
export async function main(usage: string, commands: Record<string, (...args: string[]) => number | void | Promise<number | void>>): Promise<void> {
  const [name, ...args] = process.argv.slice(2)
  const handler = name === undefined ? undefined : commands[name]
  if (handler === undefined) {
    console.error(usage)
    process.exitCode = 2

    return
  }

  process.exitCode = (await handler(...args)) ?? 0
}
