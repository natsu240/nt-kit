import type { EngineInterface } from 'claude-code'

/** Orca の ChatUI から起動したセッションか。ChatUI では `session.start` の `isInteractive` が偽になる。 */
export async function isChatUi($: EngineInterface): Promise<boolean> {
  return (await $.env.get('ORCA_STRUCTURED_SESSION').catch(() => undefined)) === '1'
}

/** トーストを出す。ChatUI はトーストを生の JSON のままチャットに出すので、ChatUI では出さない。 */
export async function toast($: EngineInterface, text: string): Promise<void> {
  if (await isChatUi($)) return
  $.ui.toast(text)
}
