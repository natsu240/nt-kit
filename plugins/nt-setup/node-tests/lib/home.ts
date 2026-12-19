// テストごとの一時 HOME。偽のコマンドを ~/.local/bin に置き、テンプレートを ~/.claude/scripts に写して node で動かす。

import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { after } from 'node:test'

export const SETUP_DIR = resolve(import.meta.dirname, '../../skills/setup')
export const TEMPLATES = `${SETUP_DIR}/templates`
export const SETUP = `${SETUP_DIR}/scripts/setup.ts`
const SHARED_SCRIPTS = ['job-lib.ts']

/** 平日 2:00〜7:00 の事前チェックの休みに当たらない時刻（土曜の昼）。 */
export const SATURDAY_NOON = '2026-10-10T12:00:00+09:00'

/** 202610091200 の形の日本時間を NT_JOB_NOW の形にする。 */
export const jst = (stamp: string): string =>
  `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(8, 10)}:${stamp.slice(10, 12)}:00+09:00`

export type Run = { status: number; stdout: string; stderr: string }
export type RunOptions = { env?: Record<string, string>; input?: string; cwd?: string }

export class TestHome {
  readonly path: string
  readonly bin: string
  readonly scripts: string

  constructor() {
    this.path = mkdtempSync(join(tmpdir(), 'nt-test-'))
    this.bin = `${this.path}/.local/bin`
    this.scripts = `${this.path}/.claude/scripts`
    mkdirSync(this.bin, { recursive: true })
    mkdirSync(this.scripts, { recursive: true })
    after(() => rmSync(this.path, { recursive: true, force: true }))
  }

  /** 偽のコマンドを置く。body は bash で書く。 */
  fake(name: string, body: string): void {
    writeFileSync(`${this.bin}/${name}`, `#!/bin/bash\n${body}\n`)
    chmodSync(`${this.bin}/${name}`, 0o755)
  }

  /** 呼ばれたら名前を ~/calls に書いて失敗するだけの偽のコマンドを置く。 */
  fakeRecorders(names: string[]): void {
    for (const name of names) this.fake(name, `echo ${name} >>"$HOME/calls"\nexit 1`)
  }

  /** テンプレートを ~/.claude/scripts に写し、__HOME__ と values のキーを置き換える。写したスクリプトが読む共通スクリプトも写す。 */
  install(template: string, values: Record<string, string> = {}, name = basename(template)): string {
    let text = readFileSync(template, 'utf8').replaceAll('__HOME__', this.path)
    for (const [key, value] of Object.entries(values)) text = text.replaceAll(`__${key}__`, () => value)
    const dest = `${this.scripts}/${name}`
    writeFileSync(dest, text)
    for (const shared of SHARED_SCRIPTS) copyFileSync(`${SETUP_DIR}/scripts/${shared}`, `${this.scripts}/${shared}`)

    return dest
  }

  /** HOME をこの家にして node で動かす。NT_JOB_NOW を渡さなければ土曜の昼にする（空文字なら今の時刻）。 */
  node(script: string, args: string[] = [], options: RunOptions = {}): Run {
    const r = spawnSync('node', [script, ...args], {
      encoding: 'utf8',
      cwd: options.cwd,
      input: options.input,
      env: { ...process.env, HOME: this.path, NT_JOB_NOW: SATURDAY_NOON, ...options.env },
    })

    return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
  }

  /** HOME をこの家にして任意のコマンドを動かす。 */
  exec(argv: string[], options: RunOptions = {}): Run {
    const r = spawnSync(argv[0], argv.slice(1), {
      encoding: 'utf8',
      cwd: options.cwd,
      input: options.input,
      env: { ...process.env, HOME: this.path, ...options.env },
    })

    return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
  }

  at(rel: string): string {
    return `${this.path}/${rel}`
  }

  read(rel: string): string | undefined {
    try {
      return readFileSync(this.at(rel), 'utf8')
    } catch {
      return undefined
    }
  }

  write(rel: string, text: string): string {
    mkdirSync(dirname(this.at(rel)), { recursive: true })
    writeFileSync(this.at(rel), text)

    return this.at(rel)
  }

  json(rel: string): Record<string, unknown> {
    try {
      return JSON.parse(readFileSync(this.at(rel), 'utf8'))
    } catch {
      return {}
    }
  }

  /** フォルダの中のファイルを名前順に返す。無ければ空にする。 */
  files(rel: string): string[] {
    try {
      return readdirSync(this.at(rel)).sort()
    } catch {
      return []
    }
  }

  /** フォルダの中で、正規表現に当たる行を持つファイルの数。 */
  countMatching(rel: string, pattern: RegExp): number {
    return this.files(rel).filter(name => {
      const text = this.read(`${rel}/${name}`) ?? ''

      return text.split('\n').some(line => pattern.test(line))
    }).length
  }

  exists(rel: string): boolean {
    return statSync(this.at(rel), { throwIfNoEntry: false }) !== undefined
  }

  /** ~/calls に記録された偽のコマンドの名前。 */
  calls(): string[] {
    return (this.read('calls') ?? '').split('\n').filter(Boolean)
  }
}
