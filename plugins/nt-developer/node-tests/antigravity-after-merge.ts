import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const here = fileURLToPath(new URL('.', import.meta.url))
const hookScript = resolve(here, '../.antigravity-plugins/nt-guards/scripts/after-merge-hook.ts')

function runHook(payload, env = {}) {
  return execFileSync(process.execPath, [hookScript], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, ...env },
  })
}

function makeFakeBin(dir, name, content) {
  const p = join(dir, name)
  writeFileSync(p, `#!/bin/sh\n${content}\n`, 'utf8')
  chmodSync(p, 0o755)
  return p
}

function setupRepoWithWorktree(base) {
  const mainDir = join(base, 'main-repo')
  const wtDir = join(base, 'child-wt')
  execFileSync('git', ['init', '-b', 'main', mainDir], { stdio: 'ignore' })
  execFileSync('git', ['-C', mainDir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' })
  execFileSync('git', ['-C', mainDir, 'config', 'user.name', 'Test'], { stdio: 'ignore' })
  writeFileSync(join(mainDir, 'README.md'), 'hi\n', 'utf8')
  execFileSync('git', ['-C', mainDir, 'add', 'README.md'], { stdio: 'ignore' })
  execFileSync('git', ['-C', mainDir, 'commit', '-m', 'init'], { stdio: 'ignore' })
  execFileSync('git', ['-C', mainDir, 'worktree', 'add', '-b', 'feat-x', wtDir], { stdio: 'ignore' })
  return { mainDir, wtDir }
}

test('子ワークツリーで PR がマージされたら予約し、Stop で orca worktree rm を実行する', async () => {
  const base = mkdtempSync(join(tmpdir(), 'nt-after-merge-'))
  const artifactDir = join(base, 'artifacts')
  const orcaLog = join(base, 'orca.log')
  try {
    const { mainDir, wtDir } = setupRepoWithWorktree(base)
    const fakeGh = makeFakeBin(base, 'gh', 'echo \'{"state":"MERGED","headRefName":"feat-x"}\'')
    const fakeOrca = makeFakeBin(base, 'orca', `echo "$@" > "${orcaLog}"`)
    const env = {
      NT_AFTER_MERGE_GH_BIN: fakeGh,
      NT_AFTER_MERGE_ORCA_BIN: fakeOrca,
      NT_AFTER_MERGE_DELAY_MS: '50',
    }

    // 1. 本体チェックアウトでのマージは予約しない
    assert.equal(
      runHook(
        {
          hookEventName: 'PostToolUse',
          conversationId: 'c1',
          artifactDirectoryPath: artifactDir,
          cwd: mainDir,
          toolCall: { name: 'run_command', args: { CommandLine: 'gh pr merge 10 --merge' } },
        },
        env,
      ),
      '{}',
    )
    const stateFile = join(artifactDir, 'scratch', '.nt-after-merge.json')
    assert.equal(existsSync(stateFile), false)

    // 2. 子ワークツリーでのマージ成功は予約する
    assert.equal(
      runHook(
        {
          hookEventName: 'PostToolUse',
          conversationId: 'c1',
          artifactDirectoryPath: artifactDir,
          cwd: wtDir,
          toolCall: { name: 'run_command', args: { CommandLine: 'gh pr merge 10 --merge --delete-branch' } },
        },
        env,
      ),
      '{}',
    )
    assert.equal(existsSync(stateFile), true)

    // 3. Stop で予約を消費し、バックグラウンドで orca worktree rm が呼ばれる
    assert.equal(
      runHook(
        {
          hookEventName: 'Stop',
          conversationId: 'c1',
          artifactDirectoryPath: artifactDir,
          cwd: wtDir,
        },
        env,
      ),
      '{}',
    )
    assert.equal(existsSync(stateFile), false)

    // detached ワーカーの完了を少し待つ
    for (let i = 0; i < 40 && !existsSync(orcaLog); i++) {
      await new Promise(r => setTimeout(r, 50))
    }
    assert.equal(existsSync(orcaLog), true)
    const args = readFileSync(orcaLog, 'utf8').trim()
    assert.ok(args.includes('worktree rm --worktree path:'), args)
    assert.ok(args.includes('child-wt'), args)
    assert.ok(args.includes('--force --delete-branch'), args)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('エラー終了や未マージ・別ブランチ PR では予約しない', () => {
  const base = mkdtempSync(join(tmpdir(), 'nt-after-merge-skip-'))
  const artifactDir = join(base, 'artifacts')
  try {
    const { wtDir } = setupRepoWithWorktree(base)
    const fakeGhOther = makeFakeBin(base, 'gh', 'echo \'{"state":"MERGED","headRefName":"other-branch"}\'')
    const stateFile = join(artifactDir, 'scratch', '.nt-after-merge.json')

    // エラー終了は予約しない
    runHook(
      {
        hookEventName: 'PostToolUse',
        conversationId: 'c2',
        artifactDirectoryPath: artifactDir,
        cwd: wtDir,
        error: 'exit status 1',
        toolCall: { name: 'run_command', args: { CommandLine: 'gh pr merge 10 --merge' } },
      },
      { NT_AFTER_MERGE_GH_BIN: fakeGhOther },
    )
    assert.equal(existsSync(stateFile), false)

    // 別ブランチの PR は予約しない
    runHook(
      {
        hookEventName: 'PostToolUse',
        conversationId: 'c2',
        artifactDirectoryPath: artifactDir,
        cwd: wtDir,
        toolCall: { name: 'run_command', args: { CommandLine: 'gh pr merge 10 --merge' } },
      },
      { NT_AFTER_MERGE_GH_BIN: fakeGhOther },
    )
    assert.equal(existsSync(stateFile), false)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
