import { update, type EngineInterface } from 'claude-code'
import { toast } from './chat-ui'
import { quotedCommandWords } from './command'
import { DETACH_CALLER, hasLocalChanges, orcaJson } from './orca'
import { git } from './process'
import { isMainCheckout, resolvePath, worktreeRoot } from './repo'
import { stripQuoted } from './strip'

/** claude -p の書き換えで作った使い捨てのワークツリー。ターンの終わりに畳む。 */
const CHECK_WORKTREES = { plugin: 'nt-developer', key: 'checkWorktrees' } as const

const REMOVE_TIMEOUT_MS = 120_000

export const PERSISTENT_LAUNCH_DENIAL =
  '🚫 orca agent launch で本体のチェックアウトのような残るワークスペースにチャットを立てるな。Orca のチャットのタブは閉じられず、終わっても画面に残る。確認用の会話は `claude -p "<プロンプト>"` で起動しろ。mod が使い捨てのワークツリーのチャットに書き換え、ターンが終わるとワークツリーごと消す。'

/** 使い捨てのワークツリーの名前。 */
export function checkWorktreeName(): string {
  return `check-${Math.random().toString(36).slice(2, 10)}`
}

/** `orca worktree show` で引いたワークツリー。引けなければ undefined。 */
async function showWorktree($: EngineInterface, selector: string): Promise<{ path: string; isMainWorktree: boolean } | undefined> {
  const { ok, result } = await orcaJson($, ['worktree', 'show', '--worktree', selector])
  const w = (result as { worktree?: { path?: unknown; isMainWorktree?: unknown } } | undefined)?.worktree
  if (!ok || typeof w?.path !== 'string' || w.path === '') return undefined

  return { path: w.path, isMainWorktree: w.isMainWorktree === true }
}

/** 作った使い捨てのワークツリーのパスと作った時点の HEAD を、再開した会話でも畳めるよう会話と一緒に覚える。 */
export async function rememberCheckWorktrees($: EngineInterface, names: readonly string[]): Promise<void> {
  const found: { name: string; path: string; head: string }[] = []
  for (const name of names) {
    const shown = await showWorktree($, `name:${name}`)
    if (shown === undefined) continue
    found.push({ name, path: shown.path, head: (await git($, shown.path, ['rev-parse', 'HEAD'])).stdout.trim() })
  }
  if (found.length === 0) return

  await update($, CHECK_WORKTREES, (list = []) => [...list, ...found], { lasts: 'transcript' })
}

/**
 * 覚えた使い捨てのワークツリーを、中のチャットごと `orca worktree rm --delete-branch` で畳む。
 *
 * 確認のチャットがまだ動いていても畳む（結果は同じターンのうちに読むよう知らせてある）。未コミットの変更か作った後のコミットがあるものは畳まずに覚えるのをやめ、畳めなかったものは次のターンの終わりにまた試す。
 */
export async function foldCheckWorktrees($: EngineInterface): Promise<void> {
  const list = (await $.state.get(CHECK_WORKTREES)).value ?? []
  if (list.length === 0) return

  const retry: typeof list = []
  const left: string[] = []
  for (const w of list) {
    if (!(await $.fs.exists(w.path))) continue
    const head = (await git($, w.path, ['rev-parse', 'HEAD'])).stdout.trim()
    if ((await hasLocalChanges($, w.path)) || head !== w.head) {
      left.push(w.path)
      continue
    }
    const args = ['worktree', 'rm', '--worktree', `path:${w.path}`, '--delete-branch', '--run-hooks']
    if (!(await orcaJson($, args, DETACH_CALLER, REMOVE_TIMEOUT_MS)).ok) retry.push(w)
  }

  await update($, CHECK_WORKTREES, () => retry, { lasts: 'transcript' })
  if (left.length > 0) await toast($, `確認用のワークツリーに変更かコミットがあるので畳まずに残した: ${left.join(' ')}`)
}

/** `--name value` か `--name=value` の値。 */
function flagValue(args: readonly string[], name: string): string | undefined {
  for (const [i, a] of args.entries()) {
    if (a === name) return args[i + 1]
    if (a.startsWith(`${name}=`)) return a.slice(name.length + 1)
  }

  return undefined
}

/** launch 先が残るワークスペースか。path: と省略（今のフォルダ）は、本体のチェックアウトか git の外（フォルダのワークスペース）なら残るとみなす。ほかのセレクタは Orca が本体と答えたときだけ残るとみなす。 */
async function isPersistentTarget($: EngineInterface, selector: string | undefined, cwd: string): Promise<boolean> {
  if (selector !== undefined && !selector.startsWith('path:')) return (await showWorktree($, selector))?.isMainWorktree === true

  const dir = selector === undefined ? cwd : resolvePath(selector.slice('path:'.length), cwd)
  const root = await worktreeRoot($, dir)

  return root === undefined || (await isMainCheckout($, root))
}

/** 残るワークスペースにチャットを立てる `orca agent launch` なら拒否文を返す。`--surface terminal` の端末は閉じられるので通す。 */
export async function persistentLaunchDenial($: EngineInterface, command: string, cwd: string): Promise<string | undefined> {
  for (const ws of quotedCommandWords(stripQuoted(command, true))) {
    if (ws[0]?.split('/').at(-1) !== 'orca' || ws[1] !== 'agent' || ws[2] !== 'launch') continue
    const args = ws.slice(3)
    if (args.some(a => a === '--help' || a === '-h') || flagValue(args, '--surface') === 'terminal') continue
    if (await isPersistentTarget($, flagValue(args, '--worktree'), cwd)) return PERSISTENT_LAUNCH_DENIAL
  }

  return undefined
}
