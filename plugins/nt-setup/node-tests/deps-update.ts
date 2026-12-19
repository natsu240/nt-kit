// deps-update の事前チェック・start・done・stopped・fail が、月1回の絞り込み・アラートの埋め込み・知らせ先の振り分けを正しく行うことを、ネットワークに出ずに検証する。

import assert from 'node:assert/strict'
import { mkdirSync, rmSync } from 'node:fs'
import test from 'node:test'
import { TEMPLATES, TestHome } from './lib/home.ts'

const QUEUE = '.claude/state/owner-notify/queue'

test('月1回の絞り込み・アラートの埋め込み・知らせ先の振り分け', () => {
  const home = new TestHome()
  const repo = home.at('repo')
  mkdirSync(repo)
  const script = home.install(`${TEMPLATES}/deps-update/deps-update.ts`)
  home.install(`${TEMPLATES}/deps-update/deps-update-prompt.md`)
  // リポジトリは o/r で、アラートは FAKE_ALERTS をそのまま返す偽の gh。
  home.fake(
    'gh',
    `case "$1 $2" in
  "repo view") echo o/r ;;
  "api repos/o/r/dependabot/alerts?state=open&per_page=100") [[ -n "\${FAKE_ALERTS:-}" ]] && echo "$FAKE_ALERTS" ;;
esac`,
  )
  const run = (args: string[], env: Record<string, string> = {}) => home.node(script, args, { cwd: repo, env })
  const queued = () => home.files(QUEUE).map(name => home.read(`${QUEUE}/${name}`) ?? '').join('')
  const lines = (text: string) => text.split('\n').filter(Boolean)
  const clearQueue = () => rmSync(home.at(QUEUE), { recursive: true, force: true })

  assert.equal(run(['precheck', repo]).status, 0, 'その月にまだ始めていなければ事前チェックを通す')
  const prompt = run(['start'], { FAKE_ALERTS: '#3 medium runtime npm/minimatch package-lock.json 修正版: 10.0.3' }).stdout
  assert.ok(prompt.includes('`o/r` の依存'), 'start はリポジトリを指示文に埋める')
  assert.ok(prompt.includes('npm/minimatch'), 'start はアラートを指示文に埋める')
  assert.ok(prompt.includes(`${home.scripts}/deps-update.ts done`), 'start は終わりのコマンドを指示文に埋める')
  assert.doesNotMatch(prompt, /__[A-Z]*__/, 'start はプレースホルダーを残さない')
  assert.equal(run(['precheck', repo]).status, 1, '始めた月は事前チェックが飛ばす')

  run(['done', 'https://github.com/o/r/pull/9', '12'])
  assert.deepEqual(lines(queued()), ['o/r の依存を12件上げてデプロイしたよ。', 'https://github.com/o/r/pull/9'], 'マージできたら上げた依存の数と URL だけを持ち主への通知に積む')
  clearQueue()

  run(['stopped', 'https://github.com/o/r/pull/10'])
  assert.deepEqual(lines(queued()), ['o/r の依存の更新は検査で落ちたので止めたよ。', 'https://github.com/o/r/pull/10'], '検査が落ちて止めたら止めたことと URL だけを持ち主への通知に積む')
  clearQueue()

  run(['fail', 'テストが通らない'])
  assert.equal(home.files(QUEUE).length, 0, '作れなかったら持ち主に届けない')
  assert.equal(home.countMatching('.claude/state/owner-notify/failures', /テストが通らない/), 1, '作れなかったら失敗として記録する')
})
