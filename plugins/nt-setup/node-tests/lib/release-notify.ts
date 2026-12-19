// orca-release-notify・agy-release-notify の事前チェック・start・finish が、新着の判定・記録の進め方・持ち主への通知の積み方を正しく行うことを、ネットワークに出ずに検証する。

import assert from 'node:assert/strict'
import { renameSync, rmSync, writeFileSync } from 'node:fs'
import { TEMPLATES, TestHome } from './home.ts'

type Target = { name: string; repo: string; title: string; issues: boolean }

const release = (tag: string, at: string, prerelease = false) => ({ tag_name: tag, published_at: at, draft: false, prerelease })

// gh はリリース一覧に FAKE_RELEASES を、各リリースに「notes of <タグ>」を返す。Issue の検索には2件を返して検索語を $HOME/gh-query に残す。
function fakeGh(home: TestHome, repo: string): void {
  const search = {
    items: [
      { repository_url: 'https://api.github.com/repos/stablyai/orca', number: 37646, title: '何かの不具合', user: { login: 'other' }, state: 'open', state_reason: null, closed_at: null, assignees: [{ login: 'dev' }] },
      { repository_url: 'https://api.github.com/repos/anthropics/claude-code', number: 106868, title: '自分だけが書いた', user: { login: 'me' }, state: 'open', state_reason: null, closed_at: null, assignees: [] },
    ],
  }
  const comments = [
    { user: { login: 'dev' }, created_at: '2020-01-01T01:00:00Z', body: '直した' },
    { user: { login: 'me' }, created_at: '2020-01-01T02:00:00Z', body: 'ありがとう' },
  ]
  home.fake(
    'gh',
    `case "$*" in
  "api repos/${repo}/releases/tags/"*)
    [[ -z "\${FAKE_NOTES_FAIL:-}" ]] || exit 1
    echo "notes of \${2##*/}"
    ;;
  "api repos/${repo}/releases"*) printf '%s' "$FAKE_RELEASES" ;;
  "api user"*) echo me ;;
  *search/issues*)
    printf '%s\\n' "$*" >"$HOME/gh-query"
    echo '${JSON.stringify(search)}'
    ;;
  "api repos/stablyai/orca/issues/37646/comments"*)
    printf '%s\\n' "$2" >"$HOME/gh-comments-url"
    echo '${JSON.stringify(comments)}'
    ;;
  "api repos/anthropics/claude-code/issues/106868/comments"*)
    echo '[{"user":{"login":"me"},"created_at":"2020-01-01T02:00:00Z","body":"追記"}]'
    ;;
  *) exit 1 ;;
esac`,
  )
}

export function checkReleaseNotify({ name, repo, title, issues }: Target): void {
  const home = new TestHome()
  fakeGh(home, repo)
  const script = home.install(`${TEMPLATES}/${name}/${name}.ts`)
  home.install(`${TEMPLATES}/${name}/${name}-prompt.md`)
  if (issues) home.write(`.claude/${name}.json`, '{"issue_repos": "stablyai/orca anthropics/claude-code"}\n')
  const stateFile = `.claude/state/${name}/state.json`
  const summary = `.claude/state/${name}/summary.md`
  const input = `.claude/state/${name}/input`
  const queue = '.claude/state/owner-notify/queue'
  let releases = [release('v1.4.262', '2026-11-17T10:00:00Z'), release('v1.4.261', '2026-11-16T10:00:00Z'), release('android-v0.0.67', '2026-11-18T10:00:00Z', true)]
  const run = (args: string[], env: Record<string, string> = {}) => home.node(script, args, { env: { FAKE_RELEASES: JSON.stringify(releases), ...env } })
  const state = (key: string) => String(home.json(stateFile)[key] ?? '')
  const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')

  assert.equal(run(['precheck']).status, 0, '記録が無ければ事前チェックは通す')
  let prompt = run(['start']).stdout
  assert.ok(prompt.includes('- v1.4.262') && !prompt.includes('v1.4.261'), '初回の start は最新の正式リリース1件だけを指示文に埋める')
  assert.ok(!prompt.includes('android-v0.0.67'), 'start はプレリリースを無視する')
  const notes = home.at(`${input}/release-notes.md`)
  assert.ok(home.read(`${input}/release-notes.md`)?.split('\n').includes('notes of v1.4.262') && prompt.includes(notes) && !prompt.includes('notes of'), 'start はリリースノートをファイルに書いて指示文にはパスだけ埋める')
  if (issues) {
    assert.ok(home.read('gh-query')?.includes('involves:me is:issue repo:stablyai/orca repo:anthropics/claude-code is:open'), '初回の start は Open の Issue を探す')
    const lines = (home.read(`${input}/issues.md`) ?? '').split('\n')
    assert.ok(lines.some(l => l.startsWith('## stablyai/orca#37646 何かの不具合')) && lines.includes('- 担当: dev'), 'start は Issue の状態と担当をファイルに書く')
    assert.ok(lines.includes('- 起票: other') && lines.includes('- 起票: 自分'), 'start は Issue の起票者を書き、自分なら「自分」と書く')
    assert.ok(lines.includes('直した') && !lines.some(l => /ありがとう|追記/.test(l)), '初回は最後の他人のコメントだけを載せ、自分のコメントは載せない')
    assert.equal(lines.filter(l => l.startsWith('## anthropics/claude-code#106868')).length, 1, '初回は他人のコメントが無い Open の Issue も今の状態を載せる')
  }

  assert.ok(prompt.includes(`${home.scripts}/${name}.ts finish ok`), 'start は終わりのコマンドのパスを指示文に埋める')
  assert.ok(prompt.includes('本人の好み: `（なし）`'), '好みのファイルが無ければ start は「（なし）」を埋める')
  assert.ok(prompt.includes('`対象の変更なし` の1行だけを書け'), 'start は書く行が無い回に空のファイルにしないよう指示する')
  assert.equal(run(['precheck']).status, 1, 'start の後で finish の前は事前チェックが飛ばす')

  home.write(summary, '## v1.4.262\n\n- 何か\n')
  run(['finish', 'ok'])
  assert.equal(state('last_published_at'), '2026-11-17T10:00:00Z', 'finish ok でリリースの記録を進める')
  if (issues) assert.notEqual(state('last_issue_check_at'), '', 'finish ok で Issue の確認時刻を進める')
  assert.equal(home.countMatching(queue, new RegExp(`^\\*\\*${escaped(title)} v1\\.4\\.262\\*\\*$`)), 1, '太字の見出しを付けて通知に積む')
  assert.equal(home.countMatching(queue, new RegExp(`^https://github\\.com/${escaped(repo)}/releases/tag/v1\\.4\\.262$`)), 1, 'リリースのリンクを付けて通知に積む')
  assert.equal(run(['precheck']).status, 1, '記録と同じなら事前チェックは飛ばす')
  assert.equal(run(['start']).status, 1, '記録と同じなら start は終了コード1で終わる')
  assert.equal(state('pending_tags'), '', '記録と同じなら start は実行中の印を付けない')

  releases = [release('v1.4.264', '2026-11-19T10:00:00Z'), release('v1.4.263', '2026-11-18T10:00:00Z'), release('v1.4.262', '2026-11-17T10:00:00Z')]
  const since = state('last_issue_check_at')
  const interests = home.write(`.claude/scripts/${name}-interests.md`, '\n')
  prompt = run(['start']).stdout
  assert.ok(prompt.includes('本人の好み: `（なし）`'), '好みの写しが空なら start は「（なし）」を埋める')
  writeFileSync(interests, '短い説明\n')
  prompt = run(['start']).stdout
  assert.ok(prompt.includes(`本人の好み: \`${interests}\``), '好みの写しに中身があれば start はそのパスを埋める')
  assert.ok(prompt.includes('- v1.4.263\n- v1.4.264') && !prompt.includes('v1.4.262'), '2回目以降の start は記録より新しいリリースを古い順に全部埋める')
  if (issues) {
    assert.ok(home.read('gh-query')?.includes(`updated:>=${since}`), '2回目以降の start は前回の確認時刻より後に動いた Issue を探す')
    assert.ok(home.read('gh-comments-url')?.includes(`since=${since}`), '2回目以降の start は前回の確認時刻より後のコメントを取る')
    assert.equal(home.read(`${input}/issues.md`)?.replace(/\n$/, ''), '（なし）', '2回目以降は前回の確認時刻より前のコメントしか無い Issue を載せない')
  }

  run(['finish', 'ok'])
  assert.equal(state('last_published_at'), '2026-11-17T10:00:00Z', '要約が無ければ記録を進めない')
  if (issues) assert.equal(state('last_issue_check_at'), since, '要約が無ければ Issue の確認時刻を進めない')
  assert.equal(state('consecutive_failures'), '1', '要約が無ければ失敗を数える')

  run(['start'])
  home.write(summary, 'x\n')
  const queueDir = home.at(queue)
  renameSync(queueDir, `${queueDir}.bak`)
  writeFileSync(queueDir, '')
  run(['finish', 'ok'])
  rmSync(queueDir)
  renameSync(`${queueDir}.bak`, queueDir)
  assert.equal(state('last_published_at'), '2026-11-17T10:00:00Z', '通知に積めなかったら記録を進めない')

  run(['start'])
  run(['finish', 'fail', 'テスト'])
  assert.equal(state('consecutive_failures'), '3', '3回続けて失敗を数える')
  assert.equal(run(['precheck']).status, 1, '3回続けて失敗したら事前チェックは飛ばす')
  assert.equal(state('last_published_at'), '2026-11-19T10:00:00Z', '諦めたら記録だけ進める')
  assert.equal(home.countMatching('.claude/state/owner-notify/failures', /v1\.4\.263・v1\.4\.264 の要約の生成に3回続けて失敗/), 1, '諦めたことは失敗の記録に書く')
  assert.equal(home.countMatching(queue, /要約の生成に/), 0, '諦めたことは持ち主に届けない')
  assert.equal(run(['finish', 'ok']).status, 1, 'start を経ない finish は失敗する')

  releases = [release('v1.4.265', '2026-11-20T10:00:00Z')]
  run(['start'])
  home.write(stateFile, JSON.stringify({ ...home.json(stateFile), pending_at_epoch: 0 }))
  run(['precheck'])
  assert.equal(state('consecutive_failures'), '1', 'finish を呼ばずに期限が切れた回は失敗として数える')
  assert.equal(state('pending_tags'), '', '期限が切れた実行中の印は消す')

  assert.equal(run(['start'], { FAKE_NOTES_FAIL: '1' }).status, 1, 'リリースノートを取れなければ start は終了コード1で終わる')
  assert.equal(state('consecutive_failures'), '2', 'リリースノートを取れなければ失敗を数える')
  assert.equal(state('pending_tags'), '', 'リリースノートを取れなければ実行中の印を付けない')
}
