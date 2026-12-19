import type { EngineInterface } from 'claude-code'
import { worktreeForEditDenial } from '../guard-write/place'

/** Bash に当てる書き込み先の検査（本体のチェックアウト）。 */
export async function placeBashDenial($: EngineInterface, command: string): Promise<string | undefined> {
  return worktreeForEditDenial($, { command })
}
