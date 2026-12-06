import type { EngineInterface } from 'claude-code'
import { run } from './process'

/**
 * 持ち主宛ての通知を1件積み、nt-setup の owner-notify ジョブに Orca の bot から Slack の DM へ届けさせる。積めなかったら理由を、積めたら空文字を返す。
 */
export async function notifyBot($: EngineInterface, subject: string, body: string): Promise<string> {
  const queue = `${(await $.env.get('HOME')) ?? ''}/.claude/state/owner-notify/queue`
  const name = `${await $.clock.now()}-${Math.random().toString(36).slice(2, 10)}.md`
  const tmp = `${queue}/.${name}.tmp`
  // owner-notify は *.md だけを取り出すので、書き終える前の本文を拾わないよう別名で書いてから移す。
  await run($, ['mkdir', '-p', queue])
  const written = await $.fs.write(tmp, `**${subject}**\n\n${body}\n`).then(() => true, () => false)
  const moved = written ? await run($, ['mv', tmp, `${queue}/${name}`]) : undefined

  return moved?.ok ? '' : `持ち主への通知を ${queue} に積めなかった`
}
