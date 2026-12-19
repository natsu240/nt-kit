import type { EngineInterface } from 'claude-code'
import { fileList, isRemoteBranchGone, liveWorktreePaths, localChanges, removeWorktree } from '../shell/orca'
import { gh, git, run } from '../shell/process'
import { worktreeRoot } from '../shell/repo'
import { stoppedNote } from '../shell/worktree-processes'

/** `git worktree list --porcelain` の各ワークツリーのパスとブランチ。先頭が本体。 */
export async function worktrees($: EngineInterface, root: string): Promise<{ path: string; branch?: string }[]> {
  const out = (await git($, root, ['worktree', 'list', '--porcelain'])).stdout
  return out
    .split('\n\n')
    .map(block => ({
      path: /^worktree (.*)$/m.exec(block)?.[1] ?? '',
      branch: /^branch refs\/heads\/(.*)$/m.exec(block)?.[1],
    }))
    .filter(w => w.path !== '')
}

/** マージした PR の head のワークツリーを、リモートのブランチが消えていれば未コミットの変更ごと畳む。本体でマージしたときだけ呼ぶ。 */
async function foldHeadWorktree($: EngineInterface, root: string, main: string, head: string): Promise<string | undefined> {
  const target = (await worktrees($, root)).find(w => w.branch === head && w.path !== main)?.path
  if (target === undefined || !(await isRemoteBranchGone($, root, head))) return undefined
  const live = await liveWorktreePaths($)
  const leftovers = await localChanges($, target)
  const { removed, stopped } = await removeWorktree($, target, main, live, false, true)
  const halted = stopped.length === 0 ? '' : `\n${stoppedNote(stopped)}`
  if (removed) {
    const discarded = leftovers.length === 0 ? '' : `（残っていた未コミットの変更・未追跡のファイル ${leftovers.length} 件も消しました: ${fileList(leftovers)}）`

    return `🧹 ${head} の作業ツリー（${target}）を畳みました${discarded}${halted}`
  }

  const real = (await run($, ['pwd', '-P'], { cwd: target })).stdout.trim()
  if (live.has(real)) return `⚠️ ${head} の作業ツリー（${target}）は別の会話が端末を開いているため畳みませんでした。その会話を閉じてから手動で畳んでください。`
  return `⚠️ ${head} の作業ツリー（${target}）を畳めませんでした。手動で確認してください。${halted}`
}

/** 本体のチェックアウトの base を origin に追いつかせる。ワークツリーでマージしたときだけ呼ぶ。 */
async function syncMain($: EngineInterface, main: string, base: string): Promise<string> {
  const current = (await git($, main, ['branch', '--show-current'])).stdout.trim()
  if (current === base) {
    await git($, main, ['fetch', 'origin', base])
    if ((await git($, main, ['merge', '--ff-only', `origin/${base}`])).ok) return `🏠 本体のチェックアウト（${main}）の ${base} も origin/${base} に追いつかせました`
    return `⚠️ 本体のチェックアウト（${main}）の ${base} を追いつかせられませんでした。\`git -C ${main} merge --ff-only origin/${base}\` を手動で実行してください。`
  }
  if ((await git($, main, ['fetch', 'origin', `${base}:${base}`])).ok) {
    return `🏠 本体のチェックアウト（${main}）は ${current || 'detached HEAD'} に居るため、${base} の ref だけ origin に追いつかせました`
  }
  return `⚠️ 本体のチェックアウト（${main}）の ${base} を更新できませんでした。手動で確認してください。`
}

/** 本体でマージしたときに、今いるブランチを base へ切り替える・base を取り込む。 */
async function syncCurrent($: EngineInterface, root: string, pr: number, base: string, head: string, deleteBranch: boolean): Promise<string | undefined> {
  const current = (await git($, root, ['branch', '--show-current'])).stdout.trim()
  // gh が base へ切り替えるのは今のブランチが PR の head と一致するときだけで、base に居ないなら pull もされていない。
  if (deleteBranch && current === base) {
    await git($, root, ['fetch', 'origin', base])
    const behind = (await git($, root, ['rev-list', '--count', `HEAD..origin/${base}`])).stdout.trim()
    if (behind !== '' && behind !== '0') {
      if ((await git($, root, ['merge', '--ff-only', `origin/${base}`])).ok) {
        return `🔀 PR #${pr} のマージ後、ローカルの ${base} が origin/${base} より ${behind} コミット遅れていたため追いつかせました`
      }
      return `⚠️ PR #${pr} のマージ後、ローカルの ${base} が origin より ${behind} コミット遅れていますが追いつかせられませんでした。\`git merge --ff-only origin/${base}\` を手動で実行してください。`
    }
  }
  if (head === '' || current !== head) return undefined
  const autoDelete = (await gh($, root, ['repo', 'view', '--json', 'deleteBranchOnMerge', '-q', '.deleteBranchOnMerge'], 30_000)).stdout.trim() === 'true'
  if (!autoDelete) {
    // 保護された head（staging 等の長く使うブランチ）には base を混ぜない。保護状態が分からないときも混ぜない。
    const protection = await gh($, root, ['api', `repos/{owner}/{repo}/branches/${head}`, '--jq', '.protected'], 30_000)
    if (!protection.ok || protection.stdout.trim() !== 'false') return undefined
    const merged = (await git($, root, ['fetch', 'origin', base])).ok && (await git($, root, ['merge', `origin/${base}`])).ok
    return merged ? `🔀 PR #${pr} のマージに伴い、現在のブランチのまま origin/${base} を取り込みました` : `⚠️ PR #${pr} のマージ後、origin/${base} の取り込みに失敗しました。手動で確認してください。`
  }

  // 自動削除の設定があっても、保護されたブランチ等は GitHub に残るので、origin から消えたときだけ切り替える。
  if (!(await isRemoteBranchGone($, root, head))) {
    return `🔀 PR #${pr} のマージ後、GitHub から ${head} が消えたと確かめられなかったため、${head} のまま切り替えず、ローカルブランチも消しませんでした`
  }

  if (!(await git($, root, ['switch', base])).ok) return `⚠️ PR #${pr} のマージ後、${base} への switch に失敗しました。手動で確認してください。`
  await git($, root, ['fetch', 'origin', base])
  await git($, root, ['merge', '--ff-only', `origin/${base}`])
  if ((await git($, root, ['branch', '-d', head])).ok) {
    return `🔀 PR #${pr} のマージに伴い、リモート自動削除設定が有効なため ${base} に切り替えて最新化し、ローカルブランチ ${head} を削除しました`
  }
  return `⚠️ PR #${pr} のマージに伴い ${base} に切り替えましたが、ローカルブランチ ${head} の削除に失敗しました。手動で確認してください。`
}

/**
 * マージ後に本体の base を追いつかせ、head のワークツリーを畳み、ローカルのブランチを始末する。知らせる文を返す。
 *
 * base を進めるのに git pull を使うな。FETCH_HEAD 経由なので、fetch が並行すると「Cannot fast-forward to multiple branches.」で落ちる。
 */
export async function syncAfterMerge($: EngineInterface, cwd: string, pr: number, deleteBranch: boolean): Promise<string[]> {
  const root = await worktreeRoot($, cwd)
  if (root === undefined) return []
  const view = await gh($, root, ['pr', 'view', String(pr), '--json', 'baseRefName,headRefName'], 30_000)
  if (!view.ok) return []
  const { baseRefName: base = '', headRefName: head = '' } = JSON.parse(view.stdout) as { baseRefName?: string; headRefName?: string }
  if (base === '') return []
  const main = (await worktrees($, root))[0]?.path
  if (main === undefined) return []
  if (main !== root) return [await syncMain($, main, base)]
  const notes = [head === '' ? undefined : await foldHeadWorktree($, root, main, head), await syncCurrent($, root, pr, base, head, deleteBranch)]
  return notes.filter((n): n is string => n !== undefined)
}
