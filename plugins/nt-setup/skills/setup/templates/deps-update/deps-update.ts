#!/usr/bin/env node
// 月1回の依存更新の orca automations のジョブ。precheck はそのリポジトリでその月にまだ始めていないときだけ 0 を返し、start は claude への指示文を出し、done（マージしてデプロイした）と stopped（検査が落ちてマージしなかった）は1行と PR を持ち主への通知に積み、fail はジョブの失敗として記録する。

import { mkdirSync, writeFileSync } from 'node:fs'
import { fill, format, HOME, main, now, output, queueOwnerNotify, readText, recordFailure, SCRIPTS_DIR } from './job-lib.ts'

const SCRIPT_PATH = `${SCRIPTS_DIR}/deps-update.ts`
const STATE_DIR = `${HOME}/.claude/state/deps-update`
const PROMPT_TEMPLATE = process.env.DEPS_UPDATE_PROMPT || `${SCRIPTS_DIR}/deps-update-prompt.md`

// 本体のチェックアウトとそのワークツリーで同じ名前になる、リポジトリの owner/name。読めなければ undefined を返す。
const slug = (cwd?: string): string | undefined => output(['gh', 'repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], { cwd }) || undefined

const monthFile = (name: string): string => `${STATE_DIR}/${name.replaceAll('/', '__')}.month`
const month = (): string => format(now(), '%Y-%m')

function precheck(dir?: string): number {
  if (dir === undefined) {
    console.error('本体のチェックアウトを渡せ')

    return 1
  }

  const name = slug(dir)
  if (name === undefined) return 1

  return readText(monthFile(name))?.replace(/\n+$/, '') === month() ? 1 : 0
}

function start(): number {
  const name = slug()
  if (name === undefined) {
    console.log(`リポジトリを読めなかった。node ${SCRIPT_PATH} fail 'gh repo view に失敗した' を実行して終われ。`)

    return 0
  }

  mkdirSync(STATE_DIR, { recursive: true })
  writeFileSync(monthFile(name), `${month()}\n`)
  const alerts = output([
    'gh',
    'api',
    `repos/${name}/dependabot/alerts?state=open&per_page=100`,
    '--paginate',
    '--jq',
    '.[] | "#\\(.number) \\(.security_advisory.severity) \\(.dependency.scope // "-") \\(.dependency.package.ecosystem)/\\(.dependency.package.name) \\(.dependency.manifest_path) 修正版: \\(.security_vulnerability.first_patched_version.identifier // "なし")"',
  ])
  console.log(fill((readText(PROMPT_TEMPLATE) ?? '').replace(/\n+$/, ''), { REPO: name, ALERTS: alerts || 'なし', SCRIPT: SCRIPT_PATH }))

  return 0
}

function done(url?: string, count?: string): number {
  if (url === undefined || count === undefined) {
    console.error('PR の URL と上げた依存の数を渡せ')

    return 1
  }

  queueOwnerNotify(`${slug() ?? ''} の依存を${count}件上げてデプロイしたよ。\n${url}\n`)
  console.log('持ち主に知らせた')

  return 0
}

function stopped(url?: string): number {
  if (url === undefined) {
    console.error('PR の URL を渡せ')

    return 1
  }

  queueOwnerNotify(`${slug() ?? ''} の依存の更新は検査で落ちたので止めたよ。\n${url}\n`)
  console.log('持ち主に知らせた')

  return 0
}

function fail(reason = '理由の申告なし'): number {
  recordFailure(`**deps-update**\n\n${slug() ?? process.cwd()} の依存の更新が終わらなかった: ${reason}\n`)
  console.log('失敗を記録した')

  return 0
}

await main('使い方: deps-update.ts precheck <本体のチェックアウト> | start | done <PR の URL> <上げた依存の数> | stopped <PR の URL> | fail <理由>', { precheck, start, done, stopped, fail })
