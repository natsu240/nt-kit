// claude を起動する orca automations の事前チェックが、平日 2:00〜7:00 は外部コマンドを1つも呼ばずに飛ばし、それ以外の時刻は先へ進むことを検証する。

import assert from 'node:assert/strict'
import test from 'node:test'
import { jst, TEMPLATES, TestHome } from './lib/home.ts'

// 指定した時刻で事前チェックを動かし、外部コマンドを呼んだか 0 で終わったら go、どちらでもなければ skip を返す。
function runAt(template: string, stamp: string): string {
  const home = new TestHome()
  home.fakeRecorders(['claude', 'gh', 'curl', 'security', 'orca', 'git', 'aws', 'osascript'])
  home.write('target/.git/HEAD', '')
  const script = home.install(`${TEMPLATES}/${template}`)
  const r = home.node(script, ['precheck'], { env: { NT_JOB_NOW: jst(stamp) } })

  return home.calls().length > 0 || r.status === 0 ? 'go' : 'skip'
}

// テンプレート / 平日の日付 / 土曜の日付。
const targets = [
  ['version-upgrade-notify/version-upgrade-notify.ts', '20261009', '20261010'],
  ['orca-release-notify/orca-release-notify.ts', '20261009', '20261010'],
  ['agy-release-notify/agy-release-notify.ts', '20261009', '20261010'],
]

for (const [template, weekday, saturday] of targets) {
  const name = template.split('/')[1]
  test(`${name}: 平日 2:00〜7:00 だけ何も呼ばずに飛ばす`, () => {
    assert.equal(runAt(template, `${weekday}0159`), 'go', '平日 1:59 は先へ進む')
    assert.equal(runAt(template, `${weekday}0200`), 'skip', '平日 2:00 は飛ばす')
    assert.equal(runAt(template, `${weekday}0659`), 'skip', '平日 6:59 は飛ばす')
    assert.equal(runAt(template, `${weekday}0700`), 'go', '平日 7:00 は先へ進む')
    assert.equal(runAt(template, `${saturday}0300`), 'go', '土曜 3:00 は先へ進む')
  })
}
