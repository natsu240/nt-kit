import type { EngineInterface } from 'claude-code'
import { fileList, hasLocalChanges, hasOtherAgents, localChanges, removeWorktree } from '../shell/orca'
import { openAfterMergeItems } from '../shell/pr-body'
import { gh, git } from '../shell/process'
import { stoppedNote } from '../shell/worktree-processes'
import { currentBranch, localConfig, mainRoot, worktreeBaseBranch, worktreeRoot } from '../shell/repo'
import { currentTurn } from '../shell/turn'
import { toast } from '../shell/chat-ui'

/** CLAUDE.local.md にこの語があれば、マージ後に確かめるかの判定を Claude に任せる。 */
const LOCAL_RULE_WORD = 'マージ後の確認'

/** 本番を含め、マージ後の確認で守らせること。 */
const CHECK_RULES = '本番でも、見るだけの確認は聞かずに自分で確かめろ。データを変える操作・料金がかかる操作はするな（要るなら先に聞け）。不具合を見つけたら、直す内容を mcp__nt-developer__worktree_start に渡し、新しいワークツリーの会話で直す PR を作って CI が通ったらマージさせろ。'

/** 「マージ後にやること」の未チェックを、デプロイを待って確かめさせる文。 */
export const FOLLOW_UP = `PR の「マージ後にやること」の - [ ] のうち、デプロイを待つものがあれば、本体の claude.local.json の deploy を読んで mcp__nt-developer__deploy_watch を呼べ。deploy に無い経路はコマンドを推測で組まずにユーザーに聞け。確かめた項目は gh pr edit で - [x] にしろ。${CHECK_RULES}確かめ終えたら、- [ ] が残っていても mcp__nt-developer__worktree_fold で畳め。`

/**
 * PR をマージした後に、PR の本文の「マージ後にやること」に未チェックが残っていれば同じセッションでデプロイを待って確かめさせ、残っていなければワークツリーを畳む。Claude に届ける文を返す。
 *
 * 作成者が自分でなければ確かめさせない（デプロイ後の確認は作成者側の作業）。本体の claude.local.json に deploy が無いリポジトリではデプロイを待たせず、未完の項目をそのターンで片付けさせて畳む。CLAUDE.local.md に「マージ後の確認」の条件があれば、判定は Claude に任せる。
 */
export async function judgeAfterMerge($: EngineInterface, cwd: string, pr: number, viaPrompt: boolean): Promise<string> {
  const root = await worktreeRoot($, cwd)
  const main = await mainRoot($, cwd)
  if (root === undefined || main === undefined) return `PR #${pr} をマージした。ワークツリーを特定できなかったので、マージ後の判定はしていない。`
  const view = await gh($, root, ['pr', 'view', String(pr), '--json', 'author,body', '--jq', '.author.login + "\\n" + .body'], 30_000)
  const [author = '', ...bodyLines] = view.stdout.split('\n')
  const me = (await gh($, root, ['api', 'user', '--jq', '.login'], 30_000)).stdout.trim()
  const mine = author !== '' && author === me
  const open = openAfterMergeItems(bodyLines.join('\n'))
  const localRule = (await $.fs.read(`${main}/CLAUDE.local.md`).catch(() => '')).includes(LOCAL_RULE_WORD)

  if (mine && localRule) {
    return `PR #${pr} をマージした。本体の CLAUDE.local.md に${LOCAL_RULE_WORD}の条件がある。その条件を読み、当たればこのセッションで確かめろ。${FOLLOW_UP}当たらず、PR の「マージ後にやること」の未チェック（${open} 件）も0件なら mcp__nt-developer__worktree_fold を呼んでワークツリーを畳め。`
  }
  const deploys = (await localConfig($, root)).deploy !== undefined
  if (mine && open > 0 && deploys) {
    return `PR #${pr} をマージした。PR の「マージ後にやること」に未チェックが ${open} 件ある。このセッションで確かめろ。${FOLLOW_UP}`
  }
  const settle = mine ? settleOpenItems(open) : ''
  if (root === main) return `PR #${pr} をマージした。デプロイ後に残る作業は無い（本体でのマージなので、ワークツリーの後始末は済んでいる）。${settle}`
  const leftovers = discardNote(await localChanges($, root))
  // 知らせを入力で送るときは、知らせのターンが始まるまで畳まない（foldAtNoticeTurn が付け直す）。ツールの結果に載せるときは次のターンが終わるまで待つ。
  pendingFold = { root, main, afterTurn: viaPrompt ? Infinity : (await currentTurn($)).index + 1, force: true }
  return `PR #${pr} をマージした。デプロイ後に残る作業は無いので、このターンが終わったらこのワークツリー（${root}）を畳む。${leftovers}${settle}PR の本文が実際の差分と合っているかを確かめ、合っていなければこのターンのうちに直せ。`
}

/** デプロイを持たないリポジトリで、「マージ後にやること」の未チェックをそのターンで片付けさせる文。未チェックが無ければ空。 */
function settleOpenItems(open: number): string {
  if (open === 0) return ''
  return `本体の claude.local.json に deploy が無いので、デプロイは待たない。PR の「マージ後にやること」の未チェック ${open} 件は、このターンのうちに確かめて gh pr edit で - [x] にしろ。${CHECK_RULES}確かめられない項目は - [ ] のまま残せ。`
}

/** 強制で畳むときに一緒に消す、未コミットの変更・未追跡のファイルを知らせる文。無ければ空。 */
function discardNote(files: readonly string[]): string {
  if (files.length === 0) return ''
  return `マージ済みなので、残っている未コミットの変更・未追跡のファイル ${files.length} 件（${fileList(files)}）も消して畳む。`
}

/** force はマージ済みの PR のワークツリーで、未コミットの変更・未追跡のファイルごと消して畳む。 */
let pendingFold: { root: string; main: string; afterTurn: number; force: boolean } | undefined

/** 今のワークツリーを、このターンの終わりに畳む予約に入れる。今のブランチの PR がマージ済みなら未コミットの変更ごと畳む。予約できなければ理由を返す。 */
export async function reserveFold($: EngineInterface, cwd: string): Promise<string> {
  const root = await worktreeRoot($, cwd)
  const main = await mainRoot($, cwd)
  if (root === undefined || main === undefined) return 'ワークツリーを特定できなかったので、畳む予約をしなかった。'
  if (root === main) return '本体のチェックアウトなので畳まない。'
  const merged = (await gh($, root, ['pr', 'view', '--json', 'state', '-q', '.state'], 30_000)).stdout.trim() === 'MERGED'
  if (!merged && (await hasLocalChanges($, root))) return `${root} に未コミットの変更が残っていて、このブランチの PR はマージされていないので、畳む予約をしなかった。中身をユーザーに報告しろ。`
  const leftovers = merged ? discardNote(await localChanges($, root)) : ''
  pendingFold = { root, main, afterTurn: (await currentTurn($)).index, force: merged }
  return `このターンが終わったらこのワークツリー（${root}）を畳む。${leftovers}`
}

/**
 * worker_done を送った worker のワークツリーを、PR を作らずに終わったならこのターンの終わりに畳む予約に入れる。畳まないときは理由を返す。
 *
 * 未コミットの変更・元ブランチに無いコミット・開いている PR・自分以外の会話か端末のどれかがあれば畳まない。どれかを確かめられなかったときも畳まない。
 */
export async function reserveWorkerFold($: EngineInterface, cwd: string): Promise<string | undefined> {
  const root = await worktreeRoot($, cwd)
  const main = await mainRoot($, cwd)
  if (root === undefined || main === undefined || root === main) return undefined
  if (await hasLocalChanges($, root)) return `${root} に未コミットの変更が残っているので、worker のワークツリーを畳まなかった。`
  const branch = await currentBranch($, root)
  const base = branch === undefined ? undefined : await worktreeBaseBranch($, root, branch)
  if (branch === undefined || base === undefined) return undefined
  const ahead = await git($, root, ['rev-list', '--count', 'HEAD', '--not', `refs/remotes/origin/${base}`])
  if (!ahead.ok || ahead.stdout.trim() !== '0') return undefined
  const prs = await gh($, root, ['pr', 'list', '--head', branch, '--state', 'open', '--json', 'number', '--jq', 'length'], 30_000)
  if (!prs.ok || prs.stdout.trim() !== '0') return undefined
  if (await hasOtherAgents($, root, await $.env.get('ORCA_AGENT_SESSION_ID'))) return undefined
  pendingFold = { root, main, afterTurn: (await currentTurn($)).index, force: false }
  return `PR も変更も無いので、このターンが終わったらこの worker のワークツリー（${root}）を畳む。`
}

/** マージ後の判定の結果を入力で送るときの先頭の文。 */
export const NOTICE_HEAD = 'マージの後始末と判定の結果:'

/** 知らせのターンが始まったら、畳む予定をそのターンの終わりに付け直す。この mod が送った入力のターンはターン番号を進めないので、今の番号に合わせる。 */
export async function foldAtNoticeTurn($: EngineInterface, text: string): Promise<void> {
  const fold = pendingFold
  if (fold === undefined || fold.afterTurn !== Infinity || !text.includes(NOTICE_HEAD)) return
  pendingFold = { ...fold, afterTurn: (await currentTurn($)).index }
}

/** マージ後の判定・worktree_fold で畳むと決めたワークツリーを、メインのターンの終わりに畳む。自分のタブも一緒に閉じるので、ターンの途中では畳まない。 */
export async function foldAfterTurn($: EngineInterface): Promise<void> {
  const fold = pendingFold
  if (fold === undefined || (await currentTurn($)).index < fold.afterTurn) return
  pendingFold = undefined
  // このセッション自身がそのワークツリーの端末に居るので、端末の有無では止めない。
  const { removed, stopped } = await removeWorktree($, fold.root, fold.main, new Set(), true, fold.force)
  if (stopped.length > 0) await toast($, stoppedNote(stopped))
  if (!removed) void toast($, `ワークツリー ${fold.root} を畳めなかった。Orca の別のワークスペースから畳め`)
}
