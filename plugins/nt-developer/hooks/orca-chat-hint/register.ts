import type { Register, ToolCallResult } from 'claude-code'
import { WORKTREE_CREATE_GUIDE } from '../shell/worktree-args'

const HOW_TO_SEND =
  'Orca のチャットは `orca agent list --json` で探し、`orca agent send <orca_session_id> "<本文>"` で送れ。送り先は一覧のワークツリー名とタブ名で選べ。まだ1通も送っていないチャットは一覧に出ない。ターミナルの agent は `orca agent send` が拒むので、`orca agent show <orca_session_id>` の端末の handle へ `orca orchestration send --to <handle> --type handoff --subject <件名> --body <本文>` で送れ。'

const HOW_TO_LAUNCH = `別のワークツリーの新しいセッションにやらせるなら、\`orca agent launch --agent claude --worktree <selector> --surface chat --prompt "<指示>"\` で立てろ。ワークツリーごと新しく作るなら、今のリポジトリでは ${WORKTREE_CREATE_GUIDE}。別のリポジトリでは \`orca worktree create --repo path:<リポジトリ> --name <名前> --agent claude --surface chat --prompt "<指示>"\` を使え。`

const LIST_NOTE = `ListAgents に Orca のチャットは出ない。ここに無いことを、送り先が無い理由にするな。${HOW_TO_SEND}${HOW_TO_LAUNCH}`
const SEND_FAILED_NOTE = `送れなかったのは相手のプロセスが入れ替わっただけかもしれない。相手の作業が終わったと言い切るな。${HOW_TO_SEND}`

/** ListAgents に出た別のセッションのソケットが消えたときの SendMessage のエラー文。 */
const PEER_GONE = /peer process may have restarted|\/cc-socks\//

const withNote = (result: ToolCallResult, note: string): ToolCallResult => ({ ...result, context: [...(result.context ?? []), note] }) as ToolCallResult

const errorText = (result: ToolCallResult): string => `${result.text ?? ''}\n${typeof result.result === 'string' ? result.result : JSON.stringify(result.result ?? '')}`

/** ListAgents の結果と、別のセッションへ送れなかった SendMessage の結果に、Orca のチャットへの送り方を添える。 */
export const register: Register = on => {
  on('tool.call', { tool: 'ListAgents' }, async ($, e, next) => {
    const result = await next(e)

    return result.deny === undefined && result.isError !== true ? withNote(result, LIST_NOTE) : result
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: 'SendMessage' }, async ($, e, next) => {
    const result = await next(e)

    return result.isError === true && PEER_GONE.test(errorText(result)) ? withNote(result, SEND_FAILED_NOTE) : result
  }).catch(($, e, next) => next(e))
}
