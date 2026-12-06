import type { EngineInterface } from 'claude-code'
import { run } from './process'

/**
 * 持ち主宛ての通知を1件積む。setup の owner-notify ジョブが Orca の bot から Slack の DM へ届ける。積めなければ例外にする。
 */
export async function queueOwnerNotify($: EngineInterface, body: string): Promise<void> {
  const queue = `${(await $.env.get('HOME')) ?? ''}/.claude/state/owner-notify/queue`
  const name = `${await $.clock.now()}-${Math.random().toString(36).slice(2, 10)}.md`
  const tmp = `${queue}/.${name}.tmp`
  // owner-notify は *.md だけを取り出すので、書き終える前の本文を拾わないよう別名で書いてから移す。
  await run($, ['mkdir', '-p', queue])
  await $.fs.write(tmp, `${body}\n`)
  const moved = await run($, ['mv', tmp, `${queue}/${name}`])
  if (!moved.ok) throw new Error(`通知を積めなかった: ${moved.stderr.trim()}`)
}
