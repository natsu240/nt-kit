import type { EngineInterface } from 'claude-code'

/** Orca の ChatUI から起動したセッションか。ChatUI では `session.start` の `isInteractive` が偽になる。 */
export async function isChatUi($: EngineInterface): Promise<boolean> {
  return (await $.env.get('ORCA_STRUCTURED_SESSION').catch(() => undefined)) === '1'
}

/** ターミナル画面での起動か ChatUI のセッションか。人が見ている起動でだけ動かす処理の判定に使う。 */
export async function isAttended($: EngineInterface, isInteractive: boolean): Promise<boolean> {
  return isInteractive || (await isChatUi($))
}

/** トーストを出す。ChatUI はトーストを生の JSON のままチャットに出すので、ChatUI では出さない。 */
export async function toast($: EngineInterface, text: string): Promise<void> {
  if (await isChatUi($)) return
  $.ui.toast(text)
}

/** ステータス表示を出す・消す。ChatUI はステータス表示を生の JSON のままチャットに出すので、ChatUI では出さない。 */
export async function status($: EngineInterface, text: string | undefined): Promise<void> {
  if (await isChatUi($)) return
  $.ui.status(text)
}
