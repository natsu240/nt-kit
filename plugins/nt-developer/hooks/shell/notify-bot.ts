import type { EngineInterface } from 'claude-code'
import { run } from './process'

/** 持ち主宛ての通知の置き場。owner-notify が届けたファイルはここから消える。 */
export async function noticeQueue($: EngineInterface): Promise<string> {
  return `${(await $.env.get('HOME')) ?? ''}/.claude/state/owner-notify/queue`
}

/**
 * 持ち主宛ての通知を1件積み（subject が空なら見出しを付けない）、nt-setup の owner-notify ジョブに Orca の bot のチャットへ届けさせる。積めたファイル名か、積めなかった理由を返す。
 */
export async function queueNotice($: EngineInterface, subject: string, body: string): Promise<{ name: string; error: string }> {
  const queue = await noticeQueue($)
  const name = `${await $.clock.now()}-${Math.random().toString(36).slice(2, 10)}.md`
  const tmp = `${queue}/.${name}.tmp`
  // owner-notify は *.md だけを取り出すので、書き終える前の本文を拾わないよう別名で書いてから移す。
  await run($, ['mkdir', '-p', queue])
  const written = await $.fs.write(tmp, subject === '' ? `${body}\n` : `**${subject}**\n\n${body}\n`).then(() => true, () => false)
  const moved = written ? await run($, ['mv', tmp, `${queue}/${name}`]) : undefined
  if (!moved?.ok) return { name: '', error: `持ち主への通知を ${queue} に積めなかった` }

  return { name, error: '' }
}

/** プラグイン・ジョブ自身がうまく動かなかった記録の置き場。持ち主には届けず、nt-setup の sync が人のいるセッションに直させる。 */
export async function failureDir($: EngineInterface): Promise<string> {
  return `${(await $.env.get('HOME')) ?? ''}/.claude/state/owner-notify/failures`
}

/**
 * プラグイン・ジョブ自身がうまく動かなかったことを1件記録する。記録できなかったら理由を、できたら空文字を返す。
 */
export async function recordFailure($: EngineInterface, subject: string, body: string): Promise<string> {
  const dir = await failureDir($)
  await run($, ['mkdir', '-p', dir])
  const path = `${dir}/${await $.clock.now()}-${Math.random().toString(36).slice(2, 10)}.md`
  const written = await $.fs.write(path, `**${subject}**\n\n${body}\n`).then(() => true, () => false)

  return written ? '' : `失敗の記録を ${dir} に書けなかった`
}

/**
 * 持ち主宛ての通知を1件積む。積めなかったら理由を、積めたら空文字を返す。
 */
export async function notifyBot($: EngineInterface, subject: string, body: string): Promise<string> {
  return (await queueNotice($, subject, body)).error
}
