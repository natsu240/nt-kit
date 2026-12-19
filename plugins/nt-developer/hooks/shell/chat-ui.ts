import type { EngineInterface } from 'claude-code'

/** claude の Bash から起動された claude か。Claude Code は Bash に自分の ID を `CLAUDE_CODE_SESSION_ID` で渡すので、中で起動した claude には親の ID が残る。 */
export async function isNestedClaude($: EngineInterface): Promise<boolean> {
  const [inherited, own] = await Promise.all([$.env.get('CLAUDE_CODE_SESSION_ID').catch(() => undefined), $.session.id()])
  return Boolean(inherited) && inherited !== own
}

/** Orca の ChatUI から起動したセッションか。ChatUI では `session.start` の `isInteractive` が偽になる。ChatUI の中で起動した claude は親の Orca の環境変数を受け継ぐので、ChatUI のセッションとしない。 */
export async function isChatUi($: EngineInterface): Promise<boolean> {
  if ((await $.env.get('ORCA_STRUCTURED_SESSION').catch(() => undefined)) !== '1') return false
  return !(await isNestedClaude($))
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
