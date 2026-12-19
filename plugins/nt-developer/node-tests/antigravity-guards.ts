import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

delete process.env.GIT_DIR
delete process.env.GIT_WORK_TREE

const PLUGIN = fileURLToPath(new URL('../.antigravity-plugins/nt-guards/', import.meta.url))

/** gh の代わり。自分は FAKE_ME、PR の作成者は FAKE_AUTHOR と答える。 */
function fakeGh() {
  const bin = mkdtempSync(join(tmpdir(), 'nt-guards-bin-'))
  writeFileSync(
    join(bin, 'gh'),
    `#!/bin/sh
case "$*" in
  *"api user"*) echo "$FAKE_ME" ;;
  *"pr view"*"--jq"*) echo "$FAKE_AUTHOR" ;;
  *"pr view"*"reviewDecision"*) echo "{\\"author\\":{\\"login\\":\\"$FAKE_AUTHOR\\"},\\"reviewDecision\\":\\"\${FAKE_REVIEW_DECISION:-REVIEW_REQUIRED}\\",\\"reviewRequests\\":\${FAKE_REVIEW_REQUESTS:-[]},\\"latestReviews\\":\${FAKE_LATEST_REVIEWS:-[]},\\"reviews\\":[]}" ;;
  *"pr view"*) echo "{\\"number\\":5,\\"author\\":{\\"login\\":\\"$FAKE_AUTHOR\\"}}" ;;
  *) exit 1 ;;
esac
`,
  )
  chmodSync(join(bin, 'gh'), 0o755)

  return bin
}

const BIN = fakeGh()

/** origin が github.com/me/repo の、コミットが1つあるリポジトリ。 */
function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'nt-guards-repo-'))
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' })
  git('init', '-q')
  git('remote', 'add', 'origin', 'https://github.com/me/repo.git')
  writeFileSync(join(dir, 'a.txt'), 'a\n')
  git('add', 'a.txt')
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'init')

  return dir
}

/** hook に1回の入力を流した答え。 */
function hook(input, env = {}) {
  const r = spawnSync('node', ['./scripts/hook.ts'], {
    cwd: PLUGIN,
    input: JSON.stringify(input),
    env: { ...process.env, PATH: `${BIN}:${process.env.PATH}`, FAKE_ME: 'me', FAKE_AUTHOR: 'me', ...env },
    encoding: 'utf8',
  })
  assert.equal(r.status, 0, r.stderr)

  return JSON.parse(r.stdout)
}

function run(command, cwd, extra = {}, env = {}) {
  return hook({ hookEventName: 'PreToolUse', cwd, toolCall: { name: 'run_command', args: { CommandLine: command, Cwd: cwd } }, ...extra }, env)
}

const denied = out => out.decision === 'deny'

test('ふつうのコマンドは通す', () => {
  assert.deepEqual(run('ls -la', repo()), {})
})

test('.env・秘密鍵の git add は止め、追跡済みのファイルは止めない', () => {
  const dir = repo()
  writeFileSync(join(dir, '.env'), 'X=1\n')
  writeFileSync(join(dir, 'id_rsa'), 'k\n')
  assert.ok(denied(run('git add .env', dir)))
  assert.ok(denied(run('git add id_rsa', dir)))
  assert.deepEqual(run('git add a.txt', dir), {})
})

test('profile の無い aws と default は止め、本番の変更系は止めない', () => {
  const dir = repo()
  assert.ok(denied(run('aws s3 ls', dir)))
  assert.ok(denied(run('aws --profile default s3 ls', dir)))
  assert.deepEqual(run('aws --profile x-prd ec2 terminate-instances --instance-ids i-1', dir), {})
})

test('番号の無い・squash / rebase の gh pr merge は止める', () => {
  const dir = repo()
  assert.ok(denied(run('gh pr merge --merge', dir)))
  assert.ok(denied(run('gh pr merge 5 --squash', dir)))
  assert.ok(denied(run('gh pr merge 5 --rebase', dir)))
  assert.deepEqual(run('gh pr merge 5 --merge', dir), {})
})

test('他人の PR のマージは止める', () => {
  assert.ok(denied(run('gh pr merge 5 --merge', repo(), {}, { FAKE_AUTHOR: 'someone' })))
})

test('claude.local.json の merge.admin が true で Approve 必須ルールだけなら gh pr merge に --admin を自動補完する', () => {
  const dir = repo()
  writeFileSync(join(dir, 'claude.local.json'), JSON.stringify({ merge: { admin: true } }))

  assert.deepEqual(run('gh pr merge 5 --merge --delete-branch', dir), {
    decision: 'allow',
    overwrite: { CommandLine: 'gh pr merge 5 --admin --merge --delete-branch' },
  })
  assert.deepEqual(run('git status && gh pr merge 5 --merge --delete-branch', dir), {
    decision: 'allow',
    overwrite: { CommandLine: 'git status && gh pr merge 5 --admin --merge --delete-branch' },
  })
  // 既に --admin が付いていれば書き換えない
  assert.deepEqual(run('gh pr merge 5 --merge --delete-branch --admin', dir), {})
  // 別リポジトリ指定（-R）には付けない
  assert.deepEqual(run('gh pr merge 5 -R other/repo --merge', dir), {})
  // reviewer 依頼が付いていれば --admin を付けない
  assert.deepEqual(run('gh pr merge 5 --merge --delete-branch', dir, {}, { FAKE_REVIEW_REQUESTS: '[{"login":"reviewer-a"}]' }), {})
  // 他人のレビューが付いていれば --admin を付けない
  assert.deepEqual(
    run('gh pr merge 5 --merge --delete-branch', dir, {}, { FAKE_LATEST_REVIEWS: '[{"author":{"login":"reviewer-a"},"state":"CHANGES_REQUESTED"}]' }),
    {},
  )
  // 承認済み（APPROVED）なら --admin を付けない
  assert.deepEqual(run('gh pr merge 5 --merge --delete-branch', dir, {}, { FAKE_REVIEW_DECISION: 'APPROVED' }), {})
})

test('claude.local.json に merge.admin が無いリポジトリでは gh pr merge に --admin を付けない', () => {
  const dir = repo()
  assert.deepEqual(run('gh pr merge 5 --merge --delete-branch', dir), {})
})

test('追跡中のファイルに変更があるときの git pull は止める', () => {
  const dir = repo()
  assert.deepEqual(run('git pull', dir), {})
  writeFileSync(join(dir, 'a.txt'), 'b\n')
  assert.ok(denied(run('git pull', dir)))
})

test('本文の他リポジトリへの参照と私的なリンクは止める', () => {
  const dir = repo()
  assert.ok(denied(run('gh pr create --title t --body "other/repo#3 を見て"', dir)))
  assert.ok(denied(run('gh issue comment 3 --body "https://github.com/other/repo/pull/3"', dir)))
  assert.ok(denied(run('gh pr comment 5 --body "https://app.slack.com/client/T0123/D0123456 で決めた"', dir)))
  assert.ok(denied(run('gh pr edit 5 --body "https://mail.google.com/mail/u/0/#inbox/abc"', dir)))
  assert.ok(!denied(run('gh pr create --title t --body "#3 を直す"', dir)))
})

test('gh pr create に --assignee / -a が無ければ overwrite で --assignee @me を補う', () => {
  const dir = repo()
  const expectOverwrite = (before, after) => assert.deepEqual(run(before, dir), { decision: 'allow', overwrite: { CommandLine: after } })

  expectOverwrite('gh pr create --title t --body "#3 を直す"', 'gh pr create --assignee @me --title t --body "#3 を直す"')
  expectOverwrite('gh -R me/repo pr create --draft --title t --body b', 'gh -R me/repo pr create --assignee @me --draft --title t --body b')
  expectOverwrite('git push -u origin feat && gh pr create --title t --body b', 'git push -u origin feat && gh pr create --assignee @me --title t --body b')
  expectOverwrite('PR_URL=$(gh pr create --title t --body b)', 'PR_URL=$(gh pr create --assignee @me --title t --body b)')
  expectOverwrite('gh pr create --title "--assignee の話" --body "-a を説明"', 'gh pr create --assignee @me --title "--assignee の話" --body "-a を説明"')
  expectOverwrite("gh pr create --title t -F - <<'EOF'\n--assignee @me\nEOF", "gh pr create --assignee @me --title t -F - <<'EOF'\n--assignee @me\nEOF")
  expectOverwrite(
    'gh pr create --title t --body "$(cat <<\'EOF\'\n本文\nEOF\n)"',
    'gh pr create --assignee @me --title t --body "$(cat <<\'EOF\'\n本文\nEOF\n)"',
  )
})

test('gh pr create に --assignee / -a がある・実行されない文脈・拒否対象には overwrite しない', () => {
  const dir = repo()
  assert.deepEqual(run('gh pr create --assignee @me --title t --body b', dir), {})
  assert.deepEqual(run('gh pr create --assignee=alice --title t --body b', dir), {})
  assert.deepEqual(run('gh pr create -a @me --title t --body b', dir), {})
  assert.deepEqual(run('gh pr create -da @me --title t --body b', dir), {})
  assert.deepEqual(run('gh pr create --title t --body "$(cat <<\'EOF\'\n本文\nEOF\n)" --assignee @me', dir), {})
  assert.deepEqual(run('gh pr create \\\n  --title t \\\n  --assignee @me \\\n  --body b', dir), {})
  assert.deepEqual(run('gh pr create --help', dir), {})
  assert.deepEqual(run('echo "gh pr create --title t"', dir), {})
  assert.deepEqual(run("cat <<'EOF'\ngh pr create --title t\nEOF", dir), {})
  assert.deepEqual(run('# gh pr create --title t', dir), {})
  const blocked = run('gh pr create --title t --body "other/repo#3 を見て"', dir)
  assert.equal(blocked.decision, 'deny')
  assert.equal(blocked.overwrite, undefined)
})

test('ディスクを壊すコマンドは止める', () => {
  const dir = repo()
  assert.ok(denied(run('dd if=/dev/zero of=/dev/disk2', dir)))
  assert.ok(denied(run('diskutil eraseDisk APFS X disk2', dir)))
})

test('素の git worktree add は止める', () => {
  const dir = repo()
  assert.ok(denied(run('git worktree add ../tmp-wt -b feat/x', dir)))
})

test('別のリポジトリへの親を明示しない orca worktree create は、そのリポジトリの本体を親にするよう overwrite する', () => {
  const here = repo()
  const other = repo()
  const root = execFileSync('git', ['-C', other, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()
  const out = run(`orca worktree create --repo path:${other} --name x`, here)
  assert.equal(out.decision, 'allow')
  assert.equal(out.overwrite.CommandLine, `orca worktree create --parent-worktree 'path:${root}' --repo path:${other} --name x`)
  assert.deepEqual(run(`orca worktree create --repo path:${here} --name x`, here), {})
  assert.deepEqual(run(`orca worktree create --repo path:${other} --no-parent --name x`, here), {})
})

test('google-workspace のメール・Chat の送信は止め、Antigravity の send_message は止めない', () => {
  const mcp = (ServerName, ToolName) => hook({ hookEventName: 'PreToolUse', toolCall: { name: 'call_mcp_tool', args: { ServerName, ToolName, Arguments: {} } } })
  assert.ok(denied(mcp('google-workspace', 'send_gmail_message')))
  assert.ok(denied(mcp('google-workspace', 'send_message')))
  assert.ok(denied(hook({ hookEventName: 'PreToolUse', toolCall: { name: 'mcp_google-workspace_send_gmail_message', args: {} } })))
  assert.deepEqual(mcp('google-workspace', 'draft_gmail_message'), {})
  assert.deepEqual(hook({ hookEventName: 'PreToolUse', toolCall: { name: 'send_message', args: {} } }), {})
})

test('ツールの出力の秘密を伏せ、秘密が無ければ出力を変えない', () => {
  const post = result => hook({ hookEventName: 'PostToolUse', toolCall: { name: 'run_command', args: {} }, result })
  const token = ['ghp', 'a'.repeat(36)].join('_')
  const out = post(`DB_PASSWORD=hunter2hunter2\n${token}\npostgres://u:pw12345@h/db\n`).overwriteResult
  assert.ok(!out.includes('hunter2') && !out.includes(token) && !out.includes('pw12345'), out)
  assert.ok(out.includes('DB_PASSWORD='), out)
  assert.deepEqual(post('ok\n'), {})
})
