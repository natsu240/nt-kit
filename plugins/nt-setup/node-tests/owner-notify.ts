// owner-notify の事前チェックと取り出しが、積んだ通知だけを古い順に1回ずつ出すことを検証する。

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import test from 'node:test'
import { promisify } from 'node:util'
import { SATURDAY_NOON, TEMPLATES, TestHome } from './lib/home.ts'

const QUEUE = '.claude/state/owner-notify/queue'

test('積んだ通知だけを古い順に1回ずつ出す', async () => {
  const home = new TestHome()
  const script = home.install(`${TEMPLATES}/owner-notify/owner-notify.ts`)
  const run = (...args: string[]) => home.node(script, args)
  const trimmed = (text: string) => text.replace(/\n+$/, '')

  assert.equal(run('precheck').status, 1, 'キューが無ければ事前チェックは飛ばす')
  home.write(`${QUEUE}/.1-a.md.tmp`, '書きかけ\n')
  assert.equal(run('precheck').status, 1, '書きかけの通知だけなら事前チェックは飛ばす')

  home.write(`${QUEUE}/2000-b.md`, '二件目\n')
  home.write(`${QUEUE}/1000-a.md`, '**一件目**\n\n- 項目\n')
  assert.equal(run('precheck').status, 0, '積んだ通知があれば事前チェックは通す')
  assert.equal(run('precheck').status, 1, '起こした bot が取り出す前の次の回は飛ばす')
  home.write('.claude/state/owner-notify/waking', String(Date.parse(SATURDAY_NOON) / 1000 - 300))
  assert.equal(run('precheck').status, 0, '起こした bot が5分取り出さなければ起こし直す')
  assert.equal(trimmed(run('take').stdout), '**一件目**\n\n- 項目\n\n---\n\n二件目', '古い順に区切り線でつないで出す')
  assert.deepEqual(home.files('.claude/state/owner-notify/sent'), ['1000-a.md', '2000-b.md'], '出した通知は sent へ移す')
  assert.ok(home.exists(`${QUEUE}/.1-a.md.tmp`), '書きかけの通知は残す')
  assert.equal(run('precheck').status, 1, '出し終えたら事前チェックは飛ばす')
  assert.equal(run('take').stdout, '', '積んだ通知が無ければ何も出さない')

  home.write(`${QUEUE}/3000-c.md`, '三件目\n')
  assert.equal(run('precheck').status, 0, '取り出した後に積んだ通知はすぐ起こす')
  const env = { ...process.env, HOME: home.path, NT_JOB_NOW: SATURDAY_NOON }
  const takes = await Promise.all([1, 2].map(() => promisify(execFile)('node', [script, 'take'], { env })))
  assert.equal(trimmed(takes.map(t => t.stdout).join('')), '三件目', '重なった取り出しでも同じ通知を1回だけ出す')
})
