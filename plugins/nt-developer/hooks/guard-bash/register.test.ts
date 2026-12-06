import type { On } from 'claude-code'
import { describe, expect, mock, test, type Engine } from 'claude-code/testing'
import { ran, stubEngine } from '../testing'
import { rewriteBashCommand } from './rewrite'

const HOME = '/home/u'
const SMALL = '/repo/hooks/gate.sh'
const BIG = '/repo/logs/big.jsonl'

/** Bash の実行（stdout に渡した関数の戻り値を出す）と、ファイルの大きさ・環境変数（HOME と env）・作業ディレクトリに答える。 */
function bashEngine(on: On, env: Record<string, string> = {}, stdout: (command: string) => string = () => '') {
  stubEngine(on)
  const sizes: Record<string, number> = { [SMALL]: 12_000, [BIG]: 500_000 }
  on('env.get', ($, e) => ({ value: e.name === 'HOME' ? HOME : env[e.name] }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('agent.list', () => ({ value: [] }))
  on('fs.stat', ($, e) => {
    const size = sizes[e.path]
    return size === undefined ? { deny: 'ENOENT' } : { value: { kind: 'file', size, mtimeMs: 0, isLink: false } }
  })
  on('tool.call', ($, e) => {
    const out = stdout(String((e as { command?: unknown }).command ?? ''))
    return { result: { stdout: out, stderr: '', interrupted: false }, ...(out.includes('"ok":false') ? { isError: true } : {}) } as never
  })
}

async function denial($: Engine, command: string, extra: Record<string, unknown> = {}): Promise<string | undefined> {
  const result = await $.tool.call({ tool: 'Bash', command, ...extra } as never)
  return result.deny
}

/** 期待どおり止める・止めないかを、ケースごとに確かめる。 */
function cases(title: string, expected: 'deny' | 'pass', commands: readonly string[]) {
  test(title, async ($, on) => {
    bashEngine(on)
    for (const command of commands) {
      // git commit・gh pr create を例に使うので、skill 1回で1コマンドの検査は先に通しておく。
      for (const skill of ['implement', 'commit', 'pr']) await $.tool.call({ tool: 'Skill', skill } as never)
      const reason = await denial($, command)
      expect([command, reason !== undefined]).toEqual([command, expected === 'deny'])
    }
  })
}

describe('aws の profile', () => {
  cases('profile 無し・default・本番への変更は止める', 'deny', [
    'aws --profile acme-corp-prd ecs update-service --cluster c --service s',
    'aws s3 cp ./a.txt s3://bucket/ --profile sample-app-prd',
    'aws --profile=acme-corp-prd ssm put-parameter --name n --value v',
    'AWS_PROFILE=acme-corp-prd aws ecs update-service --cluster c --service s',
    'aws --profile "acme-corp-prd" ecs update-service --cluster c',
    'aws --profile acme-corp-prd logs tail /ecs/x && aws --profile acme-corp-dev ecs update-service --cluster c',
    'aws --profile default s3 ls',
    'aws s3 ls',
    'aws logs filter-log-events --log-group-name /ecs/x --filter-pattern "--profile x"',
    'P=acme-corp-prd; aws --profile "$P" ecs update-service --cluster c --service s',
    'aws --profile acme-corp-prd cloudformation detect-stack-set-drift --stack-set-name s',
    "for r in ap-northeast-1 us-east-1; do aws logs describe-log-groups --region $r --query 'logGroups[].logGroupName' --output text; done",
    'if true; then aws s3 ls; else aws s3 ls; fi',
    'aws configure list-profiles; aws logs describe-log-groups',
    'time aws s3 ls',
    'if aws s3 ls; then echo ok; fi',
    'while aws sqs receive-message --queue-url q; do :; done',
    'until aws s3 ls; do sleep 1; done',
    'for r in a b; do AWS_REGION=$r aws logs describe-log-groups; done',
    'for r in a b; do /opt/homebrew/bin/aws logs describe-log-groups; done',
  ])
  cases('本番の読み取り・本番以外・対象外は止めない', 'pass', [
    'aws --profile acme-corp-prd logs filter-log-events --log-group-name /ecs/x --filter-pattern ERROR',
    'aws --profile acme-corp-prd secretsmanager get-secret-value --secret-id s',
    'aws --profile acme-corp-prd --region ap-northeast-1 ecs list-clusters',
    'aws sso login --profile acme-corp-prd',
    'aws --profile acme-corp-prd s3 cp s3://bucket/key ./key',
    'aws --profile acme-corp-prd s3 presign s3://bucket/key',
    'aws --profile acme-corp-prd cloudformation detect-stack-drift --stack-name s',
    'aws --profile acme-corp-prd cloudformation detect-stack-resource-drift --stack-name s --logical-resource-id r',
    'AWS_PROFILE="acme-corp-dev" aws s3 ls',
    'aws --profile acme-corp-dev ecs update-service --cluster c --service s',
    'aws --version',
    "git commit -m 'aws の設定を修正した'",
    'P=acme-corp-dev; aws --profile $P ecs update-service --cluster c --service s',
    'P=acme-corp-prd; aws --profile ${P} ecs list-clusters',
    'for r in ap-northeast-1 us-east-1; do aws --profile acme-corp-dev logs describe-log-groups --region $r; done',
    'aws configure list-profiles',
    'echo done aws s3 ls',
  ])
})

describe('変数だけで組んだ削除パス', () => {
  cases('止める', 'deny', ['rm -f "$DIR/file.txt"', 'rm $FILE', 'rm -rf "${TARGET}/sub"', 'unlink "$LOGFILE"', 'rm -f "${DIR:-/tmp}/x"'])
  cases('止めない', 'pass', [
    'rm -f /Users/foo/x.log',
    'rm -f "$HOME/tmp/x"',
    'rm -f "${TMPDIR:-/tmp}/x"',
    'ls -la $DIR',
    'echo "rm -f $VAR"',
    'rm -f /abs/path && echo $VAR',
  ])
})

describe('shell -c の本文での削除', () => {
  cases('止める', 'deny', [
    "bash -c 'rm -rf /tmp/x'",
    'sh -c "cd /a && rm b"',
    "zsh -lc 'ls; rm x'",
    "ls && bash -c 'unlink /tmp/a'",
    "/bin/bash -c 'set -e; rm -f /tmp/a'",
    "bash --noprofile -c 'rm -rf /tmp/x'",
    "bash -O extglob -c 'rm -rf /tmp/x'",
    "zsh -o SH_FILE_EXPANSION -c 'rm -rf /tmp/x'",
  ])
  cases('止めない', 'pass', [
    'rm -rf /tmp/x',
    "bash -c 'ls /tmp'",
    "bash -c 'echo rm'",
    `grep "bash -c 'rm x'" README.md`,
    'bash script.sh',
    "gh pr create --title x --body \"bash -c 'rm x' を止める\"",
    "bash -c 'ls'; grep -F x <<'EOF'\nbash -c 'rm /tmp/x'\nEOF",
  ])
})

describe('~/.claude/projects/ への書き込み', () => {
  cases('クォートで囲んだ書き込み先も止める', 'deny', [`echo x > "${HOME}/.claude/projects/x/a.md"`, `cp a "${HOME}/.claude/projects/x/"`])
  cases('読むだけ・文字列に書いただけは止めない', 'pass', [`ls "${HOME}/.claude/projects/x"`, `cp "${HOME}/.claude/projects/x/a.jsonl" /private/tmp/claude-501/proj/s1/scratchpad/a`])
})

describe('バックアップファイル', () => {
  cases('作るものは止める', 'deny', ['cp src/a.php src/a.php.bak', 'sed -i.bak s/a/b/ x.txt'])
  cases('文字列の中・消す・読むだけは止めない', 'pass', ["git commit -m 'cp a a.bak をやめた'", 'rm -f a.bak', 'ls *.orig'])
})

describe('背景実行のポーリング', () => {
  test('sleep で他の作業の完了を待つ背景実行だけ止める', async ($, on) => {
    bashEngine(on)
    expect(await denial($, 'while pgrep -x iTerm2 >/dev/null; do sleep 5; done', { run_in_background: true })).toContain('ポーリング')
    expect(await denial($, 'until [ -s tasks/a.output ]; do sleep 3; done', { run_in_background: true })).toBeDefined()
    expect(await denial($, 'while pgrep -x iTerm2 >/dev/null; do sleep 5; done')).toBeUndefined()
    expect(await denial($, 'gh pr checks 273 --watch', { run_in_background: true })).toBeUndefined()
    expect(await denial($, 'pgrep -x Docker', { run_in_background: true })).toBeUndefined()
  })
})

describe('cd', () => {
  cases('呼び出し元へ持ち越される cd は止める', 'deny', ['cd /x', 'cd /x && git status', 'ls; cd /tmp', 'cd && ls', '(ls) && cd /tmp', '{ cd /tmp; ls; }'])
  cases('サブシェル・文字列・別コマンドは止めない', 'pass', [
    '(cd /x && git status)',
    'root=$(cd /x && pwd)',
    'cat <<EOF\ncd /tmp\nEOF',
    'cdk deploy MyStack',
    'echo "cd /tmp してはいけない"',
    'find . -name cd',
    'git -C /x status',
  ])
})

describe('危ないコマンド', () => {
  cases('書き込み・展開・PR の ref からのブランチ作成・claude の子プロセス・ディスク破壊は止める', 'deny', [
    'cat > /Users/foo/note.md <<EOF\n本文\nEOF',
    'tee > /Users/foo/note.md <<EOF\n本文\nEOF',
    'git checkout develop -- src/foo.php',
    'git -C /x checkout develop -- src/foo.php',
    'git checkout -p develop -- src/foo.php',
    'git restore --source origin/main src/foo.php',
    'git fetch origin pull/425/head:pr425-tmp',
    'git -C /x fetch origin +refs/pull/1/head:refs/heads/tmp',
    'git fetch origin pull/1/merge:x && git show x:a.ts',
    'mkfs.ext4 /dev/sdb1',
    'dd if=x.img of=/dev/disk2 bs=1m',
    'diskutil eraseDisk APFS X disk2',
    'cat x.img > /dev/disk2',
    "claude -p 'hello'",
    'claude remote-control',
    "claude -p --debug '/goal 完了条件'",
  ])
  cases('文字列として現れただけ・許したもの・/tmp への書き込み・長いインラインスクリプトは止めない', 'pass', [
    'echo hello > /tmp/scratch.txt',
    'ls -la >> /tmp/out.log',
    'echo hi > /private/tmp/claude-501/proj/s1/note.md',
    'python3 -c "import json, sys, os, re, collections; print(json.dumps(collections.Counter(sys.argv)))"',
    'echo hello > ./tmp/scratch.txt',
    'gh issue view 1 > /private/tmp/claude-501/proj/s1/scratchpad/x.md',
    'git checkout --theirs -- src/foo.php',
    'git checkout -p -- src/foo.php',
    'git checkout HEAD~1 -- src/foo.php',
    'git fetch origin pull/425/head',
    'git fetch origin pull/425/head && git show FETCH_HEAD:src/a.ts',
    'git fetch origin main:main',
    "gh pr create --title x --body 'git fetch origin pull/1/head:tmp は止める'",
    "gh pr create --title x --body 'git checkout main -- docs/plan.md は素通しします'",
    "gh pr create --title x --body 'cat > file.txt <<EOF の形は禁止です'",
    "grep -rl 'mkfs' plugins/",
    "gh issue edit 1 --body-file - <<'EOF'\ndd of=/dev/disk2 は止める\nEOF",
    'claude plugin tag --push plugins/nt-developer',
    "claude -p '/goal 完了条件'",
  ])
})

describe('小さいファイルの部分読み', () => {
  cases('内容の行を取り出す形は止める', 'deny', [`grep -n foo ${SMALL}`, `grep foo ${SMALL}`, `head -20 ${SMALL}`, `sed -n '1,20p' ${SMALL}`, `head -l ${SMALL}`, 'grep -n foo hooks/gate.sh'])
  cases('どこにあるかを返す形・大きいファイル・パイプの後段は止めない', 'pass', [
    `grep -l foo ${SMALL}`,
    `grep -c foo ${SMALL}`,
    `grep -rl foo ${SMALL}`,
    `grep -n foo ${BIG}`,
    `bash ${SMALL} | tail -8`,
    "gh issue create --title 'パイプ後段の tail を直す' --body x",
  ])

  test('同じループで Read 済みなら「読み直すな」の文言になる', async ($, on) => {
    bashEngine(on)
    await $.tool.call({ tool: 'Read', file_path: SMALL })
    expect(await denial($, `grep -n foo ${SMALL}`)).toContain('Read 済みだ')
    expect(await denial($, `grep -n foo ${SMALL}`, { agentId: 'a1' })).toContain('Read ツールで全文読め')
  })
})

const json = (result: unknown) => ran(JSON.stringify({ ok: true, result }))

/** bashEngine に、browser_open が叩く orca と、Bash で実行した orca の出力（stdout に渡した関数の戻り値）を足す。 */
function orcaEngine(on: On, stdout: (command: string) => string = () => '{"ok":true}', env: Record<string, string> = {}) {
  mock.clock(on)
  bashEngine(on, env, stdout)
  on('process.run', ($, e) => {
    const sub = e.argv.slice(1, 4).join(' ')
    if (sub.startsWith('tab profile create')) return json({ profile: { id: 'f1' } })
    if (sub.startsWith('tab create')) return json({ browserPageId: 'p1' })
    if (e.argv[0] !== 'orca') return ran('', 1)
    if (e.argv[1] === 'eval') return json({ result: '[393,852]' })
    return json({})
  })
}

async function openOwnTab($: Engine, extra: Record<string, unknown> = {}): Promise<void> {
  await $.tool.call({ tool: 'Skill', skill: 'browser-operation', ...extra } as never)
  await $.tool.call({ tool: 'mcp__nt-developer__browser_open', url: 'https://x', ...extra } as never)
}

describe('orca のブラウザ操作', () => {
  test('--json の無い orca のブラウザ操作コマンドには、サブコマンドの直後に --json を付ける', () => {
    expect(rewriteBashCommand('orca snapshot --page p1 && orca click --element @e1 --page p1 | jq .').command).toBe('orca snapshot --json --page p1 && orca click --json --element @e1 --page p1 | jq .')
    expect(rewriteBashCommand('orca snapshot --page p1 2>&1 | head').command).toBe('orca snapshot --json --page p1 2>&1 | head')
    expect(rewriteBashCommand('orca eval --expression x --page p1 >/dev/null 2>&1').command).toBe('orca eval --json --expression x --page p1 >/dev/null 2>&1')
    for (const command of ['orca snapshot --page p1 --json', 'orca click --help', 'orca worktree list', "echo 'orca snapshot'", 'orca goto --url https://orca.dev --page p1 --json']) {
      expect(rewriteBashCommand(command).command).toBe(command)
    }
  })

  test('--page が無い・自分の開いていないタブ・exec の tab・sleep は止める', async ($, on) => {
    orcaEngine(on)
    await openOwnTab($)
    for (const command of [
      'orca snapshot --json',
      'orca click --element @e1 --page p9 --json',
      'orca tab switch --index 1 --json',
      'orca exec --command "tab list" --page p1 --json',
      'orca tab create --url https://x --json',
      'orca click --element @e1 --page p1 --json; sleep 2; orca snapshot --page p1 --json',
    ]) {
      expect([command, (await denial($, command)) !== undefined]).toEqual([command, true])
    }
  })

  test('自分のタブの操作・--page を取らないコマンド・help は止めない', async ($, on) => {
    orcaEngine(on)
    await openOwnTab($)
    for (const command of [
      'orca snapshot --page p1 --json',
      'orca exec --command "help" --page p1 --json',
      'orca tab list --json',
      'orca tab switch --page p1 --json',
      'orca click --help',
      'sleep 1 && echo orca',
    ]) {
      expect([command, await denial($, command)]).toEqual([command, undefined])
    }
  })

  test('サブエージェントはメインが開いたタブを操作できない', async ($, on) => {
    orcaEngine(on)
    await openOwnTab($)
    expect(await denial($, 'orca snapshot --page p1 --json', { agentId: 'a1' })).toContain('自分が browser_open で開いたタブではない')
  })

  test('同じコマンドが2回続けて失敗したら3回目を止め、成功すれば数え直す', async ($, on) => {
    let fails = true
    orcaEngine(on, command => (command.includes('click') && fails ? '{"ok":false}' : '{"ok":true}'))
    await openOwnTab($)
    const click = 'orca click --element @e5 --page p1 --json'
    expect(await denial($, click)).toBeUndefined()
    expect(await denial($, 'orca snapshot --page p1 --json')).toBeUndefined()
    expect(await denial($, click)).toBeUndefined()
    expect(await denial($, click)).toContain('2 回続けて失敗した')
    expect(await denial($, 'orca click --element @e6 --page p1 --json')).toBeUndefined()
    fails = false
    expect(await denial($, 'orca click --element @e6 --page p1 --json')).toBeUndefined()
    expect(await denial($, 'orca click --element @e6 --page p1 --json')).toBeUndefined()
  })

  test('成功し続ける同じコマンド（ページ送り）は止めない', async ($, on) => {
    orcaEngine(on)
    await openOwnTab($)
    for (let i = 0; i < 4; i++) expect(await denial($, 'orca click --element @e5 --page p1 --json')).toBeUndefined()
  })

  test('orca viewport で変えたサイズを、スクリーンショットの前に測るサイズにする', async ($, on) => {
    orcaEngine(on)
    await openOwnTab($)
    const shoot = async () => String((await $.tool.call({ tool: 'mcp__nt-developer__browser_screenshot', page: 'p1', path: '/s/a.png' } as never)).result)
    expect(await shoot()).toContain('固定したサイズ [1920,1080] と違う')
    await denial($, 'orca viewport --width 393 --height 852 --page p1 --json')
    expect(await shoot()).not.toContain('🚫')
  })

  test('無人実行では --page とタブの持ち主を確かめない', async ($, on) => {
    orcaEngine(on, undefined, { NT_UNATTENDED: '1' })
    expect(await denial($, 'orca snapshot --page other --json')).toBeUndefined()
  })
})

describe('skill の起動を求めるコマンド', () => {
  test('agent-browser は skill を起動していても止める', async ($, on) => {
    bashEngine(on)
    await $.tool.call({ tool: 'Skill', skill: 'browser-operation' })
    for (const command of ['agent-browser open https://x', 'echo a && agent-browser snapshot -i', 'X=1 agent-browser open https://x']) {
      expect([command, (await denial($, command))?.includes('agent-browser')]).toEqual([command, true])
    }
  })

  test('orca のブラウザ操作と同梱スクリプトは browser-operation か artifact の起動後だけ通す', async ($, on) => {
    bashEngine(on)
    await $.tool.call({ tool: 'Skill', skill: 'implement' } as never)
    const gated = ['orca goto --url https://x --json', 'cat x.js | orca eval --expression 1 --json', 'echo a\norca tab list --json']
    for (const command of gated) expect([command, (await denial($, command)) !== undefined]).toEqual([command, true])
    for (const command of ['orca terminal create --title x', 'orca worktree list --json', "grep 'orca goto' README.md", 'brew uninstall agent-browser', 'cat /p/skills/browser-operation/scripts/a.sh', 'echo orcagoto']) {
      expect([command, await denial($, command)]).toEqual([command, undefined])
    }
    const skillGate = async (command: string, extra: Record<string, unknown> = {}) => (await denial($, command, extra))?.includes('browser-operation skill') === true
    expect(await skillGate('orca goto --url https://x', { agentId: 'a1' })).toBe(false)
    await $.tool.call({ tool: 'Skill', skill: 'nt-developer:artifact' })
    for (const command of gated) expect([command, await skillGate(command)]).toEqual([command, false])
  })

  test('OTel の Elasticsearch への集計は otel-analysis の起動後だけ通す', async ($, on) => {
    bashEngine(on)
    expect(await denial($, 'curl -s "http://localhost:9200/logs-generic.otel-default/_search"')).toContain('otel-analysis')
    expect(await denial($, 'curl -s http://127.0.0.1:9200/_count')).toBeDefined()
    expect(await denial($, 'curl -s http://localhost:9200/mansions/_search')).toBeUndefined()
    expect(await denial($, 'grep -rl localhost:9200/_cat ~/.claude/settings.json')).toBeUndefined()
    expect(await denial($, 'curl -s http://localhost:9200/_count', { agentId: 'a1' })).toBeUndefined()
    await $.tool.call({ tool: 'Skill', skill: 'otel-analysis' })
    expect(await denial($, 'curl -s http://localhost:9200/_count')).toBeUndefined()
  })
})

describe('date の TZ', () => {
  test('TZ を付けずに実行する date に TZ=Asia/Tokyo を付ける', () => {
    expect(rewriteBashCommand('date').command).toBe('TZ=Asia/Tokyo date')
    expect(rewriteBashCommand('date "+%Y-%m-%d %H:%M"').command).toBe('TZ=Asia/Tokyo date "+%Y-%m-%d %H:%M"')
    expect(rewriteBashCommand('ls && date +%s').command).toBe('ls && TZ=Asia/Tokyo date +%s')
    expect(rewriteBashCommand('echo $(date +%F)').command).toBe('echo $(TZ=Asia/Tokyo date +%F)')
    expect(rewriteBashCommand('LC_ALL=C date +%F').command).toBe('LC_ALL=C TZ=Asia/Tokyo date +%F')
    expect(rewriteBashCommand("cat > a.md <<'EOF'\nx\nEOF\ndate").command).toBe("cat > a.md <<'EOF'\nx\nEOF\nTZ=Asia/Tokyo date")
  })

  test('TZ 付き・UTC 指定・文字列とヒアドキュメントの中・別のコマンドは書き換えない', () => {
    for (const command of [
      'TZ=Asia/Tokyo date',
      'TZ=UTC date',
      'LC_ALL=C TZ=UTC date',
      'date -u',
      'date --utc +%F',
      "echo 'date'",
      "cat > /tmp/a.md <<'EOF'\ndate は JST で出す\nEOF",
      'git log --date=iso',
      'dates',
      'gdate',
    ]) {
      expect(rewriteBashCommand(command)).toEqual({ command, fixes: [] })
    }
  })
})

describe('画面操作', () => {
  test('アプリを名指しした System Events のキー入力は、スクリーンショットを撮らない orca computer に置き換える', () => {
    expect(rewriteBashCommand(`osascript -e 'tell application "System Events" to tell process "Safari" to keystroke "hello"'`).command).toBe(
      "orca computer type-text --app 'Safari' --text 'hello' --json --no-screenshot",
    )
    expect(rewriteBashCommand(`osascript -e 'tell application "System Events" to tell process "Finder" to key code 36'`).command).toBe(
      "orca computer press-key --app 'Finder' --key Return --json --no-screenshot",
    )
    expect(rewriteBashCommand(`osascript -e 'tell application "System Events" to tell process "Safari" to keystroke "t" using {command down, shift down}'`).command).toBe(
      "orca computer hotkey --app 'Safari' --key 'Command+Shift+T' --json --no-screenshot",
    )
  })

  test('単独の orca computer の操作にだけ --no-screenshot を付ける', () => {
    expect(rewriteBashCommand("orca computer click --app 'Slack' --element-index 3").command).toBe("orca computer click --app 'Slack' --element-index 3 --no-screenshot")
    for (const command of [
      'orca computer click --app Slack --x 1 --y 2 --no-screenshot',
      'orca computer get-app-state --app Slack',
      'orca computer list-apps',
      'orca computer click --help',
      'orca computer click --app Slack --element-index 3 | head',
      'orca computer click --app Slack --element-index 1 # 戻る',
    ]) {
      expect(rewriteBashCommand(command)).toEqual({ command, fixes: [] })
    }
  })

  test('単独の get-app-state は操作できる要素だけに絞り、パイプ付き・他のサブコマンドは絞らない', async ($, on) => {
    const tree = 'Slack (pid 1, x)\n  Visible elements: 3\n\nApp=x (pid 1)\n\n0 標準ウインドウ Slack\n\t1 ボタン 戻る\n\t2 テキスト, Value: 届いた文'
    bashEngine(on, {}, () => tree)
    const stdout = async (command: string) => ((await $.tool.call({ tool: 'Bash', command } as never)).result as { stdout: string }).stdout
    const trimmed = await stdout('orca computer get-app-state --app Slack --no-screenshot 2>&1')
    expect(trimmed).toContain('1 ボタン 戻る')
    expect(trimmed).not.toContain('届いた文')
    expect(trimmed).toContain('computer_state')
    for (const command of ['orca computer get-app-state --app Slack | wc -c', 'orca computer list-windows --app Slack', 'orca computer get-app-state --app Slack 2>/dev/null', 'orca computer get-app-state --help']) {
      expect([command, await stdout(command)]).toEqual([command, tree])
    }
  })

  test('失敗した get-app-state は絞らない', async ($, on) => {
    const failed = '{"ok":false,"error":{"message":"app not found"}}'
    bashEngine(on, {}, () => failed)
    const result = await $.tool.call({ tool: 'Bash', command: 'orca computer get-app-state --app X' } as never)
    expect((result.result as { stdout: string }).stdout).toBe(failed)
  })

  test('--json の get-app-state は treeText だけを絞り、全部を見る手段を添える', async ($, on) => {
    bashEngine(on, {}, () => JSON.stringify({ ok: true, result: { snapshot: { treeText: '0 window X\n\t1 ボタン 戻る\n\t2 テキスト, Value: 届いた文' } } }))
    const result = await $.tool.call({ tool: 'Bash', command: 'orca computer get-app-state --app X --json' } as never)
    const treeText: string = JSON.parse((result.result as { stdout: string }).stdout).result.snapshot.treeText
    expect(treeText.split('\n')).toEqual([expect.stringContaining('computer_state'), '1 ボタン 戻る'])
  })

  describe('ファイルに保存された大きい get-app-state', () => {
    const SAVED = '/home/u/.claude/projects/p/s1/tool-results/a.txt'
    const full = '0 標準ウインドウ Slack\n\t1 ボタン 戻る\n\t2 テキスト, Value: 届いた文\n\t3 ボタン 送信'

    /** Bash は途中までの stdout と保存先を返し、保存先の読み書きは files で答える。writable が false なら書き込みを拒む。 */
    function savedEngine(on: On, files: Map<string, string>, writable = true) {
      stubEngine(on)
      on('env.get', ($, e) => ({ value: e.name === 'HOME' ? HOME : undefined }))
      on('session.cwd', () => ({ value: '/repo' }))
      on('fs.stat', () => ({ deny: 'ENOENT' }))
      on('fs.read', ($, e) => (files.has(e.path) ? { value: files.get(e.path) ?? '' } : { deny: 'ENOENT' }))
      on('fs.write', ($, e) => {
        if (!writable) return { deny: 'EACCES' }
        files.set(e.path, e.text)
        return { value: undefined }
      })
      on('tool.call', () => ({ result: { stdout: full.slice(0, 20), stderr: '', interrupted: false, persistedOutputPath: SAVED, persistedOutputSize: full.length } }) as never)
    }

    test('保存先の全文から絞って会話へ全文を返し、保存先も書き直す', async ($, on) => {
      const files = new Map([[SAVED, full]])
      savedEngine(on, files)
      const result = (await $.tool.call({ tool: 'Bash', command: 'orca computer get-app-state --app Slack' } as never)).result as Record<string, unknown>
      expect(result['stdout']).toContain('3 ボタン 送信')
      expect(result['stdout']).not.toContain('届いた文')
      expect(result).not.toHaveProperty('persistedOutputPath')
      expect(result).not.toHaveProperty('persistedOutputSize')
      expect(files.get(SAVED)).toBe(result['stdout'])
    })

    test('保存先が読めなければ受け取った stdout を絞り、保存先は書かず保存先の項目も残す', async ($, on) => {
      const files = new Map<string, string>()
      savedEngine(on, files)
      const result = (await $.tool.call({ tool: 'Bash', command: 'orca computer get-app-state --app Slack' } as never)).result as Record<string, unknown>
      expect(result['stdout']).toContain('操作できる要素だけ')
      expect(result['stdout']).not.toContain('送信')
      expect(result['persistedOutputPath']).toBe(SAVED)
      expect(files.has(SAVED)).toBe(false)
    })

    test('保存先を書き直せなくても絞った全文を返す', async ($, on) => {
      const files = new Map([[SAVED, full]])
      savedEngine(on, files, false)
      const result = (await $.tool.call({ tool: 'Bash', command: 'orca computer get-app-state --app Slack' } as never)).result as { stdout: string }
      expect(result.stdout).toContain('3 ボタン 送信')
      expect(files.get(SAVED)).toBe(full)
    })
  })

  test('操作の --json の出力から画面の情報を落とす', async ($, on) => {
    bashEngine(on, {}, () => JSON.stringify({ ok: true, result: { action: { kind: 'click' }, snapshot: { treeText: '0 x' } } }))
    const result = await $.tool.call({ tool: 'Bash', command: 'orca computer click --app Slack --element-index 1 --json' } as never)
    expect(JSON.parse((result.result as { stdout: string }).stdout)).toEqual({ ok: true, result: { action: { kind: 'click' } } })
  })

  test('置き換えられない画面操作は止め、関係の無い osascript・文字列の中は止めない', async ($, on) => {
    bashEngine(on)
    for (const command of [
      'screencapture -x /tmp/s.png',
      'cliclick c:100,200',
      `osascript -e 'tell application "System Events" to keystroke "a"'`,
      `osascript -e 'tell application "System Events" to tell process "X" to key code 999'`,
    ]) {
      expect([command, (await denial($, command))?.includes('orca computer')]).toEqual([command, true])
    }
    for (const command of [`osascript -e 'display notification "done"'`, "grep -rn 'screencapture' docs", "echo 'cliclick'"]) {
      expect([command, await denial($, command)]).toEqual([command, undefined])
    }
  })
})

describe('git mv の上書き', () => {
  test('git mv の -f・--force と束ねた短いオプションの f を外す', () => {
    expect(rewriteBashCommand('git mv -f a b').command).toBe('git mv a b')
    expect(rewriteBashCommand('git -C /x mv --force a b && git status').command).toBe('git -C /x mv a b && git status')
    expect(rewriteBashCommand('git mv -fv a b').command).toBe('git mv -v a b')
    expect(rewriteBashCommand('git mv -kf a b; ls').command).toBe('git mv -k a b; ls')
    expect(rewriteBashCommand('git mv --forc a b').command).toBe('git mv a b')
    expect(rewriteBashCommand("git mv '-f' a b").command).toBe('git mv a b')
    expect(rewriteBashCommand('git mv -f a b').fixes).toHaveLength(1)
  })

  test('-f を外して失敗したら、-f を付け直さず移動先をユーザーに確かめるよう知らせる', async ($, on) => {
    bashEngine(on, {}, command => (command.startsWith('git mv') ? '"ok":false' : ''))
    await $.tool.call({ tool: 'Skill', skill: 'implement' } as never)
    const result = await $.tool.call({ tool: 'Bash', command: 'git mv -f a b' } as never)
    expect(JSON.stringify(result)).toContain('-f を付け直すな')
  })

  test('-f の無い git mv・-- より後ろ・文字列とヒアドキュメントの中・別のコマンドは書き換えない', () => {
    for (const command of [
      'git mv a b',
      'git mv -v a b',
      'git mv -- -f b',
      'git mv --format a b',
      "echo 'git mv -f a b'",
      "cat > /tmp/a.md <<'EOF'\ngit mv -f a b\nEOF",
      'mv -f a b',
      'git rm -f a',
    ]) {
      expect(rewriteBashCommand(command)).toEqual({ command, fixes: [] })
    }
  })
})

describe('計画の skill が未起動でも通す操作と orca worktree create の --agent', () => {
  /** 起動した skill・直前の発言を決める。 */
  async function session($: Engine, on: On, setup: { skills?: string[]; prompt?: string } = {}) {
    stubEngine(on)
    on('env.get', ($, e) => ({ value: e.name === 'HOME' ? HOME : undefined }))
    on('session.cwd', () => ({ value: '/repo' }))
    on('process.run', () => ran(''))
    on('tool.call', () => ({ result: {} }) as never)
    on('prompt.submit', ($, e) => ({ text: e.text }) as never)
    if (setup.prompt !== undefined) await $.prompt.submit({ text: setup.prompt } as never)
    for (const skill of setup.skills ?? []) await $.tool.call({ tool: 'Skill', skill } as never)
  }

  const ORCA = "orca worktree create --repo path:/r --name x --agent claude --prompt '実装しろ'"

  test('状態を変える操作は、計画の skill が未起動でも計画が特定できなければ止めない', async ($, on) => {
    await session($, on)
    for (const command of [
      'git push -u --force origin x',
      'git reset --hard HEAD~1',
      'npm install lodash',
      'php artisan migrate',
      'npx cdk deploy MyStack',
      'terraform apply -auto-approve',
      'aws --profile x-dev ecs update-service --cluster c --service s',
      'gh workflow run deploy.yml',
      'mysql -u root app -e "UPDATE users SET name = 1"',
      'psql app -c "INSERT INTO t VALUES (1)"',
      'curl -X POST https://api.example.com/x',
      "curl -s https://hooks.example.com -d '{}'",
      'wget --post-data=a=1 https://example.com',
      'gh api repos/o/r/issues -X POST -f title=x',
      'npm config set registry https://x',
      'gh config set editor vim',
      'composer update',
      'npm i lodash',
      'pnpm up',
      'go get x',
      './vendor/bin/sail artisan migrate',
      'sudo terraform apply',
      'env AWS_PROFILE=x aws ecs update-service --cluster c --service s',
      'npx --yes cdk deploy X',
      'mysql prod -e "UPDATE users SET x=1"; mysql test_db -e "SELECT 1"',
    ]) {
      expect([command, await denial($, command)]).toEqual([command, undefined])
    }
  })

  test('読むだけ・手元宛て・test_db は止めない', async ($, on) => {
    await session($, on)
    for (const command of [
      'curl -s https://example.com',
      'curl -sI https://example.com -o /dev/null',
      "curl -s http://localhost:9200/mansions/_search -d '{}'",
      'curl -X POST http://127.0.0.1:3000/x',
      'mysql -u root app -e "SELECT * FROM users"',
      'mysql -u root test_db -e "DELETE FROM users"',
      'mysql app -e "SHOW CREATE TABLE users"',
      'php artisan migrate:status',
      'aws --profile x-dev ecs describe-services --cluster c',
      'cdk diff',
      'terraform plan',
      'npm config get registry',
      'grep -rn "cdk deploy" docs',
    ]) {
      expect([command, await denial($, command)]).toEqual([command, undefined])
    }
  })

  test('--agent 付きの orca worktree create は直前の発言に指示が無く計画の skill も未起動なら止める', async ($, on) => {
    await session($, on, { prompt: 'これ直しといて' })
    expect(await denial($, ORCA)).toContain('--agent')
  })

  test('--agent 付きの orca worktree create は直前の発言にワークツリー・Issue の指示があれば止めない', async ($, on) => {
    await session($, on, { prompt: 'ワークツリー作って #1179 を並行で進めて' })
    expect(await denial($, ORCA)).toBeUndefined()
  })
})

describe('gh の本文の句点', () => {
  test('ヒアドキュメント・クォートした本文の箇条書きの言い切った項目に句点を足す', () => {
    expect(rewriteBashCommand(`gh pr comment 1 --body "$(cat <<'EOF'\n- 直した\n- 確認の件\nEOF\n)"`).command).toBe(`gh pr comment 1 --body "$(cat <<'EOF'\n- 直した。\n- 確認の件\nEOF\n)"`)
    expect(rewriteBashCommand(`gh issue create --title t --body '- 足す\n- 直す'`).command).toBe(`gh issue create --title t --body '- 足す。\n- 直す。'`)
    expect(rewriteBashCommand(`gh pr edit 1 -b "- 足す"`).command).toBe(`gh pr edit 1 -b "- 足す。"`)
    expect(rewriteBashCommand(`gh api repos/o/r/issues/1/comments -f body='- 足す'`).command).toBe(`gh api repos/o/r/issues/1/comments -f body='- 足す。'`)
  })

  test('本文を書かない gh・タイトル・gh 以外は触らない', () => {
    for (const command of [
      `gh pr view 1 --json body`,
      `gh pr edit 1 --title '- 直す' --body-file b.md`,
      `echo '- 直す'`,
      `cat > a.md <<'EOF'\n- 直す\nEOF`,
      `gh issue create --title "$(cat <<'EOF'\n- 直す\nEOF\n)" --body-file b.md`,
      `git commit -m "x" --body '- 直す' && gh pr comment 1 --body-file b.md`,
    ]) {
      expect(rewriteBashCommand(command)).toEqual({ command, fixes: [] })
    }
  })

  test('--body-file のファイルに句点を足して書き戻す', async ($, on) => {
    bashEngine(on)
    const files: Record<string, string> = { '/repo/b.md': '- 直した\n- 確認の件\n' }
    on('fs.read', ($, e) => (e.path in files ? { value: files[e.path] } : { deny: 'ENOENT' }) as never)
    on('fs.write', ($, e) => {
      files[e.path] = e.text
      return { value: undefined }
    })
    await $.tool.call({ tool: 'Skill', skill: 'implement' } as never)
    expect(await denial($, 'gh pr comment 1 --body-file b.md')).toBeUndefined()
    expect(files['/repo/b.md']).toBe('- 直した。\n- 確認の件\n')
  })
})
