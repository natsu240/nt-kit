import type { EngineInterface } from 'claude-code'
import { git } from '../shell/process'
import { worktreeBaseBranch } from '../shell/repo'

/**
 * コミット前に origin の base を取り込む。取り込んだ件数か、飛ばした・止めた理由を返す。
 *
 * stash は他のワークツリー・セッションと共有なので、自分の退避は名前で探して SHA で戻す。
 */
export async function syncBase($: EngineInterface, root: string, baseArg: string | undefined): Promise<{ status: 'done' | 'skipped' | 'ask' | 'conflict'; message: string }> {
  if (!(await git($, root, ['remote', 'get-url', 'origin'])).ok) return { status: 'skipped', message: '飛ばした: origin が無い' }
  let base = baseArg ?? (await worktreeBaseBranch($, root)) ?? ''
  if (base === '') {
    base = (await git($, root, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])).stdout.trim().replace(/^origin\//, '')
    if (base === '') {
      for (const b of ['main', 'master', 'develop']) {
        if ((await git($, root, ['show-ref', '--verify', '--quiet', `refs/heads/${b}`])).ok) {
          base = b
          break
        }
      }
    }
    if (base === '') return { status: 'ask', message: 'base を決められない。ユーザーに聞いて base に渡せ' }
    const others = (await git($, root, ['branch', '-r', '--format=%(refname:short)'])).stdout
      .split('\n')
      .filter(b => /^origin\/(develop|staging|release\/.+)$/.test(b) && b !== `origin/${base}`)
    if (others.length > 0) return { status: 'ask', message: `base を決められない。既定の ${base} のほかに統合ブランチがある: ${others.join(' ')}。どれを base にするかユーザーに聞いて base に渡せ` }
  }
  if (!(await git($, root, ['fetch', 'origin', base])).ok) return { status: 'skipped', message: `飛ばした: git fetch origin ${base} に失敗した` }
  const behind = (await git($, root, ['rev-list', '--count', `HEAD..origin/${base}`])).stdout.trim()
  if (behind === '0') return { status: 'skipped', message: `飛ばした: origin/${base} から遅れていない` }

  const tag = `sync-base-${await $.clock.now()}`
  let stashSha = ''
  if ((await git($, root, ['status', '--porcelain'])).stdout.trim() !== '') {
    await git($, root, ['stash', 'push', '-u', '-m', tag])
    stashSha = (await git($, root, ['stash', 'list', '--format=%H %gs'])).stdout.split('\n').find(l => l.includes(tag))?.split(' ')[0] ?? ''
  }
  if (!(await git($, root, ['pull', '--no-rebase', 'origin', base])).ok) {
    return { status: 'conflict', message: `止めた: git pull origin ${base} でコンフリクトした。両方の変更を残せる機械的な衝突（版番号・一覧の追記）は解決してよい。どちらを残すか判断が要るものは衝突箇所を示して止まれ。退避した変更は stash に ${tag} の名前で残っている。解決してコミットしたら \`git stash apply ${stashSha}\` で戻し、\`git stash list\` で ${tag} の項目を探して drop しろ` }
  }
  if (stashSha !== '') {
    if (!(await git($, root, ['stash', 'apply', stashSha])).ok) {
      return { status: 'conflict', message: `止めた: 退避した変更を戻すときにコンフリクトした。両方の変更を残せる機械的な衝突（版番号・一覧の追記）は解決してよい。どちらを残すか判断が要るものは衝突箇所を示して止まれ。退避した変更は stash に ${tag} の名前で残っている。解決したら \`git stash list\` で ${tag} の項目を探して drop しろ` }
    }
    const ref = (await git($, root, ['stash', 'list', '--format=%gd %gs'])).stdout.split('\n').find(l => l.includes(tag))?.split(' ')[0]
    if (ref) await git($, root, ['stash', 'drop', ref])
  }
  return { status: 'done', message: `取り込んだ: origin/${base} から ${behind} 件` }
}
