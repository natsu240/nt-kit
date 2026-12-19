// version-upgrade-notify の事前チェック・start・finish が、新着の判定・記録の進め方・持ち主への通知の積み方を正しく行うことを、ネットワークに出ずに検証する。

import assert from 'node:assert/strict'
import { renameSync, rmSync, writeFileSync } from 'node:fs'
import test from 'node:test'
import { TEMPLATES, TestHome } from './lib/home.ts'

const DIR = `${TEMPLATES}/version-upgrade-notify`
const STATE = '.claude/state/version-upgrade-notify/state.json'
const SUMMARY = '.claude/state/version-upgrade-notify/summary.md'
const QUEUE = '.claude/state/owner-notify/queue'

test('新着の判定・記録の進め方・通知の積み方', () => {
  const home = new TestHome()
  // CHANGELOG の取得には FAKE_VERSION の見出しを返す偽の curl を置く。
  home.fake('curl', `printf '## %s\\n\\n- something\\n' "$FAKE_VERSION"`)
  const script = home.install(`${DIR}/version-upgrade-notify.ts`)
  home.install(`${DIR}/version-upgrade-notify-prompt.md`)
  let version = '2.1.300'
  const run = (...args: string[]) => home.node(script, args, { env: { FAKE_VERSION: version } })
  const state = (key: string) => String(home.json(STATE)[key] ?? '')

  assert.equal(run('precheck').status, 0, '記録が無ければ事前チェックは通す')
  let prompt = run('start').stdout
  assert.ok(prompt.includes('なし（初回セットアップ）') && prompt.includes('2.1.300'), 'start は初回の目印と最新版を指示文に埋める')
  assert.ok(prompt.includes(`${home.scripts}/version-upgrade-notify.ts finish ok`), 'start は終わりのコマンドのパスを指示文に埋める')
  assert.ok(prompt.includes('本人の好み: `（なし）`'), '好みのファイルが無ければ start は「（なし）」を埋める')
  assert.ok(prompt.includes('`対象の変更なし` の1行だけを書け'), 'start は書く行が無い回に空のファイルにしないよう指示する')
  assert.equal(run('precheck').status, 1, 'start の後で finish の前は事前チェックが飛ばす')

  home.write(SUMMARY, '## 2.1.300\n\n**新機能**\n- 何か\n')
  run('finish', 'ok')
  assert.equal(state('last_seen_version'), '2.1.300', 'finish ok で記録を進める')
  assert.equal(home.countMatching(QUEUE, /^\*\*Claude Code 2\.1\.300\*\*$/), 1, '太字の見出しを付けて通知に積む')
  assert.equal(home.countMatching(QUEUE, /^https:\/\/github\.com\/anthropics\/claude-code\/blob\/main\/CHANGELOG\.md$/), 1, 'CHANGELOG のリンクを付けて通知に積む')
  assert.equal(run('precheck').status, 1, '記録と同じなら事前チェックは飛ばす')
  const same = run('start')
  assert.equal(same.status, 1, '記録と同じなら start は終了コード1で終わる')
  assert.ok(!same.stdout.includes('summary.md'), '記録と同じなら start は指示文を出さない')
  assert.equal(state('pending_version'), '', '記録と同じなら start は実行中の印を付けない')

  version = '2.1.301'
  const interests = home.write('.claude/scripts/version-upgrade-notify-interests.md', '\n')
  prompt = run('start').stdout
  assert.ok(prompt.includes('本人の好み: `（なし）`'), '好みの写しが空なら start は「（なし）」を埋める')
  writeFileSync(interests, '短い説明\n')
  prompt = run('start').stdout
  assert.ok(prompt.includes(`本人の好み: \`${interests}\``), '好みの写しに中身があれば start はそのパスを埋める')
  run('finish', 'ok')
  assert.equal(state('last_seen_version'), '2.1.300', '要約が無ければ記録を進めない')
  assert.equal(state('consecutive_failures'), '1', '要約が無ければ失敗を数える')

  run('start')
  home.write(SUMMARY, 'x\n')
  const queue = home.at(QUEUE)
  renameSync(queue, `${queue}.bak`)
  writeFileSync(queue, '')
  run('finish', 'ok')
  rmSync(queue)
  renameSync(`${queue}.bak`, queue)
  assert.equal(state('last_seen_version'), '2.1.300', '通知に積めなかったら記録を進めない')

  run('start')
  run('finish', 'fail', 'テスト')
  assert.equal(state('consecutive_failures'), '3', '3回続けて失敗を数える')
  assert.equal(run('precheck').status, 1, '3回続けて失敗したら事前チェックは飛ばす')
  assert.equal(state('last_seen_version'), '2.1.301', '諦めたら記録だけ進める')
  assert.equal(home.countMatching('.claude/state/owner-notify/failures', /3回続けて失敗/), 1, '諦めたことは失敗の記録に書く')
  assert.equal(home.countMatching(QUEUE, /3回続けて失敗/), 0, '諦めたことは持ち主に届けない')
  assert.equal(run('finish', 'ok').status, 1, 'start を経ない finish は失敗する')

  version = '2.1.302'
  run('start')
  home.write(STATE, JSON.stringify({ ...home.json(STATE), pending_at_epoch: 0 }))
  run('precheck')
  assert.equal(state('consecutive_failures'), '1', 'finish を呼ばずに期限が切れた回は失敗として数える')
  assert.equal(state('pending_version'), '', '期限が切れた実行中の印は消す')

  version = '2.1.303'
  const before = home.files(QUEUE).length
  run('start')
  home.write(SUMMARY, '対象の変更なし\n')
  run('finish', 'ok')
  assert.equal(home.files(QUEUE).length, before, '対応の要る変更が無い回は通知を積まない')
  assert.equal(state('last_seen_version'), '2.1.303', '対応の要る変更が無い回も記録は進める')
})
