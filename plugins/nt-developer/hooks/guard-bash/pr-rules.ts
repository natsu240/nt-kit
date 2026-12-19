import type { EngineInterface } from 'claude-code'
import { unreferencedAttachments, unreferencedMessage } from '../shell/attach'
import { atCommandHead, GH_SUB, GIT_SUB, mergeCalls, postTargets, quotedCommandWords, reviewTargets, SP, words } from '../shell/command'
import { bodyFilePaths, commandWithBodyFiles, isGhBodyPostCommand, isGhPrPostCommand } from '../shell/patterns'
import { mergeRefusal, myLogin, prAuthor } from '../shell/pr-author'
import { handWrittenCaptureSection, privateLinks, prSectionsProblem } from '../shell/pr-body'
import { gh, git } from '../shell/process'
import { askedQuestions } from '../shell/records'
import { currentBranch, originOwnerRepo, resolvePath } from '../shell/repo'
import { stripQuoted } from '../shell/strip'
import { currentTurn } from '../shell/turn'
import type { BashCall } from './git-rules'

const REVIEWER_FIELD = /^reviewers(\[\])?=(.*)$/s

/** 1つのコマンドの語の、flags のどれかに渡した値（`--flag 値` と `--flag=値`）。 */
function flagValues(ws: readonly string[], flags: readonly string[]): string[] {
  return ws.flatMap((w, i) => {
    if (flags.includes(w)) return [ws[i + 1] ?? '']
    const eq = flags.find(f => f.startsWith('--') && w.startsWith(`${f}=`))

    return eq === undefined ? [] : [w.slice(eq.length + 1)]
  })
}

/** gh api で PR のレビュアーを指名する呼び出しの login。POST でなければ空。 */
function apiReviewers(ws: readonly string[]): string[] {
  if (!ws.some(w => /(^|\/)pulls\/[0-9]+\/requested_reviewers$/.test(w))) return []
  const fields = flagValues(ws, ['-f', '-F', '--field', '--raw-field'])
  const method = flagValues(ws, ['-X', '--method'])[0]?.toUpperCase() ?? (fields.length > 0 ? 'POST' : 'GET')
  if (method !== 'POST') return []

  return fields.flatMap(f => REVIEWER_FIELD.exec(f)?.[2]?.split(',') ?? [])
}

/** gh pr edit --add-reviewer・gh pr create --reviewer・gh api の requested_reviewers への POST で指名する login。 */
export function requestedReviewers(command: string): string[] {
  return quotedCommandWords(stripQuoted(command, true))
    .flatMap(raw => {
      const ws = raw.map(unquote)
      if (ws[0] !== 'gh') return []
      if (ws.includes('api')) return apiReviewers(ws)
      const at = ws.indexOf('pr')
      const sub = at === -1 ? undefined : ws[at + 1]
      const flags = sub === 'edit' ? ['--add-reviewer'] : sub === 'create' ? ['--reviewer', '-r'] : []

      return flagValues(ws.slice(at + 2), flags).flatMap(v => v.split(','))
    })
    .map(r => r.trim())
    .filter(r => r !== '' && r !== '@me')
}

/** text に name が出てくるか。英数字だけの名前は、前後が英数字でないところだけを数える。 */
function mentions(text: string, name: string): boolean {
  if (!/^[a-z0-9_-]+$/.test(name)) return text.includes(name)

  return new RegExp(`(^|[^a-z0-9_-])${name}($|[^a-z0-9_-])`).test(text)
}

/**
 * ユーザーが名前を挙げていない人をレビュアーに指名するなら拒否文を返す。CODEOWNERS にチームがいるリポジトリでは、Ready の後に足すと自動で選ばれた人と2人に依頼が届く。
 *
 * 名前を挙げたと見なすのは、login が、今のターンで人が打った入力・スラッシュコマンドの引数か、AskUserQuestion の答えに入っているとき。
 */
export async function unrequestedReviewerDenial($: EngineInterface, call: BashCall): Promise<string | undefined> {
  const reviewers = requestedReviewers(call.command)
  if (reviewers.length === 0) return undefined
  const turn = await currentTurn($)
  const answers = (await askedQuestions($)).flatMap(q => Object.values(q.answers ?? {}))
  const said = [turn.byPerson ? turn.prompt : '', ...(turn.commands ?? []), ...answers].join('\n').toLowerCase()
  const unasked = reviewers.filter(login => !mentions(said, login.trim().toLowerCase()))
  if (unasked.length === 0) return undefined

  return `🚫 ユーザーが頼んでいない人（${unasked.join(', ')}）をレビュアーに指名するな。CODEOWNERS にチームがいるリポジトリでは、Ready の後に足すと自動で選ばれた人と指名した人の2人に依頼が届く。頼まれた指名なら、相手を AskUserQuestion で確かめてから打ち直せ。特定の人に頼むときは、Draft のうちに指名してから gh pr ready で Ready にしろ。`
}

/** 自分の PR への gh pr review と、push していないコミットがあるのに「修正しました」と書いた投稿なら拒否文を返す。 */
export async function reviewPreconditionDenial($: EngineInterface, call: BashCall): Promise<string | undefined> {
  if (!isGhPrPostCommand(call.command)) return undefined
  const { stripped, cwd } = call
  const reviews = reviewTargets(stripped)
  if (reviews.length > 0) {
    const me = (await myLogin($, cwd)).toLowerCase()
    for (const target of reviews) {
      const author = (await prAuthor($, cwd, target)).toLowerCase()
      if (author !== '' && author === me) {
        return '🚫 自分の PR に gh pr review を打つな。レビューの本文は pulls/<番号>/reviews にしか出ず、会話と行コメントを読むレビュアーに届かない。行への指摘への返信は gh api -X POST repos/<owner>/<repo>/pulls/<番号>/comments/<コメントの id>/replies -F body=@<パス> でそのスレッドへ、それ以外は gh pr comment <番号> --body-file <パス> で会話へ投稿しろ。'
      }
    }
  }

  const targets = postTargets(call.command, stripped)
  if (!/(修正|反映)(しました|いたしました)/.test(await commandWithBodyFiles($, call.command, cwd))) return undefined
  const current = await currentBranch($, cwd)
  const first = targets[0] ?? {}
  const head =
    first.pr === undefined
      ? current
      : (await gh($, cwd, ['pr', 'view', String(first.pr), ...(first.repo === undefined ? [] : ['-R', first.repo]), '--json', 'headRefName', '--jq', '.headRefName'], 30_000)).stdout.trim()
  if (current === undefined || head !== current) return undefined
  const ahead = Number((await git($, cwd, ['rev-list', '--count', '@{u}..HEAD'])).stdout.trim() || '0')
  if (ahead === 0) return undefined
  return `🚫 本文に「修正しました」「反映しました」があるが、push していないコミットが ${ahead} 件ある。push してリモートで確認できる状態にしてから投稿しろ。`
}

// 相手に任せる・尋ねる文（「進めていただけますか」「進めてほしい」「マージしますか」等）は当てない。
const MERGE_PROMISE = /マージ(まで|を)?(進め(?!て(いただ|くださ|下さ|もらえ|ほし|よ))|させていただ|いたし(?!ますか)|します(?!か))/

/**
 * PR へのレビュー・コメントの本文で自分がマージすると書いたのに、投稿先の PR が自分・マージしてよいと登録された作成者・dependabot・自分が Approve した Renovate のどれの作成でもなければ拒否文を返す。
 *
 * 1回の Bash に投稿が複数あると本文と投稿先を対応付けられないので、投稿先を全部調べる。
 */
export async function mergePromiseDenial($: EngineInterface, call: BashCall): Promise<string | undefined> {
  if (!isGhPrPostCommand(call.command)) return undefined
  const promise = MERGE_PROMISE.exec(await commandWithBodyFiles($, call.command, call.cwd))
  if (promise === null) return undefined
  const targets = postTargets(call.command, call.stripped)
  for (const target of targets.length === 0 ? [{}] : targets) {
    const refused = await mergeRefusal($, call.cwd, target)
    if (refused === undefined) continue
    return `🚫 本文に「${promise[0]}」とこちらでマージする旨を書いているが、${refused}。この PR はマージしないので、マージする旨の文を消してから投稿しろ。`
  }
  return undefined
}

const CROSS_REPO_TARGET = new RegExp(`\\b${GH_SUB}(pr|issue)${SP}+(create|edit|comment)\\b`)
const FILE_ANCHOR = /\.(md|sh|py|php|rb|go|txt|json|ya?ml|toml|lock|html|css|scss|vue|tsx)#[0-9]+$/

/**
 * PR・Issue の本文に他リポジトリへの参照（`owner/repo#N`・GitHub の URL）があれば拒否文を返す。
 *
 * 相手リポジトリの timeline に cross-reference event が残り、本文を後から直しても消えない（GitHub の仕様。API でも削除不可）。
 */
export async function crossRepoMentionDenial($: EngineInterface, call: BashCall): Promise<string | undefined> {
  if (!CROSS_REPO_TARGET.test(call.command)) return undefined
  const haystack = await commandWithBodyFiles($, call.command, call.cwd)
  const self = (await originOwnerRepo($, call.cwd))?.toLowerCase()
  const notSelf = (s: string) => self === undefined || !s.toLowerCase().includes(self)
  const slugs = [...haystack.matchAll(/(?:^|[^/A-Za-z0-9._-])([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+#[0-9]+)/gm)]
    .map(m => m[1] ?? '')
    .filter(s => !FILE_ANCHOR.test(s) && notSelf(s))
    .slice(0, 3)
  const urls = [...haystack.matchAll(/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/(?:pull|issues)\/[0-9]+/g)]
    .map(m => m[0])
    .filter(notSelf)
    .slice(0, 3)
  if (slugs.length === 0 && urls.length === 0) return undefined
  return `🚫 gh pr / gh issue の create / edit / comment の引数に「他リポジトリへの番号参照」または「GitHub PR/issue URL」が含まれています。

検出パターン:
${slugs.join('\n')}
${urls.join('\n')}

これらを本文に書くと相手リポジトリの timeline に永続的な cross-reference event が残り、
本文を後で編集しても event は消えません（GitHub の仕様。API でも削除不可）。

書き方:
  ❌ owner/repo#N
  ❌ https://github.com/owner/repo/pull/N
  ✅ 同リポジトリ内なら #N のみ
  ✅ 他リポジトリの番号に触れる必要があるなら # を外して「PR 番号 N」「issue 番号 N」のように数字単独で書く`
}

const PR_BODY_WRITE = atCommandHead(`${GH_SUB}pr${SP}+(create|edit)(${SP}|$)`)

/** PR・Issue の本文・コメント・レビューに、読む人が開けない私的な資料のリンクがあれば拒否文を返す。 */
export async function privateLinkDenial($: EngineInterface, call: BashCall): Promise<string | undefined> {
  if (!isGhBodyPostCommand(call.stripped)) return undefined

  const links = privateLinks(await commandWithBodyFiles($, call.command, call.cwd))
  if (links.length === 0) return undefined

  return `🚫 投稿しようとしている本文に、Slack の DM・Gmail・Google Chat のリンクがある。私的な資料は判断に使ってよいが、根拠として書くな。リンクを消し、決着した内容を公開の資料・コード・PR を根拠にして文章で書け: ${links.join(' ')}`
}

/** gh pr create / edit の本文に、小見出しの要る節があれば拒否文を返す。 */
/** GitHub がマージで Issue を閉じるキーワード。 */
const CLOSING_KEYWORD = /\b(close[sd]?|fix(e[sd])?|resolve[sd]?)\s+([\w.-]+\/[\w.-]+)?#\d+/i

const unquote = (w: string) => w.replace(/^(['"])(.*)\1$/s, '$2')

/** gh の issue・pr の create・edit・comment の --attach の値。本文を標準入力から渡すコマンドは本文を読めないので除く。 */
function ghAttachments(command: string): { label: string; attach: string[] }[] {
  return quotedCommandWords(stripQuoted(command, true)).flatMap(ws => {
    const at = ws.findIndex((w, i) => i > 0 && (w === 'issue' || w === 'pr'))
    const sub = ws[at + 1] ?? ''
    if (ws[0] !== 'gh' || at === -1 || !['create', 'edit', 'comment'].includes(sub)) return []
    if (ws.some((w, i) => /^(--body-file|-F)$/.test(ws[i - 1] ?? '') && w === '-')) return []
    const attach = ws.flatMap((w, i) => (w === '--attach' ? [ws[i + 1] ?? ''] : w.startsWith('--attach=') ? [w.slice('--attach='.length)] : [])).map(unquote)

    return attach.length === 0 ? [] : [{ label: `gh ${ws[at]} ${sub}`, attach }]
  })
}

/** 本文に無いパスの --attach があれば拒否文を返す。 */
export async function attachPathDenial($: EngineInterface, call: BashCall): Promise<string | undefined> {
  const calls = ghAttachments(call.command)
  if (calls.length === 0) return undefined
  const files = await Promise.all(bodyFilePaths(call.command).map(p => $.fs.read(resolvePath(p, call.cwd)).catch(() => undefined)))
  if (files.some(f => f === undefined)) return undefined
  const text = [call.command, ...files].join('\n')
  for (const { label, attach } of calls) {
    const unreferenced = unreferencedAttachments(text, attach)
    if (unreferenced.length > 0) return `🚫 ${unreferencedMessage(label, unreferenced)}`
  }

  return undefined
}

export async function prBodyRuleDenial($: EngineInterface, call: BashCall): Promise<string | undefined> {
  if (!PR_BODY_WRITE.test(call.stripped)) return undefined

  const text = await commandWithBodyFiles($, call.command, call.cwd)
  const closing = CLOSING_KEYWORD.exec(text)?.[0]
  if (closing !== undefined) {
    return `🚫 PR 本文に「${closing}」を書くな。マージで Issue が自動で閉じる。Issue は「## 対象チケット」節のリンクで参照しろ。`
  }
  if (handWrittenCaptureSection(text)) {
    return '🚫 PR 本文の「## 画面のキャプチャ」節を手で書くな。節を外して送り直し、PR ができてから mcp__nt-developer__pr_captures に確かめたことと変更前・変更後の画像のパスを渡して載せろ。'
  }

  return undefined
}

const COMMIT = atCommandHead(`${GIT_SUB}commit(${SP}|$)`)

/** git commit の本文に Co-Authored-By があれば拒否文を返す。 */
export async function coauthorDenial($: EngineInterface, call: BashCall): Promise<string | undefined> {
  if (!COMMIT.test(call.stripped)) return undefined
  if (!/Co-?Authored-?By/i.test(await commandWithBodyFiles($, call.command, call.cwd))) return undefined
  return [
    '🚫 git commit に Co-Authored-By が含まれている。規約で禁止。',
    '   Co-Authored-By 行を外して再実行してください。',
  ].join('\n')
}

const PR_READY = atCommandHead(`${GH_SUB}pr${SP}+ready((?:${SP}[^;&|)\\n]*)?)`)
const BODY_FLAG = /^(--body|-b|--body-file|-F)(=|$)/

/** `gh pr ready` で Ready にする PR の番号（番号を省いたカレントブランチの PR は undefined）。`--undo` で Draft に戻すものは除く。 */
function readiedPrs(stripped: string): (number | undefined)[] {
  const ready = PR_READY.exec(stripped)
  const readyArgs = words(ready?.[1] ?? '')
  if (ready === null || readyArgs.includes('--undo')) return []
  const n = readyArgs.find(a => /^[0-9]+$/.test(a))

  return [n === undefined ? undefined : Number(n)]
}

/** `gh pr merge` でマージする PR の番号。 */
function mergedPrs(command: string, stripped: string): (number | undefined)[] {
  return mergeCalls(command, stripped).flatMap(m => (m.kind === 'pr' && m.target.repo === undefined ? [m.target.pr] : []))
}

/** 同じコマンドの `gh pr edit` で本文を書き換える PR の番号（番号を省いたカレントブランチの PR は undefined）。 */
function bodyEditedPrs(command: string): (number | undefined)[] {
  return quotedCommandWords(stripQuoted(command, true)).flatMap(raw => {
    const ws = raw.map(unquote)
    const at = ws.indexOf('pr')
    if (ws[0] !== 'gh' || at === -1 || ws[at + 1] !== 'edit' || !ws.some(w => BODY_FLAG.test(w))) return []
    const n = ws.slice(at + 2).find((w, i, rest) => /^[0-9]+$/.test(w) && !(rest[i - 1] ?? '').startsWith('-'))

    return [n === undefined ? undefined : Number(n)]
  })
}

/** `gh pr view --json author,body` の出力。読めなければ undefined。 */
function parseAuthorBody(stdout: string): { author: string; body: string } | undefined {
  try {
    const view = JSON.parse(stdout) as { author?: { login?: string }; body?: string }
    return { author: view.author?.login ?? '', body: view.body ?? '' }
  } catch {
    return undefined
  }
}

/** 自分の PR の本文の節の問題。他人の PR・読めない PR・問題が無い PR は undefined。 */
async function sectionsProblemOf($: EngineInterface, cwd: string, pr: number | undefined): Promise<string | undefined> {
  const me = await myLogin($, cwd)
  const view = await gh($, cwd, ['pr', 'view', ...(pr === undefined ? [] : [String(pr)]), '--json', 'author,body'], 30_000)
  const parsed = view.ok ? parseAuthorBody(view.stdout) : undefined
  if (parsed === undefined || me === '' || parsed.author !== me) return undefined

  return prSectionsProblem(parsed.body)
}

/**
 * 自分の PR を Ready にする・マージするときに、本文に要る節が欠けているか、条件付きの節が「なし」だけなら拒否文を返す。変更の中身と確かめたことを PR に残させるため。
 *
 * 同じコマンドの gh pr edit で書き換えた本文は実行の前に読めないので、書き換えと Ready・マージを別の Bash に分けさせる。実行の後に確かめて Draft に戻すと、Ready の通知が2回飛ぶ。
 */
export async function prSectionsDenial($: EngineInterface, call: BashCall): Promise<string | undefined> {
  const edited = bodyEditedPrs(call.command)
  const merged = mergedPrs(call.command, call.stripped)
  const sameAsEdited = (pr: number | undefined) => edited.length > 0 && (pr === undefined || edited.includes(pr) || edited.includes(undefined))
  if (merged.some(sameAsEdited)) {
    return '🚫 同じコマンドの gh pr edit で書き換えた本文は、マージの前に読めず節を確かめられない。本文の書き換えとマージを別の Bash に分けて打て。'
  }
  const readied = readiedPrs(call.stripped)
  if (readied.some(sameAsEdited)) {
    return '🚫 同じコマンドの gh pr edit で書き換えた本文は、Ready の前に読めず節を確かめられない。本文の書き換えと gh pr ready を別の Bash に分けて打て。'
  }
  const prs = [...readied, ...merged]
  for (const pr of prs) {
    const problem = await sectionsProblemOf($, call.cwd, pr)
    if (problem !== undefined) return `🚫 ${pr === undefined ? 'この PR' : `PR #${pr}`} の本文の ${problem}Ready にする・マージする前に gh pr edit で直せ。`
  }

  return undefined
}
