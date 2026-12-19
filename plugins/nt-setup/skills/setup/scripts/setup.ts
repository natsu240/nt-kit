#!/usr/bin/env node
// setup のジョブを ~/.claude/ へ写して launchd（macOS）/ systemd のユーザー単位（Linux）/ orca automations に登録し、聞いた値（テンプレートの __<キー>__ を置き換える値）を保存する。

import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, closeSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

/** ジョブの定義。templates/<ジョブ名>/job.ts が default で書き出す。 */
export type Job = {
  /** setup.ts list に出す1行の説明。 */
  description: string
  /** [テンプレート, 写し先, 権限]。テンプレートはジョブのフォルダから見たパスで、どちらも __<キー>__ を置き換える。 */
  files?: [src: string, dest: string, mode: string][]
  /** 空にできない値。 */
  required?: string[]
  /** 渡されず保存もしていない値の既定値。 */
  defaults?: Record<string, string>
  /** ~/Library/LaunchAgents に置いて launchd に登録する plist のテンプレート。macOS でだけ使う。 */
  launchdPlist?: string
  /** ~/.config/systemd/user に置いて有効にする unit のテンプレート。macOS 以外でだけ使う。timer があれば timer を、無ければ service を入口にする。 */
  systemdUnits?: string[]
  /** この `uname -s`（Darwin・Linux）でだけ使えるジョブ。 */
  onlyOs?: string
  /** ~/.claude/scripts に一緒に写す、nt-setup の scripts/ の共通スクリプト（写した先のスクリプトが ./<名前> で読む）。 */
  scripts?: string[]
  /** orca automations に登録し、失敗したら false を返す。sync は登録の中身のハッシュが変わったときだけ呼び直す。 */
  register?: (s: Setup) => boolean
  postInstall?: (s: Setup) => void
  /** sync で書き換えた写しのパス（orca に登録し直したら "orca automations"）を受け取る。 */
  postSync?: (s: Setup, changed: string[]) => void
  /** sync のたびに呼ぶ検査。Claude に頼むことは `ask: ` で始まる行で出す。 */
  check?: (s: Setup) => void
  /** 失敗したら false を返す。 */
  uninstall?: (s: Setup) => boolean | void
}

/** bot の定義。bots/<フォルダ名>/bot.json に書く。 */
export type Bot = {
  /** Orca の bot 名。 */
  name: string
  /** bot list の linked の先頭に当てる語。 */
  linked?: string[]
  /** linked に出ないので sync は読まず、bot を作るときに人が繋ぐ先。 */
  linkedUnchecked?: string[]
  /** bot 専用の道具。src は URL かコマンド。 */
  tools?: { name: string; src: string }[]
  /** false なら bot-memory の hook が bot の MEMORY.md・memory/ への書き込みを止める。 */
  memory?: boolean
}

export type OrcaJob = {
  name: string
  trigger: string
  prompt: string
  /** 空なら事前チェックを付けない。 */
  precheck: string
  /** claude への追加の引数。 */
  extra: string
  /** automations なら中身の無い作業場所を使い回し、repo:<パス> なら実行のたびに新しいワークツリーで動かす。 */
  where: string
}

export type BotJob = {
  name: string
  /** bots/ のフォルダ名か bot 名。 */
  bot: string
  prompt: string
  /** cron か、改行区切りの --on の条件。 */
  when: string
  precheck: string
  /** Claude のモデルと effort（"--model <id> --effort <level>"）。 */
  model: string
  /** 結果の出し先。既定は none。 */
  results?: string
  /** プロンプトの末尾に足す禁止文。既定は BOT_PROMPT_RULE。 */
  forbid?: string
}

/** job.ts に渡す、値と登録の窓口。 */
export type Setup = {
  readonly home: string
  /** true なら launchctl / systemctl / orca を呼ばずに、登録する内容だけを決める。 */
  readonly dry: boolean
  val(key: string): string
  /** BOT の値が空なら今の orca automations に、あればその bot に登録する。 */
  registerJob(job: OrcaJob): boolean
  registerOrca(job: OrcaJob): boolean
  registerBot(job: BotJob): boolean
  /** 名前の orca automations を外す。dry なら何もしない。 */
  removeAutomation(name: string): boolean
  removeAutomationsByPrefix(prefix: string): boolean
  botName(folder: string): string
  /** コマンドを動かす。check が false でなければ失敗で setup を止める。 */
  run(argv: string[], options?: RunOptions): { status: number; stdout: string }
  /** sync を呼ぶ mod を待たせないよう、コマンドを切り離して走らせ、出力をログに足す。 */
  detach(argv: string[], log: string): void
  die(message: string): never
}

type RunOptions = { capture?: boolean; check?: boolean; input?: string; cwd?: string; merge?: boolean }

const HOME = process.env.HOME ?? ''

const SETUP_TS = resolve(import.meta.dirname, 'setup.ts')
const SETUP_DIR = resolve(import.meta.dirname, '..')
const ORCA_BOTS_DIR = `${HOME}/.orca/bots`
const STATE_DIR = process.env.NT_SETUP_STATE_DIR || `${HOME}/.claude/state/nt-setup`
const AUTOMATIONS_WORKSPACE = `${STATE_DIR}/automations`
// 登録したか、登録しないと決めたジョブ名（初回は今のテンプレート全部）。ここに無いテンプレートを、プラグインの更新で増えたジョブとして扱う。
const KNOWN_FILE = `${STATE_DIR}/.known-jobs`
const LAUNCH_AGENTS_DIR = process.env.NT_SETUP_LAUNCH_AGENTS_DIR || `${HOME}/Library/LaunchAgents`
const SYSTEMD_USER_DIR = process.env.NT_SETUP_SYSTEMD_DIR || `${HOME}/.config/systemd/user`
/** `uname -s` と同じ OS の名前。テストは NT_SETUP_OS で差し替える。 */
const OS = process.env.NT_SETUP_OS || ({ darwin: 'Darwin', linux: 'Linux' } as Record<string, string>)[process.platform] || process.platform
// WSL では ~/.local/bin/orca が Windows 側の Orca に繋ぐため、Linux では WSL のランタイムに直接繋ぐ ~/.orca/cli/bin/orca を先に探させる。
const ORCA_CLI_BIN = OS === 'Linux' ? `${HOME}/.orca/cli/bin:` : ''
process.env.PATH = `${ORCA_CLI_BIN}${HOME}/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${process.env.PATH ?? ''}`
const SCRIPTS_DIR = `${HOME}/.claude/scripts`

// bot を作る・繋ぐ ask に添える手順。
const BOT_STEPS = 'orca computer で Orca の画面から作業しろ。「bot の一覧を取れなかった」なら Orca が起動しているかを確かめろ。定義（setup のフォルダの bots/<フォルダ名>/）のある bot は、SOUL.md に定義の SOUL.md、繋ぐ先に bot.json の linked・linkedUnchecked を使え。定義の無い bot の SOUL.md は、1行目に担当（ユーザーに聞く）を書き、「bot の名前で外に書き込むな。orca bot reply・orca slack を使わず、起動元へ返事をするな」と書け。Who can ask は持ち主だけにし、権限は Full access のままにしろ。Google のアカウント・GitHub の組織とリポジトリは、押す前にユーザーに確認しろ。GitHub を繋ぐ bot は Orca GitHub アプリを対象の組織に入れさせ、管理者の承認で止まったらユーザーに相談しろ。'
const BOT_PROMPT_RULE = 'bot の名前で外に書き込むな。`orca bot reply`・`orca slack` を使うな。起動元への返事を最後のメッセージに書くな。'

/** setup を止める。message が空なら何も出さない（失敗したコマンドが自分で出している）。 */
class Exit extends Error {
  readonly status: number

  constructor(status: number, message = '') {
    super(message)
    this.status = status
  }
}

function die(message: string): never {
  throw new Exit(1, `setup: ${message}`)
}

let dry = (process.env.NT_SETUP_DRY_REGISTER ?? '') !== ''
let values: Record<string, string> = {}
/** 登録の中身のハッシュ。1つのジョブで複数登録するときは繋げる。 */
let registered = ''

const val = (key: string): string => values[key] ?? ''
const has = (key: string): boolean => Object.hasOwn(values, key)

function run(argv: string[], options: RunOptions = {}): { status: number; stdout: string } {
  const r = spawnSync(argv[0], argv.slice(1), {
    cwd: options.cwd,
    input: options.input,
    encoding: 'utf8',
    stdio: [options.input === undefined ? 'ignore' : 'pipe', options.capture ? 'pipe' : 'inherit', options.capture && options.merge ? 'pipe' : 'inherit'],
    maxBuffer: 64 * 1024 * 1024,
  })
  const status = r.status ?? 1
  if (status !== 0 && options.check !== false) throw new Exit(status)

  return { status, stdout: (r.stdout ?? '') + (options.merge ? (r.stderr ?? '') : '') }
}

/** 標準出力を取る。失敗したら undefined を返す。 */
function capture(argv: string[], merge = false): string | undefined {
  const r = run(argv, { capture: true, check: false, merge })

  return r.status === 0 ? r.stdout : undefined
}

/** run の出力をコマンド置換と同じく末尾の改行を落として出す。 */
const printOutput = (text: string): void => console.log(text.replace(/\n+$/, ''))

function detach(argv: string[], log: string): void {
  mkdirSync(dirname(log), { recursive: true })
  const fd = openSync(log, 'a')
  spawn(argv[0], argv.slice(1), { detached: true, stdio: ['ignore', fd, fd] }).unref()
  closeSync(fd)
}

const sha1 = (text: string | Buffer): string => createHash('sha1').update(text).digest('hex')
const isFile = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false
const isDir = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false
const subdirs = (dir: string): string[] => (isDir(dir) ? readdirSync(dir).sort().filter(name => isDir(join(dir, name))) : [])

function parse<T>(text: string): T | undefined {
  try {
    return JSON.parse(text) as T
  } catch {
    return undefined
  }
}

const readJson = <T>(path: string): T | undefined => (isFile(path) ? parse<T>(readFileSync(path, 'utf8')) : undefined)

// ジョブ（templates/）と bot の定義（bots/）を探すフォルダ。nt-setup の分の後に、同じマーケットプレイスの他のプラグインの setup/ を並べる。NT_SETUP_EXTRA_ROOTS（: 区切り）があればその代わりにそれを使う。
function setupRoots(): string[] {
  const roots = [SETUP_DIR]
  const extra = process.env.NT_SETUP_EXTRA_ROOTS
  if (extra !== undefined) return [...roots, ...extra.split(':').filter(r => r !== '')]

  // リポジトリでは plugins/<プラグイン>/setup、プラグインのキャッシュでは <マーケットプレイス>/<プラグイン>/<版>/setup にある。
  // キャッシュの版はコミットの SHA で並びに意味が無いので、nt-setup と同じ版を選び、無ければ一番新しく置かれたものを選ぶ。
  const version = basename(resolve(SETUP_DIR, '../..'))
  const plugins = resolve(SETUP_DIR, '../../..')
  for (const plugin of subdirs(plugins)) {
    if (isDir(join(plugins, plugin, 'setup'))) roots.push(join(plugins, plugin, 'setup'))
  }

  const marketplace = resolve(SETUP_DIR, '../../../..')
  for (const plugin of subdirs(marketplace)) {
    const versions = subdirs(join(marketplace, plugin))
      .map(v => join(marketplace, plugin, v, 'setup'))
      .filter(isDir)
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
    const found = versions.find(dir => basename(dirname(dir)) === version) ?? versions[0]
    if (found !== undefined) roots.push(found)
  }

  return [...new Set(roots)]
}

function findJob(job: string): string | undefined {
  return setupRoots()
    .map(root => join(root, 'templates', job))
    .find(dir => isFile(join(dir, 'job.ts')))
}

function jobDir(job: string): string {
  return findJob(job) ?? die(`ジョブが無い: ${job}（setup.ts list で一覧を見られる）`)
}

async function importJob(dir: string): Promise<Job> {
  return ((await import(pathToFileURL(join(dir, 'job.ts')).href)) as { default: Job }).default
}

/** この OS で使えるジョブか。 */
const isSupported = (job: Job): boolean => job.onlyOs === undefined || job.onlyOs === OS

async function loadJob(dir: string): Promise<Job> {
  const job = await importJob(dir)
  for (const [key, value] of Object.entries(job.defaults ?? {})) {
    if (!has(key)) values[key] = value
  }

  return job
}

type LoadedBot = { dir: string; bot: Bot }

function loadBot(folder: string): LoadedBot | undefined {
  for (const root of setupRoots()) {
    const dir = join(root, 'bots', folder)
    const bot = readJson<Bot>(join(dir, 'bot.json'))
    if (bot !== undefined) return { dir, bot }
  }

  return undefined
}

// ジョブの BOT は bots/ のフォルダ名で、定義があればその bot 名を、無ければ BOT をそのまま bot 名として返す。
function botName(folder: string): string {
  return loadBot(folder)?.bot.name || folder
}

// TASK_NAME を持つジョブは、名前ごとに別の登録にする。
function instanceName(job: string): string {
  if (!has('TASK_NAME')) return job

  const task = val('TASK_NAME')
  if (!/^[A-Za-z0-9-]+$/.test(task)) die(`TASK_NAME は英数字とハイフンで書け: ${task}`)

  return `${job}@${task}`
}

const stateFile = (instance: string): string => `${STATE_DIR}/${instance}.json`

// nt-kit を入れた GitHub のリポジトリ（owner/name）。マーケットプレイスの一覧に無ければ空。
function pluginRepo(): string {
  const known = readJson<Record<string, { source?: { repo?: string } }>>(`${HOME}/.claude/plugins/known_marketplaces.json`)

  return known?.['nt-kit']?.source?.repo ?? ''
}

function render(text: string): string {
  let out = text.replaceAll('__HOME__', () => HOME).replaceAll('__USER__', () => process.env.USER ?? '')
  if (out.includes('__PLUGIN_REPO__') || out.includes('__PLUGIN_OWNER__')) {
    const repo = pluginRepo()
    out = out.replaceAll('__PLUGIN_REPO__', () => repo).replaceAll('__PLUGIN_OWNER__', () => repo.split('/')[0])
  }

  for (const key of Object.keys(values).sort()) {
    if (key !== '') out = out.replaceAll(`__${key}__`, () => values[key])
  }

  return out
}

function expandDest(dest: string): string {
  const out = render(dest)

  return out.startsWith('~') ? HOME + out.slice(1) : out
}

// 中身が変わったときだけ一時ファイルに書いてから差し替え（launchd が実行中の写しを途中で書き換えない）、書き換えたら true を返す。
function writeIfChanged(dest: string, content: string | Buffer, mode: string): boolean {
  const next = Buffer.from(content)
  if (isFile(dest) && readFileSync(dest).equals(next)) {
    if (mode !== '') chmodSync(dest, Number.parseInt(mode, 8))

    return false
  }

  mkdirSync(dirname(dest), { recursive: true })
  const tmp = `${dest}.${randomBytes(3).toString('hex')}`
  writeFileSync(tmp, next, { flag: 'wx' })
  chmodSync(tmp, mode === '' ? 0o644 : Number.parseInt(mode, 8))
  renameSync(tmp, dest)

  return true
}

function saveValues(job: string, file: string): void {
  mkdirSync(STATE_DIR, { recursive: true })
  writeFileSync(`${file}.tmp`, `${JSON.stringify({ job, values, registered }, null, 2)}\n`, { mode: 0o600 })
  chmodSync(`${file}.tmp`, 0o600)
  renameSync(`${file}.tmp`, file)
}

// 値は <キー>=<値> か、ファイルの中身を渡す <キー>=@<ファイル> で受け取る。
function parseArgs(args: string[]): void {
  for (const arg of args) {
    const at = arg.indexOf('=')
    if (at < 0) die(`引数は <キー>=<値> の形で渡せ: ${arg}`)

    let value = arg.slice(at + 1)
    if (value.startsWith('@')) {
      if (!isFile(value.slice(1))) die(`ファイルが無い: ${value.slice(1)}`)
      value = readFileSync(value.slice(1), 'utf8').replace(/\n+$/, '')
    }

    values[arg.slice(0, at)] = value
  }
}

function checkRequired(job: Job): void {
  const missing = (job.required ?? []).filter(key => val(key) === '')
  if (missing.length > 0) die(`値が足りない: ${missing.join(' ')}`)
}

type Rendered = { changed: string[]; plist: string; units: string[]; unitsChanged: boolean }

// 書き換えた写しのパスと、plist の写し先（macOS）か置いた unit の名前（それ以外）を返す。
function renderFiles(job: Job, dir: string): Rendered {
  const changed: string[] = []
  for (const [src, dest, mode] of job.files ?? []) {
    const path = expandDest(dest)
    if (writeIfChanged(path, render(readFileSync(join(dir, render(src)), 'utf8')), mode)) changed.push(path)
  }

  for (const script of job.scripts ?? []) {
    const path = join(SCRIPTS_DIR, script)
    if (writeIfChanged(path, readFileSync(join(SETUP_DIR, 'scripts', script)), '644')) changed.push(path)
  }

  if (OS !== 'Darwin') return { changed, plist: '', ...renderUnits(job, dir, changed) }
  if (job.launchdPlist === undefined) return { changed, plist: '', units: [], unitsChanged: false }

  const plist = join(LAUNCH_AGENTS_DIR, render(job.launchdPlist))
  if (writeIfChanged(plist, render(readFileSync(join(dir, job.launchdPlist), 'utf8')), '')) changed.push(plist)

  return { changed, plist, units: [], unitsChanged: false }
}

function renderUnits(job: Job, dir: string, changed: string[]): { units: string[]; unitsChanged: boolean } {
  const units: string[] = []
  let unitsChanged = false
  for (const unit of job.systemdUnits ?? []) {
    const dest = join(SYSTEMD_USER_DIR, render(unit))
    if (writeIfChanged(dest, render(readFileSync(join(dir, unit), 'utf8')), '644')) {
      changed.push(dest)
      unitsChanged = true
    }
    units.push(basename(dest))
  }

  return { units, unitsChanged }
}

// 起動の入口になる unit（timer があれば timer、無ければ service）。
function entryUnits(units: string[]): string[] {
  const timers = units.filter(u => u.endsWith('.timer'))

  return timers.length > 0 ? timers : units
}

// WSL で systemd を有効にしていなければ、ユーザー単位は動いていない。
function systemdRunning(): boolean {
  // degraded でも 0 以外で終わるので、終了コードでなく出力を見る。
  const state = run(['systemctl', '--user', 'is-system-running'], { capture: true, check: false }).stdout.trim()

  return state === 'running' || state === 'degraded'
}

// timer は今から動かし、timer の無い service はログイン時に動くよう有効にするだけにする。失敗したら false を返す。
function registerSystemd(units: string[]): boolean {
  if (dry || units.length === 0) return true
  if (!systemdRunning()) {
    console.log(`systemd のユーザー単位が動いていないので登録しなかった: ${units.join(' ')}`)

    return true
  }

  if (run(['systemctl', '--user', 'daemon-reload'], { check: false }).status !== 0) return false
  for (const unit of entryUnits(units)) {
    const enabled = run(['systemctl', '--user', 'enable', unit], { check: false }).status === 0
    if (!enabled || (unit.endsWith('.timer') && run(['systemctl', '--user', 'restart', unit], { check: false }).status !== 0)) {
      console.log(`systemd に登録できなかった: ${unit}`)

      return false
    }
    console.log(`systemd に登録した: ${unit}`)
  }

  return true
}

function unregisterSystemd(unit: string): void {
  if (!dry && systemdRunning()) run(['systemctl', '--user', 'disable', '--now', unit], { capture: true, check: false, merge: true })
  const path = join(SYSTEMD_USER_DIR, unit)
  if (!isFile(path)) return

  rmSync(path, { force: true })
  console.log(`systemd から外した: ${unit}`)
}

const uid = (): string => String(process.getuid?.() ?? '')

function registerLaunchd(plist: string): void {
  const label = basename(plist, '.plist')
  if (dry) return

  run(['launchctl', 'bootout', `gui/${uid()}/${label}`], { capture: true, check: false, merge: true })
  run(['launchctl', 'bootstrap', `gui/${uid()}`, plist])
  console.log(`launchd に登録した: ${label}`)
}

function unregisterLaunchd(label: string): void {
  if (dry || OS !== 'Darwin') return

  run(['launchctl', 'bootout', `gui/${uid()}/${label}`], { capture: true, check: false, merge: true })
  const plist = join(LAUNCH_AGENTS_DIR, `${label}.plist`)
  if (!isFile(plist)) return

  rmSync(plist, { force: true })
  console.log(`launchd から外した: ${label}`)
}

function ensureAutomationsWorkspace(): boolean {
  if (!isDir(`${AUTOMATIONS_WORKSPACE}/.git`)) {
    mkdirSync(AUTOMATIONS_WORKSPACE, { recursive: true })
    if (run(['git', '-C', AUTOMATIONS_WORKSPACE, 'init', '--quiet'], { check: false }).status !== 0) return false
    if (run(['git', '-C', AUTOMATIONS_WORKSPACE, 'commit', '--quiet', '--allow-empty', '-m', 'orca automations の作業場所'], { check: false }).status !== 0) return false
  }

  const repos = capture(['orca', 'repo', 'list', '--json'])
  if (repos === undefined) return false
  if ((parse<{ result?: { repos?: { path?: string }[] } }>(repos)?.result?.repos ?? []).some(r => r.path === AUTOMATIONS_WORKSPACE)) return true

  return capture(['orca', 'repo', 'add', '--path', AUTOMATIONS_WORKSPACE, '--json']) !== undefined
}

function orcaRemoveWhere(match: (name: string) => boolean): boolean {
  const list = capture(['orca', 'automations', 'list', '--json'])
  const automations = list === undefined ? undefined : parse<{ result?: { automations?: { id?: string; name?: string }[] } }>(list)?.result?.automations
  if (automations === undefined) return false

  return automations.every(a => !a.id || !match(a.name ?? '') || capture(['orca', 'automations', 'remove', a.id, '--json']) !== undefined)
}

// sync はこのハッシュが変わったときだけ登録し直す。
const hashArgs = (args: string[]): string => sha1(args.map(a => `${a}\n`).join(''))

function createAutomation(args: string[], label: string): boolean {
  const r = run(['orca', 'automations', 'create', ...args], { capture: true, check: false, merge: true })
  if (r.status !== 0) {
    console.log(`orca automations に登録できなかった: ${label}`)
    printOutput(r.stdout)

    return false
  }

  console.log(`orca automations に登録した: ${label}`)

  return true
}

function registerOrca({ name, trigger, prompt, precheck, extra, where }: OrcaJob): boolean {
  const args = ['--name', name, '--trigger', trigger, '--timezone', 'Asia/Tokyo', '--provider', 'claude', `--extra-agent-args=${extra}`, '--prompt', prompt, '--enabled', '--json']
  if (precheck !== '') args.push('--precheck', precheck)
  if (where === 'automations') args.push('--workspace', `path:${AUTOMATIONS_WORKSPACE}`)
  else args.push('--repo', `path:${where.replace(/^repo:/, '')}`, '--workspace-mode', 'new-per-run')
  registered += hashArgs(args)
  if (dry) return true
  if (where === 'automations' && !ensureAutomationsWorkspace()) return false
  if (!orcaRemoveWhere(n => n === name)) return false

  return createAutomation(args, name)
}

// Orca は --agent の無い --model を bot 自身のエージェントに渡し、Antigravity の bot は haiku 等を Unknown model ID で断るので、モデルを渡すときは --agent claude を添える。
function registerBot({ name, bot: folder, prompt, when, precheck, model, results = 'none', forbid = BOT_PROMPT_RULE }: BotJob): boolean {
  const bot = botName(folder)
  const args = ['--name', name, '--bot', bot, '--prompt', `${prompt} ${forbid}`, '--results-to', results, '--enabled', '--json']
  if (when.includes('.')) args.push(...when.split('\n').filter(rule => rule !== '').flatMap(rule => ['--on', rule]))
  else args.push('--trigger', when, '--timezone', 'Asia/Tokyo')
  if (model !== '') args.push('--agent', 'claude', ...model.split(/\s+/).filter(w => w !== ''))
  if (precheck !== '') args.push('--precheck', precheck)
  registered += hashArgs(args)
  if (dry) return true
  if (!ensureBot(folder)) return false
  if (!orcaRemoveWhere(n => n === name)) return false

  return createAutomation(args, `${name}（bot: ${bot}）`)
}

// bot は Orca の画面でしか作れないので、無ければ作る手順を出して失敗を返す。
function ensureBot(folder: string): boolean {
  const bot = botName(folder)
  const r = run(['orca', 'bot', 'list', '--json'], { capture: true, check: false, merge: true })
  if (r.status !== 0) {
    console.log(`Orca の bot の一覧を取れなかった: ${bot}`)
    printOutput(r.stdout)

    return false
  }

  if ((parse<{ result?: { bots?: { name?: string }[] } }>(r.stdout)?.result?.bots ?? []).some(b => b.name === bot)) return true

  const loaded = loadBot(folder)
  const dir = loaded === undefined ? undefined : findOrcaBot(savedBot(folder, 'id'), loaded.bot.name)
  if (loaded !== undefined && dir !== undefined) {
    renameAsk(loaded, readJson<{ name?: string }>(join(dir, 'bot.json'))?.name ?? '')

    return false
  }

  console.log(`ask: Orca に bot ${bot} が無く、nt-setup のジョブを ${bot} へ登録できない。${bot} という名前で bot を作れ。${BOT_STEPS}`)

  return false
}

function registerJob(job: OrcaJob): boolean {
  if (val('BOT') === '') return registerOrca(job)

  return registerBot({ name: job.name, bot: val('BOT'), prompt: job.prompt, when: job.trigger, precheck: job.precheck, model: job.extra })
}

const setup: Setup = {
  home: HOME,
  get dry() {
    return dry
  },
  val,
  registerJob,
  registerOrca,
  registerBot,
  removeAutomation: name => dry || orcaRemoveWhere(n => n === name),
  removeAutomationsByPrefix: prefix => dry || orcaRemoveWhere(n => n.startsWith(prefix)),
  botName,
  run,
  detach,
  die,
}

// 前回の sync が覚えた id の bot を先に、無ければ bot.json の name が定義の name の bot を探し、Orca の bot のフォルダを返す。
function findOrcaBot(id: string, name: string): string | undefined {
  const bots = subdirs(ORCA_BOTS_DIR)
    .map(d => ({ dir: join(ORCA_BOTS_DIR, d), info: readJson<{ id?: string; name?: string }>(join(ORCA_BOTS_DIR, d, 'bot.json')) }))
    .filter(b => b.info !== undefined)

  return (bots.find(b => id !== '' && b.info?.id === id) ?? bots.find(b => (b.info?.name ?? '') === name))?.dir
}

// sync が覚えた bot の値（id か、前回書いた SOUL.md のハッシュ soul）を返す。
function savedBot(folder: string, key: 'id' | 'soul'): string {
  return readJson<Record<string, string>>(`${STATE_DIR}/bots/${folder}.json`)?.[key] ?? ''
}

function saveBot(folder: string, id: string, soul: string): void {
  mkdirSync(`${STATE_DIR}/bots`, { recursive: true })
  writeFileSync(`${STATE_DIR}/bots/${folder}.json`, `${JSON.stringify({ id, soul }, null, 2)}\n`)
}

function renameAsk({ dir, bot }: LoadedBot, actual: string): void {
  console.log(`ask: Orca の bot ${actual} の名前が、定義（${dir}/bot.json の name）の ${bot.name} と違う。Orca の画面で名前を戻すか、name を直す PR を出すかをユーザーに聞け。`)
}

function writeSoul(dir: string, soul: string): void {
  writeIfChanged(soul, readFileSync(join(dir, 'SOUL.md')), '')
}

const hashFile = (path: string): string => (isFile(path) ? sha1(readFileSync(path)) : '')

// bot の SOUL.md が前回書いた中身のままならテンプレートで書き換え、誰かが直していれば書き換えずに知らせる。覚えておく中身のハッシュを返す。
function syncSoul(folder: string, { dir, bot }: LoadedBot, soul: string, saved: string): string {
  const current = hashFile(soul)
  const template = hashFile(join(dir, 'SOUL.md'))
  if (current === template) return template

  if (saved !== '' && current === saved) {
    writeSoul(dir, soul)
    console.log(`bot の SOUL.md をテンプレートに合わせた: ${bot.name}`)

    return template
  }

  console.log(`ask: Orca の bot ${bot.name} の SOUL.md（${soul}）が、正本の ${dir}/SOUL.md と違う。diff をユーザーに見せ、bot の中身を正本に取り込む PR を出すか、bot の SOUL.md を正本に戻すかを聞け。戻すなら \`node ${SETUP_TS} reset-soul ${folder}\` を実行しろ。`)

  return saved
}

// bots/<フォルダ>/settings.json があれば、bot のフォルダの .claude/settings.json をその中身に揃える。Orca は bot をそのフォルダで --setting-sources=user,project,local で起動するので、bot の回だけに効く。
function syncBotSettings({ dir, bot }: LoadedBot, orcaDir: string): void {
  const src = join(dir, 'settings.json')
  if (!isFile(src)) return

  if (writeIfChanged(join(orcaDir, '.claude/settings.json'), readFileSync(src), '')) console.log(`bot の設定をテンプレートに合わせた: ${bot.name}`)
}

type OwnTool = { name?: string; signIn?: { state?: string } | null }

function ownTools(bot: string): OwnTool[] | undefined {
  const out = capture(['orca', 'bot', 'tools', '--bot', bot, '--json'])

  return out === undefined ? undefined : (parse<{ result?: { own?: OwnTool[] } }>(out)?.result?.own ?? [])
}

// bot 名・繋ぐ先は CLI で変えられないので食い違いを知らせ、bot 専用の道具は足りなければ足す。
function checkOrcaBot(loaded: LoadedBot, id: string, actual: string): void {
  const { bot } = loaded
  if (actual !== bot.name) renameAsk(loaded, actual)
  if (dry) return

  const list = capture(['orca', 'bot', 'list', '--json'])
  if (list === undefined) return

  const bots = parse<{ result?: { bots?: { id?: string; linked?: string[] }[] } }>(list)?.result?.bots ?? []
  const linked = bots.filter(b => b.id === id).flatMap(b => b.linked ?? [])
  for (const prefix of bot.linked ?? []) {
    if (!linked.some(l => l.startsWith(prefix))) console.log(`ask: Orca の bot ${actual} に ${prefix} が繋がっていない。${BOT_STEPS}`)
  }

  const own = ownTools(actual)
  if (own === undefined) return

  for (const tool of bot.tools ?? []) {
    if (own.some(t => t.name === tool.name)) continue

    if (capture(['orca', 'bot', 'tools', 'add', tool.src, '--name', tool.name, '--bot', actual, '--json'], true) !== undefined) {
      console.log(`bot に道具を足した: ${actual} の ${tool.name}`)
    } else {
      console.log(`ask: Orca の bot ${actual} に道具 ${tool.name}（${tool.src}）を足せなかった。\`orca bot tools add\` を手で試し、出たエラーをユーザーに見せろ。`)
    }
  }

  for (const tool of ownTools(actual) ?? []) {
    if (tool.signIn == null || tool.signIn.state === 'signed-in') continue

    console.log(`ask: Orca の bot ${actual} の道具 ${tool.name} がサインインしていない。\`orca bot tools connect ${tool.name} --bot ${actual}\` でブラウザのサインインを始め、パスワードの入力はユーザーに頼め。`)
  }
}

// bots/ の定義ごとに Orca の bot を探して合わせる。bot がまだ無ければ、ジョブの登録時の ensureBot が知らせるので何もしない。
function syncBots(): void {
  for (const root of setupRoots()) {
    for (const folder of subdirs(join(root, 'bots'))) {
      const loaded = loadBot(folder)
      const orcaDir = loaded === undefined ? undefined : findOrcaBot(savedBot(folder, 'id'), loaded.bot.name)
      if (loaded === undefined || orcaDir === undefined) continue

      const info = readJson<{ id?: string; name?: string }>(join(orcaDir, 'bot.json')) ?? {}
      const soul = syncSoul(folder, loaded, join(orcaDir, 'SOUL.md'), savedBot(folder, 'soul'))
      syncBotSettings(loaded, orcaDir)
      checkOrcaBot(loaded, info.id ?? '', info.name ?? '')
      saveBot(folder, info.id ?? '', soul)
    }
  }
}

// bot の SOUL.md を正本の中身に戻し、書いた中身として覚える。
function cmdResetSoul(folder: string | undefined): void {
  if (folder === undefined) die('bot のフォルダ名を渡せ')

  const loaded = loadBot(folder) ?? die(`bot の定義が無い: ${folder}`)
  const orcaDir = findOrcaBot(savedBot(folder, 'id'), loaded.bot.name) ?? die(`Orca に bot ${loaded.bot.name} が無い`)
  writeSoul(loaded.dir, join(orcaDir, 'SOUL.md'))
  saveBot(folder, readJson<{ id?: string }>(join(orcaDir, 'bot.json'))?.id ?? '', hashFile(join(orcaDir, 'SOUL.md')))
  console.log(`bot の SOUL.md を正本に戻した: ${loaded.bot.name}`)
}

type Template = { name: string; description: string; dir: string }

// ジョブ名・説明・テンプレートのフォルダ。手順はフォルダの ../../references/<ジョブ名>.md にある。
async function templates(): Promise<Template[]> {
  const out: Template[] = []
  for (const root of setupRoots()) {
    for (const name of subdirs(join(root, 'templates'))) {
      const dir = join(root, 'templates', name)
      if (!isFile(join(dir, 'job.ts'))) continue

      const job = await importJob(dir)
      if (isSupported(job)) out.push({ name, description: job.description, dir })
    }
  }

  return out
}

async function cmdList(): Promise<void> {
  for (const t of await templates()) console.log(`${t.name}\t${t.description}\t${t.dir}`)
}

async function cmdInstall(name: string | undefined, args: string[]): Promise<void> {
  if (name === undefined) die('ジョブ名を渡せ')

  const dir = jobDir(name)
  parseArgs(args)
  const instance = instanceName(name)
  const file = stateFile(instance)
  if (isFile(file)) values = { ...(readJson<{ values?: Record<string, string> }>(file)?.values ?? {}), ...values }
  const job = await loadJob(dir)
  if (!isSupported(job)) die(`この OS（${OS}）では使えないジョブ: ${name}`)
  checkRequired(job)
  const { changed, plist, units } = renderFiles(job, dir)
  for (const path of changed) console.log(`写した: ${path}`)
  registered = ''
  if (plist !== '') registerLaunchd(plist)
  if (!registerSystemd(units)) throw new Exit(1)
  if (job.register && !job.register(setup)) throw new Exit(1)
  saveValues(name, file)
  job.postInstall?.(setup)
  await markKnown(name)
  console.log(`完了: ${instance}`)
}

// 一覧が無ければ今のテンプレートを全部既知にして作り、作ったときは true を返す。
async function seedKnown(): Promise<boolean> {
  if (isFile(KNOWN_FILE)) return false

  mkdirSync(STATE_DIR, { recursive: true })
  writeFileSync(KNOWN_FILE, (await templates()).map(t => `${t.name}\n`).join(''))

  return true
}

const knownJobs = (): string[] => (isFile(KNOWN_FILE) ? readFileSync(KNOWN_FILE, 'utf8').split('\n') : [])

async function markKnown(job: string): Promise<void> {
  await seedKnown()
  if (!knownJobs().includes(job)) writeFileSync(KNOWN_FILE, `${job}\n`, { flag: 'a' })
}

/** 保存した値のファイルを名前の順に返す。 */
function stateFiles(): string[] {
  if (!isDir(STATE_DIR)) return []

  return readdirSync(STATE_DIR)
    .filter(f => f.endsWith('.json'))
    .sort()
    .map(f => join(STATE_DIR, f))
    .filter(isFile)
}

const savedJob = (file: string): string => readJson<{ job?: string }>(file)?.job ?? ''
const isInstalled = (job: string): boolean => stateFiles().some(f => savedJob(f) === job)

// 一覧に無いテンプレートのうち、登録していないものは Claude に聞かせる。一覧が無い初回は今のテンプレートを全部既知にするだけにする。
async function syncNewJobs(): Promise<void> {
  if (await seedKnown()) return

  for (const t of await templates()) {
    if (knownJobs().includes(t.name)) continue

    if (isInstalled(t.name)) {
      await markKnown(t.name)
      continue
    }

    console.log(`ask: nt-setup に新しいジョブ ${t.name}（${t.description}）が増えたが、登録していない。ユーザーの依頼より先に、Skill ツールで nt-setup:setup を起動し、その手順どおり承認を取って登録しろ。ユーザーが登録しないと言ったら \`node ${SETUP_TS} skip ${t.name}\` を実行しろ。`)
  }
}

const today = (): string => new Date().toLocaleDateString('sv-SE')

// プラグイン・ジョブ自身がうまく動かなかった記録（持ち主には届けていない）があれば、1日1回 Claude に直させる。
function syncFailures(): void {
  const dir = `${HOME}/.claude/state/owner-notify/failures`
  const marker = `${STATE_DIR}/.failures-asked`
  if (!isDir(dir)) return

  const count = readdirSync(dir).filter(f => f.endsWith('.md') && isFile(join(dir, f))).length
  if (count === 0) return
  if (isFile(marker) && readFileSync(marker, 'utf8').trim() === today()) return

  writeFileSync(marker, `${today()}\n`)
  console.log(`ask: nt-kit のジョブ・mod がうまく動かなかった記録が ${count} 件ある（${dir}）。持ち主には届けていない。今の依頼の後で、記録を読んで原因を nt-kit で直す作業を worktree_start で立ててよいかをユーザーに1行で聞け。直した記録と、直すまでもないと決めた記録は消せ。`)
}

async function cmdSkip(job: string | undefined): Promise<void> {
  if (job === undefined) die('ジョブ名を渡せ')

  jobDir(job)
  await markKnown(job)
  console.log(`登録しないジョブとして記録した: ${job}`)
}

// 値を保存する仕組みより前に入れた launchd のジョブは値の記録が無く、写しが古いまま残る。聞く値が無く plist が置いてあれば、登録済みとして記録する。
async function adoptUnrecordedJobs(): Promise<void> {
  for (const t of await templates()) {
    if (isInstalled(t.name)) continue

    values = {}
    const job = await loadJob(t.dir)
    if (job.launchdPlist === undefined || (job.required ?? []).length > 0) continue
    if (!isFile(join(LAUNCH_AGENTS_DIR, render(job.launchdPlist)))) continue

    registered = ''
    saveValues(t.name, stateFile(t.name))
  }
}

/** 登録の中身が変わっていれば登録し直す。登録し直したら true、失敗したら false を返す。 */
function reregister(job: Job, before: string): boolean | undefined {
  registered = ''
  if (!job.register) return undefined

  const savedDry = dry
  dry = true
  job.register(setup)
  dry = savedDry
  if (registered === before) return undefined

  registered = ''
  if (job.register(setup)) return true

  registered = before

  return false
}

async function syncJob(file: string): Promise<boolean> {
  const name = savedJob(file)
  const dir = name === '' ? undefined : findJob(name)
  if (dir === undefined) return true

  const instance = basename(file, '.json')
  const saved = readJson<{ values?: Record<string, string>; registered?: string }>(file) ?? {}
  values = saved.values ?? {}
  const job = await loadJob(dir)
  if (!isSupported(job)) return true

  const { changed, plist, units, unitsChanged } = renderFiles(job, dir)
  if (plist !== '' && changed.includes(plist)) registerLaunchd(plist)
  const unitsOk = !unitsChanged || registerSystemd(units)
  const result = reregister(job, saved.registered ?? '')
  if (result) changed.push('orca automations')
  saveValues(name, file)
  if (changed.length > 0) {
    console.log(`${instance}: ${changed.join(' ')}`)
    job.postSync?.(setup, changed)
  }

  try {
    job.check?.(setup)
  } catch {
    // 検査の失敗で sync を止めない。
  }

  return result !== false && unitsOk
}

// 保存した値でテンプレートから写しを描き直し、変わったものだけ書き換えて登録し直す。
async function cmdSync(): Promise<void> {
  const lock = `${STATE_DIR}/.sync.lock`
  mkdirSync(STATE_DIR, { recursive: true })
  // 対話のセッションを同時に開くと sync が並んで走り、orca に同じ登録が2件できるので1本に絞る。
  const held = statSync(lock, { throwIfNoEntry: false })
  if (held && Date.now() - held.mtimeMs > 10 * 60 * 1000) rmSync(lock, { recursive: true, force: true })
  try {
    mkdirSync(lock)
  } catch {
    return
  }

  try {
    await adoptUnrecordedJobs()
    const failed: string[] = []
    for (const file of stateFiles()) {
      if (!(await syncJob(file))) failed.push(basename(file, '.json'))
    }

    await syncNewJobs()
    syncFailures()
    syncBots()
    if (failed.length > 0) die(`orca automations / systemd への登録に失敗した（次の sync でやり直す）: ${failed.join(' ')}`)
  } finally {
    rmdirSync(lock)
  }
}

/** 登録が残っているジョブが写した共通スクリプト。 */
async function scriptsInUse(): Promise<Set<string>> {
  const used = new Set<string>()
  for (const file of stateFiles()) {
    const dir = findJob(savedJob(file))
    for (const script of dir === undefined ? [] : ((await importJob(dir)).scripts ?? [])) used.add(script)
  }

  return used
}

async function cmdUninstall(name: string | undefined, args: string[]): Promise<void> {
  if (name === undefined) die('ジョブ名を渡せ')

  const dir = jobDir(name)
  parseArgs(args)
  const instance = instanceName(name)
  const file = stateFile(instance)
  if (!isFile(file)) die(`登録されていない: ${instance}（TASK_NAME を持つジョブは TASK_NAME=<名前> も渡せ）`)

  values = readJson<{ values?: Record<string, string> }>(file)?.values ?? {}
  const job = await loadJob(dir)
  if (job.uninstall?.(setup) === false) throw new Exit(1)
  if (job.launchdPlist !== undefined) unregisterLaunchd(basename(render(job.launchdPlist), '.plist'))
  for (const unit of job.systemdUnits ?? []) unregisterSystemd(render(unit))
  for (const [, dest] of job.files ?? []) rmSync(expandDest(dest), { force: true })
  rmSync(file, { force: true })

  const used = await scriptsInUse()
  for (const script of job.scripts ?? []) {
    if (!used.has(script)) rmSync(join(SCRIPTS_DIR, script), { force: true })
  }

  console.log(`外した: ${instance}`)
}

const USAGE = '使い方: setup.ts list | install <ジョブ名> [<キー>=<値> | <キー>=@<ファイル>]... | sync | skip <ジョブ名> | uninstall <ジョブ名> [TASK_NAME=<名前>] | reset-soul <bot のフォルダ名>'

async function main([command, ...rest]: string[]): Promise<void> {
  if (command === 'list') return cmdList()
  if (command === 'install') return cmdInstall(rest[0], rest.slice(1))
  if (command === 'sync') return cmdSync()
  if (command === 'skip') return cmdSkip(rest[0])
  if (command === 'uninstall') return cmdUninstall(rest[0], rest.slice(1))
  if (command === 'reset-soul') return cmdResetSoul(rest[0])

  die(USAGE)
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2))
  } catch (error) {
    if (!(error instanceof Exit)) throw error
    if (error.message !== '') console.error(error.message)
    process.exitCode = error.status
  }
}
