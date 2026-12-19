#!/usr/bin/env node
// Antigravity CLI（agy）の新しい正式リリースを要約して持ち主への通知に積む orca automations のジョブ。precheck は新着があるときだけ 0 を返し、start は claude への指示文を出し、finish は記録を進めて積む。

import { mkdirSync, writeFileSync } from 'node:fs'
import { fill, isQuietHour, main, newReleases, readText, releaseNotes, SCRIPTS_DIR, SummaryJob } from './job-lib.ts'

const SCRIPT_PATH = `${SCRIPTS_DIR}/agy-release-notify.ts`
const PROMPT_TEMPLATE = `${SCRIPTS_DIR}/agy-release-notify-prompt.md`
const USAGE_FILE = `${SCRIPTS_DIR}/agy-release-notify-usage.md`
// CHANGELOG.md の追記と同時に、同じ本文で GitHub のリリースを公開している。
const RELEASE_REPO = 'google-antigravity/antigravity-cli'

const job = new SummaryJob('agy-release-notify', ['pending_published_at', 'pending_tags'])
const { state } = job
// 第三者が書いた文章はスクリプトが取ってここへ置き、claude には Read だけさせる。
const INPUT_DIR = `${job.stateDir}/input`
const RELEASE_NOTES_FILE = `${INPUT_DIR}/release-notes.md`

const releases = () => newReleases(RELEASE_REPO, state.get('last_published_at'))

function precheck(): number {
  if (isQuietHour() || !job.settlePending()) return 1

  const found = releases()
  // 取得に失敗したか、新着が無い。
  if (found.length === 0) return 1
  if (job.giveUpIfFailing(found.map(r => r.tag).join('・'), 'Antigravity CLI', { last_published_at: found.at(-1)?.published_at })) return 1

  return 0
}

function start(): number {
  const found = releases()
  if (found.length === 0) {
    console.log('新着の正式リリースが無いか、取得できなかった。何もせず終われ。')

    return 1
  }

  const tags = found.map(r => r.tag).join('・')
  const notes = releaseNotes(RELEASE_REPO, found)
  if (notes === undefined) {
    job.countFailure()
    job.log(`リリースノートを取得できなかった（${tags}）`)
    console.log('リリースノートを取得できなかった。何もせず終われ。')

    return 1
  }

  mkdirSync(INPUT_DIR, { recursive: true })
  writeFileSync(RELEASE_NOTES_FILE, notes)
  job.begin({ pending_published_at: found.at(-1)?.published_at, pending_tags: tags })
  job.log(`開始（${tags}）`)
  console.log(
    fill(readText(PROMPT_TEMPLATE) ?? '', {
      RELEASE_TAGS: found.map(r => `- ${r.tag}`).join('\n'),
      RELEASE_NOTES_FILE,
      USAGE_FILE,
      INTERESTS_FILE: job.interestsFile(),
      SUMMARY_FILE: job.summaryFile,
      SCRIPT: SCRIPT_PATH,
    }).replace(/\n+$/, ''),
  )

  return 0
}

function finish(status = '', detail = ''): number {
  const tags = state.get('pending_tags')
  if (tags === '') {
    console.log('start を実行していないため何もしない')

    return 1
  }

  const latest = tags.split('・').at(-1)

  return job.finish(status, detail, tags, `Antigravity CLI ${tags}`, `https://github.com/${RELEASE_REPO}/releases/tag/${latest}`, {
    last_published_at: state.get('pending_published_at'),
  })
}

await main('使い方: agy-release-notify.ts precheck | start | finish ok|fail [<理由>]', { precheck, start, finish })
