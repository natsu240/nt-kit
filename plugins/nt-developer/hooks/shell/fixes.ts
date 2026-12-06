import type { EngineInterface, ToolCallResult } from 'claude-code'
import { toast } from './chat-ui'

/** 送る前に本文を直した1箇所。 */
export type Fix = { path: string; what: string; before: string; after: string }

/** 直した件数を画面に出し、Claude に知らせる直す前と後の文字列を返す。直していなければ undefined。 */
export function announceFixes($: EngineInterface, service: string, fixes: readonly Fix[]): string | undefined {
  if (fixes.length === 0) return undefined
  void toast($, `${service} の本文を ${fixes.length} 箇所直して送った`)
  const lines = fixes.map(f => `- [${f.path}] ${f.what}: ${f.before} → ${f.after}`)
  return `${service} へ送る前に、本文を次のとおり直して送った。続けて同じ箇所を編集するときは直した後の文字列を old_str にしろ。\n${lines.join('\n')}`
}

/** 直した箇所を、画面には件数だけ、Claude には直す前と後の文字列で知らせる。 */
export async function reportFixes($: EngineInterface, service: string, fixes: readonly Fix[], result: ToolCallResult): Promise<ToolCallResult> {
  const note = announceFixes($, service, fixes)
  if (note === undefined || result.deny !== undefined || result.isError === true) return result
  return { ...result, context: [...(result.context ?? []), note] }
}
