#!/usr/bin/env node
// Claude Code の新バージョンを要約して持ち主への通知に積む orca automations のジョブ。precheck は新着があるときだけ 0 を返し、start は claude への指示文を出し、finish は記録を進めて積む。

import { fill, isQuietHour, main, output, readText, SCRIPTS_DIR, SummaryJob } from './job-lib.ts'

const SCRIPT_PATH = `${SCRIPTS_DIR}/version-upgrade-notify.ts`
const PROMPT_TEMPLATE = process.env.VERSION_NOTIFY_PROMPT || `${SCRIPTS_DIR}/version-upgrade-notify-prompt.md`
const CHANGELOG_URL = 'https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md'

const job = new SummaryJob('version-upgrade-notify', ['pending_version'])
const { state } = job

function latestVersion(): string {
  const changelog = output(['curl', '-s', '--max-time', '15', CHANGELOG_URL]) ?? ''

  return changelog.match(/^## (\S+)/m)?.[1] ?? ''
}

function precheck(): number {
  if (isQuietHour() || !job.settlePending()) return 1

  const latest = latestVersion()
  // 取得に失敗した（ネットワーク断・CHANGELOG の形式の変更など）か、新着が無い。
  if (latest === '' || latest === state.get('last_seen_version')) return 1
  if (job.giveUpIfFailing(latest, 'Claude Code', { last_seen_version: latest })) return 1

  return 0
}

function start(): number {
  const latest = latestVersion()
  if (latest === '') {
    console.log('CHANGELOG を取得できなかった。何もせず終われ。')

    return 1
  }

  const last = state.get('last_seen_version')
  if (latest === last) {
    console.log('新着が無い。何もせず終われ。')

    return 1
  }

  job.begin({ pending_version: latest })
  job.log(`開始（${last || '<記録なし>'} -> ${latest}）`)
  console.log(
    fill(readText(PROMPT_TEMPLATE) ?? '', {
      PREVIOUS_VERSION: last || 'なし（初回セットアップ）',
      LATEST_VERSION: latest,
      INTERESTS_FILE: job.interestsFile(),
      SUMMARY_FILE: job.summaryFile,
      SCRIPT: SCRIPT_PATH,
    }).replace(/\n+$/, ''),
  )

  return 0
}

function finish(status = '', detail = ''): number {
  const pending = state.get('pending_version')
  if (pending === '') {
    console.log('start を実行していないため何もしない')

    return 1
  }

  return job.finish(status, detail, pending, `Claude Code ${pending}`, 'https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md', { last_seen_version: pending })
}

await main('使い方: version-upgrade-notify.ts precheck | start | finish ok|fail [<理由>]', { precheck, start, finish })
