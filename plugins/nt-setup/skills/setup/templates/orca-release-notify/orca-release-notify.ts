#!/usr/bin/env node
// Orca の新しい正式リリースを要約して自分が関わった Issue の動きと一緒に持ち主への通知に積む orca automations のジョブ。precheck は新着があるときだけ 0 を返し、start は claude への指示文を出し、finish は記録を進めて積む。

import { mkdirSync, writeFileSync } from 'node:fs'
import { fill, HOME, isQuietHour, main, newReleases, now, output, readText, releaseNotes, SCRIPTS_DIR, SummaryJob } from './job-lib.ts'

const SCRIPT_PATH = `${SCRIPTS_DIR}/orca-release-notify.ts`
const CONFIG_FILE = `${HOME}/.claude/orca-release-notify.json`
const PROMPT_TEMPLATE = `${SCRIPTS_DIR}/orca-release-notify-prompt.md`
const USAGE_FILE = `${SCRIPTS_DIR}/orca-release-notify-usage.md`
const RELEASE_REPO = 'stablyai/orca'

const job = new SummaryJob('orca-release-notify', ['pending_published_at', 'pending_tags', 'pending_issue_check_at'])
const { state } = job
// 第三者が書いた文章はスクリプトが取ってここへ置き、claude には Read だけさせる。
const INPUT_DIR = `${job.stateDir}/input`
const RELEASE_NOTES_FILE = `${INPUT_DIR}/release-notes.md`
const ISSUES_FILE = `${INPUT_DIR}/issues.md`

const releases = () => newReleases(RELEASE_REPO, state.get('last_published_at'))

function issueRepos(): string[] {
  try {
    const config = JSON.parse(readText(CONFIG_FILE) ?? '{}') as { issue_repos?: string }

    return (config.issue_repos ?? '').split(/\s+/).filter(r => r !== '')
  } catch {
    return []
  }
}

type Issue = {
  repository_url: string
  number: number
  title: string
  user: { login: string }
  state: string
  state_reason: string | null
  closed_at: string | null
  assignees: { login: string }[]
}

type Comment = { user: { login: string }; created_at: string; body: string }

function parseJson<T>(text: string | undefined): T | undefined {
  try {
    return text === undefined ? undefined : (JSON.parse(text) as T)
  } catch {
    return undefined
  }
}

/** 1件の Issue の節。前回の確認時刻より後に他人のコメントも閉じた動きも無ければ空にする。 */
function issueSection(issue: Issue, me: string, since: string): string {
  const repo = issue.repository_url.replace(/^.*\/repos\//, '')
  const url = `repos/${repo}/issues/${issue.number}/comments?per_page=100${since === '' ? '' : `&since=${since}`}`
  const comments = parseJson<Comment[]>(output(['gh', 'api', url])) ?? []
  const others = comments.filter(c => c.user.login !== me && (since === '' || c.created_at >= since))
  const closed = issue.closed_at ?? ''
  if (since !== '' && others.length === 0 && closed < since) return ''

  const shown = since === '' ? others.slice(-1) : others

  return [
    `## ${repo}#${issue.number} ${issue.title}\n\n`,
    `- 起票: ${issue.user.login === me ? '自分' : issue.user.login}\n`,
    `- 状態: ${issue.state}${issue.state_reason ? `（${issue.state_reason}）` : ''}\n`,
    `- クローズ日時: ${closed === '' ? 'なし' : closed}\n`,
    `- 担当: ${issue.assignees.length === 0 ? 'なし' : issue.assignees.map(a => a.login).join('・')}\n\n`,
    shown.map(c => `### ${c.created_at} ${c.user.login} のコメント\n\n${c.body}\n`).join('\n'),
  ].join('')
}

// 自分が起票した・コメントした・メンションされた Issue のうち、前回の確認時刻より後に他人のコメントが付いたかクローズされたものを、今の状態と他人のコメントの本文付きで出す。初回は Open のものを最後の他人のコメント付きで出す。
function issueActivity(since: string): string {
  const me = output(['gh', 'api', 'user', '--jq', '.login'])
  if (me === undefined) return '（取得できなかった）'

  const query = [`involves:${me} is:issue`, ...issueRepos().map(r => `repo:${r}`), since === '' ? 'is:open' : `updated:>=${since}`].join(' ')
  const found = parseJson<{ items: Issue[] }>(output(['gh', 'api', '-X', 'GET', 'search/issues', '-f', `q=${query}`, '-f', 'per_page=50']))
  if (found === undefined) return '（取得できなかった）'

  return found.items
    .map(issue => issueSection(issue, me, since))
    .filter(s => s !== '')
    .join('\n')
}

function precheck(): number {
  if (isQuietHour() || !job.settlePending()) return 1

  const found = releases()
  // 取得に失敗したか、新着が無い。
  if (found.length === 0) return 1
  if (job.giveUpIfFailing(found.map(r => r.tag).join('・'), 'Orca', { last_published_at: found.at(-1)?.published_at })) return 1

  return 0
}

function start(): number {
  const found = releases()
  if (found.length === 0) {
    console.log('新着の正式リリースが無いか、取得できなかった。何もせず終われ。')

    return 1
  }

  const tags = found.map(r => r.tag).join('・')
  const since = state.get('last_issue_check_at')
  const issueCheckAt = now().toISOString().replace(/\.\d+Z$/, 'Z')
  const notes = releaseNotes(RELEASE_REPO, found)
  if (notes === undefined) {
    job.countFailure()
    job.log(`リリースノートを取得できなかった（${tags}）`)
    console.log('リリースノートを取得できなかった。何もせず終われ。')

    return 1
  }

  mkdirSync(INPUT_DIR, { recursive: true })
  writeFileSync(RELEASE_NOTES_FILE, notes)
  writeFileSync(ISSUES_FILE, `${issueActivity(since).replace(/\n+$/, '') || '（なし）'}\n`)
  job.begin({ pending_published_at: found.at(-1)?.published_at, pending_tags: tags, pending_issue_check_at: issueCheckAt })
  job.log(`開始（${tags}）`)
  console.log(
    fill(readText(PROMPT_TEMPLATE) ?? '', {
      RELEASE_TAGS: found.map(r => `- ${r.tag}`).join('\n'),
      RELEASE_NOTES_FILE,
      ISSUES_FILE,
      ISSUE_SINCE: since || 'なし（初回）',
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

  return job.finish(status, detail, tags, `Orca ${tags}`, `https://github.com/${RELEASE_REPO}/releases/tag/${latest}`, {
    last_published_at: state.get('pending_published_at'),
    last_issue_check_at: state.get('pending_issue_check_at'),
  })
}

await main('使い方: orca-release-notify.ts precheck | start | finish ok|fail [<理由>]', { precheck, start, finish })
