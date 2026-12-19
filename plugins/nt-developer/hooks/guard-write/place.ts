import type { EngineInterface } from 'claude-code'
import { atCommandHead, GIT_SUB, simpleCommands, SP } from '../shell/command'
import { effectiveCwd } from '../shell/effective-cwd'
import { gitSubcommandWords, isReadonlyGit } from '../shell/git-readonly'
import { basename, currentBranch, enforcedRepoName, gitCommonDir, isIgnored, isMainCheckout, nearestExistingDir } from '../shell/repo'
import { isScratchPath } from '../shell/state-change'
import { stripQuoted } from '../shell/strip'
import { WORKTREE_CREATE_GUIDE } from '../shell/worktree-args'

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

const TREE_WRITE_SUBS = /^(add|commit|push|rm|mv|reset|restore|clean|apply|cherry-pick|revert|stash)$/
const TREE_WRITE = atCommandHead(`${GIT_SUB}(add|commit|push|rm|mv|reset|restore|clean|apply|cherry-pick|revert|stash)(${SP}|$)`)

/** リモートのブランチを消すだけの push か（`push <remote> --delete|-d <ref>`・`push <remote> :<ref>`）。作業ツリーも本体の main も変えない。 */
function isRemoteDeleteOnlyPush(args: readonly string[]): boolean {
  if (args.some(w => /^(--all|--mirror|--tags)$/.test(w))) return false
  const [remote, ...refs] = args.filter(w => !w.startsWith('-'))
  if (remote === undefined || refs.length === 0) return false
  return args.some(w => w === '-d' || w === '--delete') || refs.every(r => /^:./.test(r))
}

/** 作業ツリーを書き換える git を含むか（stash list・clean -n・--dry-run 等の確かめるだけの形は除く）。 */
function hasTreeWriteGit(stripped: string): boolean {
  if (!TREE_WRITE.test(stripped)) return false
  return simpleCommands(stripped).some(ws => {
    if ((ws[0] ?? '').replace(/^.*\//, '') !== 'git') return false
    const [sub = '', ...args] = gitSubcommandWords(ws.slice(1))
    if (!TREE_WRITE_SUBS.test(sub) || isReadonlyGit(sub, args) || args.includes('--dry-run')) return false
    if (sub === 'push' && isRemoteDeleteOnlyPush(args)) return false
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
