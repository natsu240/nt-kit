import type { EngineInterface } from 'claude-code'
import { atCommandHead, GH_SUB, GIT_SUB, shellWords, SP, simpleCommands } from '../shell/command'
import { effectiveCwd } from '../shell/effective-cwd'
import { gitSubcommandWords, isReadonlyGit } from '../shell/git-readonly'
import { askOwn } from '../shell/own-ask'
import { commandWithBodyFiles } from '../shell/patterns'
import { planSectionText } from '../shell/plan-section'
import { bashCommands, calledSkills, isSkillNamed } from '../shell/records'
import {
  basename,
  currentBranch,
  enforcedRepoName,
  gitCommonDir,
  isIgnored,
  isMainCheckout,
  localConfig,
  lookupPlanBody,
  nearestExistingDir,
  originOwnerRepo,
  worktreeRoot,
} from '../shell/repo'
import { isBashInScope, isScratchPath } from '../shell/state-change'
import { stripQuoted } from '../shell/strip'
import { WORKTREE_CREATE_GUIDE } from '../shell/worktree-args'

/** 一時 dump を置いてよい場所か。 */
async function isAllowedDumpPlace($: EngineInterface, raw: string): Promise<boolean> {
  const home = (await $.env.get('HOME')) ?? ''
  const path = raw.replace(/^~\//, `${home}/`).replace(/^\$HOME\//, `${home}/`)
  if (/^(\/tmp\/|\/private\/tmp\/)/.test(path) || ['/dev/null', '/dev/stdout', '/dev/stderr'].includes(path)) return true
  return isScratchPath($, path)
}

// ツールが名前を決めている設定ファイル（.eslintrc.js 等）は正規のファイル。
const TOOL_DOTFILE = /^(\.eslintrc\..*|\.prettierrc\..*|\.stylelintrc\..*|\.babelrc\..*|\.mocharc\..*|\.lintstagedrc\..*|\.commitlintrc\..*|\.postcssrc\..*|\.releaserc\..*|\.huskyrc\..*|\.php-cs-fixer.*\.php|\.php_cs.*|\.prettierrc|\.swcrc)$/
// 対象を拡張子で絞る範囲を広げるな。.gitignore・.env・.claude/* のような通常運用のドットファイルを巻き込む。
const CODE_EXT = /\.(vue|ts|tsx|js|jsx|mjs|cjs|php|py|rb|go|java|kt|swift|rs|c|cpp|h|hpp|diff|patch|sql|html|css|scss|sass)$/

/** 作業ディレクトリの下に、ドット始まり + コード系拡張子の一時 dump を書くなら拒否文を返す。 */
export async function hiddenDumpDenial($: EngineInterface, path: string, how: string): Promise<string | undefined> {
  if (path === '' || (await isAllowedDumpPlace($, path))) return undefined
  const base = basename(path)
  if (!base.startsWith('.') || TOOL_DOTFILE.test(base) || !CODE_EXT.test(base)) return undefined
  return [
    `🚫 作業ディレクトリ汚染防止: ${how}`,
    `   対象パス: ${path}`,
    '   許可された一時ファイルの格納先:',
    '     - $TMPDIR / /tmp / /private/tmp 配下',
    '   ドット隠しファイル + コード系拡張子のパターンが project root 配下の',
    '   一時 dump として頻発するため block している。',
  ].join('\n')
}

/** Bash のリダイレクトと tee の書き出し先に、一時 dump があれば拒否文を返す。 */
export async function hiddenDumpBashDenial($: EngineInterface, command: string): Promise<string | undefined> {
  for (const m of command.matchAll(/>>?[ \t]*([^ |&;<>()\n]+)/g)) {
    if ((m[1] ?? '').startsWith('&')) continue
    const reason = await hiddenDumpDenial($, (m[1] ?? '').replace(/["']/g, ''), 'Bash リダイレクト > / >>')
    if (reason !== undefined) return reason
  }
  for (const m of command.matchAll(/(?:^|[|;& \t])tee(?:[ \t]+-[a-zA-Z]+)*[ \t]+([^ |&;<>()\n]+)/gm)) {
    const reason = await hiddenDumpDenial($, (m[1] ?? '').replace(/["']/g, ''), 'tee による書き出し')
    if (reason !== undefined) return reason
  }
  return undefined
}

/** Laravel の migration を Write で直接作るなら拒否文を返す。手で命名した連番は他の開発者と作業日が被ると衝突する。 */
export function laravelMigrationDenial(path: string): string | undefined {
  if (/\/(tests|fixtures|stubs|vendor)\//.test(`/${path}`) || !/database\/migrations\/.+\.php$/.test(path)) return undefined
  return `🚫 Laravel migration ファイルを Write で直接作るのは禁止: ${path}

理由: Write で命名すると YYYY_MM_DD_000001_xxx.php のような連番が hardcode され、
他の開発者と作業日が被ったときに連番が衝突する。

代替: Bash で以下を実行して Laravel に生成させろ。
  php artisan make:migration <スネークケース名>

Laravel が microsecond 精度のタイムスタンプ付きで空ファイルを生成するので、
そのファイルを Edit ツールで開いて中身を埋めること。`
}

/** 書き換えを止める検査の対象になるか。Bash は状態を変えるもの、ファイルは一時領域と gitignore 対象の外。対象ならその作業の場所を返す。 */
export async function editTarget($: EngineInterface, target: { command: string } | { filePath: string }): Promise<string | undefined> {
  if ('command' in target) {
    const dir = await effectiveCwd($, target.command, await $.session.cwd())
    return (await isBashInScope($, target.command, dir)) ? dir : undefined
  }
  if (await isScratchPath($, target.filePath)) return undefined
  if (await isIgnored($, target.filePath)) return undefined
  return nearestExistingDir($, target.filePath)
}

/** 起動済みなら、別の Claude を起動するワークツリー作成を計画の承認済みとして通す skill。 */
export const PLAN_SKILLS = ['plan', 'implement', 'review', 'deploy-watch'] as const

/** 計画の本文から、見出しが heading で始まる節の本文。節が無ければ undefined。 */
const planSection = (body: string, heading: string) => planSectionText(body, name => name.startsWith(heading))

/** 計画の本文に「決めたこと」表（未確定の行なし）・確認テストの合格・計画書レビューの合格が揃っていなければ拒否文を返す。 */
export function decisionDenial(body: string): string | undefined {
  if (!/^#{2,4}[ \t]*決めたこと/m.test(body)) {
    return '🚫 計画に「決めたこと」節が無い。新しい節が無い古い計画にも例外は無い。plan skill の手順（目的と成功条件を確かめる → 対象を調べる → ゴールの達成が左右される分岐だけ1問ずつ AskUserQuestion で確定し、残りはゴールに合う案を選ぶ）をやり直し、「決めたこと」表を埋めてから再試行しろ。'
  }
  const section = planSection(body, '決めたこと') ?? ''
  let separator = false
  for (const line of section.split('\n')) {
    if (/^\|[-: |]+\|$/.test(line)) {
      separator = true
      continue
    }
    if (!separator || !/^\|.*\|/.test(line)) continue
    const last = line.replace(/^\|/, '').replace(/\|[ \t]*$/, '').split('|').pop()?.trim() ?? ''
    if (last === '' || last === '未確定') return '🚫 計画の「決めたこと」表に未確定の行が残っている。ゴールの達成が左右される行は AskUserQuestion で1問ずつ確定させ、それ以外はゴールに合う案を選んで決め方を書いてから再試行しろ。'
  }
  if (!body.includes('確認テスト: 合格')) {
    return '🚫 計画に「確認テスト: 合格」の記録が無い。plan skill の確認テスト手順（観点を全部判定し、該当した断定文は計画確定の質問に並べる）を行い、「確認テスト: 合格（YYYY-MM-DD）」を計画に書いてから再試行しろ。'
  }
  if (!body.includes('計画書レビュー: 合格')) {
    return '🚫 計画に「計画書レビュー: 合格」の記録が無い。plan skill の references/plan-review.md を読み、計画を全文読み直してレビュー観点を全部当て、見つけた項目を直したうえで「計画書レビュー: 合格（YYYY-MM-DD）」を計画に書いてから再試行しろ。'
  }
  return undefined
}

const ISSUE_EDIT_HEAD = new RegExp(`^${SP}*${GH_SUB}issue${SP}+edit${SP}`)
const ISSUE_CREATE_HEAD = new RegExp(`^${SP}*${GH_SUB}issue${SP}+create(${SP}|$)`)

/** 計画の書き込み・計画の Issue の整理（Type・label・assignee・親子）だけの単独の gh issue edit か、単独の gh issue create か。 */
export function isIssuePlanWriteOnly(command: string): boolean {
  const stripped = stripQuoted(command).replace(/\$\(cat[ \t]+<<-?[A-Za-z0-9_.-]*[ \t]*\n?\)/g, '')
  if (/[&|;`><]|\$\(/.test(stripped) || stripped.includes('\n')) return false
  if (ISSUE_CREATE_HEAD.test(stripped)) return true
  if (!ISSUE_EDIT_HEAD.test(stripped)) return false
  const flags = [...stripped.matchAll(/(?:^|[ \t])(--?[A-Za-z][a-z-]*)/g)].map(m => m[1])
  return flags.length > 0 && flags.every(f => ['--body', '--body-file', '--type', '--add-label', '--add-assignee', '--add-sub-issue', '--parent'].includes(f ?? ''))
}

/** dir の作業の計画が「決めたこと」等を欠いていれば拒否文を返す。計画が特定できなければ止めない。 */
export async function planDecisionDenial($: EngineInterface, dir: string): Promise<string | undefined> {
  const body = await lookupPlanBody($, dir)
  return body === undefined || body === '' ? undefined : decisionDenial(body)
}

const TREE_WRITE_SUBS = /^(add|commit|push|rm|mv|reset|restore|clean|apply|cherry-pick|revert|stash)$/
const TREE_WRITE = atCommandHead(`${GIT_SUB}(add|commit|push|rm|mv|reset|restore|clean|apply|cherry-pick|revert|stash)(${SP}|$)`)

/** 作業ツリーを書き換える git を含むか（stash list・clean -n・--dry-run 等の確かめるだけの形は除く）。 */
function hasTreeWriteGit(stripped: string): boolean {
  if (!TREE_WRITE.test(stripped)) return false
  return simpleCommands(stripped).some(ws => {
    if ((ws[0] ?? '').replace(/^.*\//, '') !== 'git') return false
    const [sub = '', ...args] = gitSubcommandWords(ws.slice(1))
    if (!TREE_WRITE_SUBS.test(sub) || isReadonlyGit(sub, args) || args.includes('--dry-run')) return false
    return !(['add', 'push', 'rm'].includes(sub) && args.includes('-n'))
  })
}

/** ワークツリー運用を強制するリポジトリの本体のチェックアウトで、ファイルを変えるなら拒否文を返す。 */
export async function worktreeForEditDenial($: EngineInterface, target: { command: string } | { filePath: string }): Promise<string | undefined> {
  let dir: string
  if ('command' in target) {
    if (!hasTreeWriteGit(stripQuoted(target.command))) return undefined
    dir = await effectiveCwd($, target.command, await $.session.cwd())
  } else {
    if (target.filePath === '' || (await isIgnored($, target.filePath))) return undefined
    dir = await nearestExistingDir($, target.filePath)
  }
  const repo = await enforcedRepoName($, dir)
  if (repo === undefined || !(await isMainCheckout($, dir))) return undefined
  const branch = (await currentBranch($, dir)) ?? '<ブランチ名>'
  return `🚫 ${repo} はファイルを変更する作業を必ずワークツリーで行う運用だ（本体のフォルダは main の更新・PR のマージ・掃除にだけ使う）。作るときは ${WORKTREE_CREATE_GUIDE}。今のブランチは ${branch} だ。`
}

/** スクラッチパッド・~/.claude・各プロジェクトの個人用のファイルは、どのプロジェクトからでも書いてよい。 */
async function isAlwaysWritable($: EngineInterface, path: string): Promise<boolean> {
  const home = (await $.env.get('HOME')) ?? ''
  if (path.startsWith(`${home}/.claude/`)) return true
  if (/\/(CLAUDE\.local\.md|claude\.local\.json)$|\/\.claude\/rules\/local-[^/]*\.md$/.test(path)) return true
  return isScratchPath($, path)
}

/**
 * セッションを開いたプロジェクト以外のファイルを書き換えるなら拒否文を返す。
 *
 * 同じかどうかは git の共通フォルダで見る（フォルダ名で見ると、同じリポジトリのワークツリーを別プロジェクトと取り違える）。どちらかが git 管理外なら止めない。
 */
export async function otherProjectFileDenial($: EngineInterface, filePath: string): Promise<string | undefined> {
  if (filePath === '' || (await isAlwaysWritable($, filePath))) return undefined
  const current = await gitCommonDir($, await $.session.cwd())
  const target = await gitCommonDir($, await nearestExistingDir($, filePath))
  if (current === undefined || target === undefined || current === target) return undefined
  const name = (common: string) => basename(common.slice(0, common.lastIndexOf('/')))
  return `🚫 このセッションが開いているのは ${name(current)} だ。別プロジェクト（${name(target)}）のファイルを書き換えようとしている: ${filePath}。今どのリポジトリの話なのかをユーザーに確認しろ。そのプロジェクトを触るなら、そのフォルダで別のセッションを開いてやれ（読み取りは止めていない）。`
}

const GH_MUTATE =
  new RegExp(`(^|[;&|(]|\\$\\()${SP}*${GH_SUB}(issue|pr|release|repo|api|label|milestone|project|secret|variable|workflow|run|gist)${SP}+[^|;&\\n]*(create|edit|comment|close|reopen|merge|delete|review|ready|develop|transfer|pin|unpin|lock|unlock|rename|sync|upload)(${SP}|$)`, 'm')

/** 語の中の最初の `-R`・`--repo` の値。 */
function repoArg(ws: readonly string[]): string | undefined {
  for (const [i, w] of ws.entries()) {
    if (w.startsWith('--repo=')) return w.slice('--repo='.length)
    if ((w === '-R' || w === '--repo') && ws[i + 1] !== undefined) return ws[i + 1]
  }
  return undefined
}

/** 別リポジトリを --repo・-R で指定して状態を変える gh なら、今のリポジトリ（`owner/repo`）と指定されたリポジトリを返す。 */
export async function otherRepoGhTarget($: EngineInterface, command: string): Promise<{ current: string; target: string } | undefined> {
  const stripped = stripQuoted(command)
  if (!GH_MUTATE.test(stripped)) return undefined
  const target = repoArg(shellWords(stripQuoted(command, true)))
  if (target === undefined) return undefined
  const current = await originOwnerRepo($, await $.session.cwd())
  if (current === undefined) return undefined
  return isSameRepo(target, current) ? undefined : { current, target }
}

/** gh の --repo の値が `owner/repo` のリポジトリを指すか。owner を省いた `--repo <repo>` もあるので、そのときはリポジトリ名だけを比べる。 */
export function isSameRepo(arg: string, ownerRepo: string): boolean {
  return arg.includes('/') ? arg === ownerRepo : arg === ownerRepo.split('/')[1]
}

const CREATE_ISSUE = '起票する'

/** 別リポジトリへの単独の `gh issue create` なら、宛先と本文を確認画面に出して答えを返す。それ以外・無人実行・確認画面を出せないときは undefined。 */
async function askOtherRepoIssue($: EngineInterface, command: string, other: { current: string; target: string }): Promise<string | undefined> {
  if (!ISSUE_CREATE_HEAD.test(stripQuoted(command)) || !isIssuePlanWriteOnly(command)) return undefined
  if (await $.env.get('NT_UNATTENDED')) return undefined
  const request = await commandWithBodyFiles($, command, await $.session.cwd())
  const question = `${other.current} のセッションから、別リポジトリ（${other.target}）へ次の Issue を起票する。起票する？\n\n${request}`

  return askOwn($, question, { options: [CREATE_ISSUE, 'やめる'], header: '別リポジトリ' }).catch(() => undefined)
}

/** 別リポジトリを --repo・-R で指定して状態を変える gh なら拒否文を返す。単独の `gh issue create` は確認画面で起票すると答えたら通す。 */
export async function otherRepoGhDenial($: EngineInterface, command: string): Promise<string | undefined> {
  const other = await otherRepoGhTarget($, command)
  if (other === undefined) return undefined
  const answer = await askOtherRepoIssue($, command, other)
  if (answer === CREATE_ISSUE) return undefined
  if (answer !== undefined) return `🚫 ユーザーが別リポジトリ（${other.target}）への起票をやめた。起票せず、ユーザーに次の指示を聞け。`
  const standalone = ISSUE_CREATE.test(stripQuoted(command)) && !isIssuePlanWriteOnly(command) ? `Issue の起票なら、ほかのコマンドとつながず \`gh issue create -R ${other.target} --title <タイトル> --body-file <パス>\` を単独で打ち直せ。確認画面でユーザーに聞く。` : ''

  return `🚫 このセッションが開いているのは ${other.current} だ。別リポジトリ（${other.target}）へ副作用のある gh 操作をしようとしている。今どのリポジトリの話なのかをユーザーに確認しろ。そのリポジトリで作業するなら、そのフォルダで別のセッションを開いてやれ（--repo 付きの読み取りは止めていない）。${standalone}`
}

const ISSUE_VIEW = new RegExp(`${GH_SUB}issue${SP}+view`)
const ISSUE_CREATE = new RegExp(`${GH_SUB}issue${SP}+create`)

/** 計画の Issue を作ったのにまだ読まずに commit・pr 系の skill へ進むなら拒否文を返す。 */
export async function unreadPlanDenial($: EngineInterface, skill: string): Promise<string | undefined> {
  if (!isSkillNamed(skill, ['commit', 'pr'])) return undefined

  const commands = (await bashCommands($)).filter(r => r.failed !== true).map(r => r.command)
  if (commands.some(c => ISSUE_VIEW.test(c))) return undefined
  if (!(await calledSkills($)).some(r => isSkillNamed(r.skill, ['plan']))) return undefined
  if (!commands.some(c => ISSUE_CREATE.test(c))) return undefined

  return `🚫 計画の Issue を作成したのにまだ読んでいない。${skill} に進む前に、Issue の description を全文読め。計画を読まずにスコープを判断するな。`
}

/** plan skill が計画と実装のセッションを分ける線。 */
const LARGE_PLAN_COUNT = 5

/** 実装ステップ（実装後は対応内容）か触るファイルのチェックボックスが LARGE_PLAN_COUNT 以上ある計画か。 */
function isLargePlan(body: string): boolean {
  const boxes = (heading: string) => (planSection(body, heading) ?? '').split('\n').filter(l => /^[ \t]*[-*][ \t]+\[[ xX]\]/.test(l)).length
  return Math.max(boxes('実装ステップ'), boxes('対応内容'), boxes('触るファイル')) >= LARGE_PLAN_COUNT
}

/**
 * 同じセッションで大きい計画の計画→実装へ続けて進むなら拒否文を返す。
 *
 * 本体の claude.local.json の skipConfirm.sessionSplit が true のリポジトリと、無人の Claude が最後まで進む gripe のワークツリーと、implement が新しいワークツリーへ移す本体のチェックアウトは止めない。計画が特定できなければ止めない。
 */
export async function sessionSplitDenial($: EngineInterface, skill: string): Promise<string | undefined> {
  if (skill.replace(/^nt-developer:/, '') !== 'implement') return undefined
  const cwd = await $.session.cwd()
  if (await isScratchPath($, cwd)) return undefined
  if (await isMainCheckout($, cwd)) return undefined
  if (!(await calledSkills($)).some(r => isSkillNamed(r.skill, ['plan']))) return undefined
  if (basename((await worktreeRoot($, cwd)) ?? '').startsWith('gripe-')) return undefined
  if ((await localConfig($, cwd)).skipConfirm?.sessionSplit === true) return undefined
  const body = await lookupPlanBody($, cwd)
  if (body === undefined || body === '' || !isLargePlan(body)) return undefined
  return `🚫 このセッションでは既に計画セッションを回している。実装ステップか触るファイルが${LARGE_PLAN_COUNT}つ以上の計画は、同じセッションで続けて実装へ進むな（計画した本人の会話に判断が引きずられたまま次の工程へ入ると、同じ思い込みを見逃す）。今のセッションは計画への書き戻しまでで終わらせ、mcp__nt-developer__handoff ツールに close_self: true を付けて /nt-developer:implement を新しいタブに起動させろ。ユーザーにコマンドを案内して止まるな。対象リポジトリが一気通貫の運用なら、本体の claude.local.json の skipConfirm.sessionSplit を true にして申告しろ。`
}

/** 計画を書かずに閉じる作業でも打つ後片付け（`--help` 付き・ワークツリーの削除・Issue と PR へのコメント）だけの Bash か。 */
export function isCleanupOnly(stripped: string): boolean {
  const commands = simpleCommands(stripped)
  return (
    commands.length > 0 &&
    commands.every(ws => {
      if (ws.includes('--help')) return true
      const [head = '', sub = '', action = ''] = ws
      const name = head.replace(/^.*\//, '')
      if (name === 'orca') return sub === 'worktree' && action === 'rm'
      return name === 'gh' && (sub === 'issue' || sub === 'pr') && action === 'comment'
    })
  )
}

/** Issue を閉じる・消す（`gh issue close`・`delete`）と後片付けだけの Bash か。 */
export function isIssueDisposeOnly(stripped: string): boolean {
  if (/[`><]|\$\(/.test(stripped)) return false
  const commands = simpleCommands(stripped)
  const dispose = (ws: readonly string[]) => (ws[0] ?? '').replace(/^.*\//, '') === 'gh' && ws[1] === 'issue' && ['close', 'delete'].includes(ws[2] ?? '')
  return commands.some(dispose) && commands.every(ws => dispose(ws) || isCleanupOnly(ws.join(' ')))
}

/** Bash に当てる計画・ワークツリー・書き込み先の検査。 */
export async function planBashDenial($: EngineInterface, e: { command: string }): Promise<string | undefined> {
  const { command } = e
  const dump = await hiddenDumpBashDenial($, command)
  if (dump !== undefined) return dump
  const cwd = await $.session.cwd()
  const worktree = await worktreeForEditDenial($, { command })
  if (worktree !== undefined) return worktree
  const otherRepo = await otherRepoGhDenial($, command)
  if (otherRepo !== undefined) return otherRepo
  const dir = await editTarget($, { command })
  if (dir === undefined || isCleanupOnly(stripQuoted(command))) return undefined
  return isIssuePlanWriteOnly(command) || isIssueDisposeOnly(stripQuoted(command)) ? undefined : planDecisionDenial($, dir)
}
