import type { EngineInterface } from 'claude-code'
import { describe, expect, test } from 'claude-code/testing'
import { ghPrMergeNumber, mergeCalls, singleGhPrMerge } from './command'
import { effectiveCwd } from './effective-cwd'
import { gitCommandCategory } from './git-category'
import { bodyFilePaths, isBranchCreateCommand, isGhPrPostCommand } from './patterns'
import { branchNameOf, normalizePath } from './repo'
import { isStateChangeCommand, writeTargetTokens } from './state-change'
import { stripQuoted } from './strip'

describe('gh pr merge', () => {
  test('番号はフラグの後ろにあっても拾い、値を取るフラグの値は番号と見なさない', () => {
    expect(ghPrMergeNumber('gh pr merge 12 --merge')).toBe(12)
    expect(ghPrMergeNumber('gh pr merge --merge 34')).toBe(34)
    expect(ghPrMergeNumber('gh pr merge -R o/r 56')).toBe(56)
    expect(ghPrMergeNumber('gh -R o/r pr merge 78')).toBe(78)
    expect(ghPrMergeNumber('gh pr merge --merge')).toBeUndefined()
    expect(ghPrMergeNumber('gh pr view 1')).toBeUndefined()
  })

  test('引数の中の語には当たらない', () => {
    const command = 'git commit -m "gh pr merge 1"'
    expect(mergeCalls(command, stripQuoted(command))).toEqual([])
    expect(mergeCalls('cd /r && gh pr merge 1 --merge', 'cd /r && gh pr merge 1 --merge')).toEqual([{ kind: 'pr', target: { pr: 1 } }])
  })

  test('gh とサブコマンドの間の -R・--repo を飛ばし、対象のリポジトリとして読む', () => {
    for (const c of ['gh -R o/r pr merge 1', 'gh --repo o/r pr merge 1', 'gh --repo=o/r pr merge 1']) {
      expect([c, mergeCalls(c, c)]).toEqual([c, [{ kind: 'pr', target: { pr: 1, repo: 'o/r' } }]])
    }
    expect(mergeCalls('gh -R o/r pr view 1', 'gh -R o/r pr view 1')).toEqual([])
  })

  test('単独のマージだけを中身に分け、他のコマンド・他のオプションが混ざれば分けない', () => {
    expect(singleGhPrMerge('gh pr merge 12 --merge --delete-branch')).toEqual({ pr: 12, deleteBranch: true })
    expect(singleGhPrMerge('gh pr merge -d 12')).toEqual({ pr: 12, deleteBranch: true })
    for (const c of ['gh -R o/r pr merge 12 --merge', 'gh pr merge --merge', 'gh pr merge 12 --merge && git pull', 'gh pr merge 12 --auto', 'gh pr merge 12 --squash', 'gh pr view 12', 'gh pr merge 12 -R', 'GH_X=1 gh pr merge 12']) {
      expect([c, singleGhPrMerge(c)]).toEqual([c, undefined])
    }
  })
})

describe('git・gh のコマンドの種類', () => {
  test('commit と PR の作成・編集を分け、PR への投稿はどちらにも入れない', () => {
    expect(gitCommandCategory('git -C /r commit -m x')).toBe('commit')
    expect(gitCommandCategory('gh pr create --title t')).toBe('pr')
    expect(gitCommandCategory('gh -R o/r pr create --title t')).toBe('pr')
    expect(gitCommandCategory('gh pr comment 1 --body x')).toBeUndefined()
    expect(gitCommandCategory('echo "git commit"')).toBeUndefined()
  })
})

describe('ブランチの作成・PR への投稿', () => {
  test('作る形だけを拾い、移動とファイルの復元は拾わない', () => {
    for (const c of ['git switch -c a', 'git checkout --track -b a', 'git -C /r switch --create a', 'git switch -tc a']) {
      expect([c, isBranchCreateCommand(c)]).toEqual([c, true])
    }
    for (const c of ['git switch main', 'git checkout a.txt', 'git checkout -- a.txt']) {
      expect([c, isBranchCreateCommand(c)]).toEqual([c, false])
    }
  })

  test('PR へのレビュー・コメントの投稿を拾う', () => {
    expect(isGhPrPostCommand('gh pr review 1 --approve')).toBe(true)
    expect(isGhPrPostCommand('gh api repos/o/r/issues/1/comments -f body=x')).toBe(true)
    expect(isGhPrPostCommand('gh -R o/r pr comment 1 --body x')).toBe(true)
    expect(isGhPrPostCommand('gh pr view 1')).toBe(false)
  })

  test('--body-file と -F のパスを拾う', () => {
    expect(bodyFilePaths(`gh pr create --body-file '/t/a.md' -F b.md --body-file=c.md`)).toEqual(['/t/a.md', 'b.md', 'c.md'])
  })
})

describe('状態を変えるコマンド', () => {
  test('書き込みを拾う', () => {
    for (const c of ['rm a', 'git push', 'echo x > a.txt', 'sed -i s/a/b/ f', 'bash -c "rm -rf x"', 'git stash pop', 'gh -R o/r issue close 1', 'python3 <<EOF\nx\nEOF']) {
      expect([c, isStateChangeCommand(c)]).toEqual([c, true])
    }
  })

  test('読み取りと捨てる書き込みは拾わない', () => {
    for (const c of ['ls', 'grep -ln x docs/rm.md', 'git status', 'cat a 2>/dev/null', 'git stash list', 'echo "rm -rf /"', 'cmd 2>&1']) {
      expect([c, isStateChangeCommand(c)]).toEqual([c, false])
    }
  })

  test('書き込み先の語を拾う', () => {
    expect(writeTargetTokens('cat a > /tmp/x; cp a b /r/c; ls /r')).toEqual(['/tmp/x', '/r/c'])
  })
})

describe('実効の作業ディレクトリ', () => {
  test('書き込み系 git の場所、無ければ最初の cd・git -C の先、それも無ければ cwd', async () => {
    const dirs = new Set(['/r', '/r/wt', '/other'])
    const $ = { fs: { stat: async (path: string) => (dirs.has(path) ? { kind: 'dir' } : Promise.reject(new Error('ENOENT'))) } } as unknown as EngineInterface
    expect(await effectiveCwd($, 'cd wt && git commit -m x', '/r')).toBe('/r/wt')
    expect(await effectiveCwd($, 'git -C /other status; git -C /r/wt push', '/r')).toBe('/r/wt')
    expect(await effectiveCwd($, 'git -C /other status', '/r')).toBe('/other')
    expect(await effectiveCwd($, 'cd /missing && git push', '/r')).toBe('/r')
    expect(await effectiveCwd($, 'ls', '/r')).toBe('/r')
  })

  test('パスの .. と . を畳む', () => {
    expect(normalizePath('/a/./b/../c//d')).toBe('/a/c/d')
  })

  test('worktree.baseBranch の値を origin を落としたブランチ名にする', () => {
    expect(branchNameOf('origin/develop')).toBe('develop')
    expect(branchNameOf('refs/remotes/origin/release/1.0')).toBe('release/1.0')
    expect(branchNameOf('main')).toBe('main')
    expect(branchNameOf('')).toBe('')
  })
})
