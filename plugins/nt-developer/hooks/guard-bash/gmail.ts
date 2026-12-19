import { atCommandHead, SP } from '../shell/command'

const ORCA_GMAIL_DRAFT = atCommandHead(`orca${SP}+gmail${SP}+draft(${SP}|$)`)

/** `orca gmail draft` は署名の無いプレーンテキストと英語の引用で下書きを作るので、google-workspace の draft_gmail_message へ回す。 */
export function orcaGmailDraftDenial(stripped: string): string | undefined {
  if (!ORCA_GMAIL_DRAFT.test(stripped)) return undefined

  return '🚫 orca gmail draft は署名の無いプレーンテキストと英語の引用で下書きを作る。google-workspace の draft_gmail_message で作れ。返信は thread_id（返信先を選ぶなら in_reply_to）、転送は forward_message_id を渡し、添付は attachments の path にファイルのパスを渡せ。orca gmail draft --draft で直したい下書きがあれば、draft_gmail_message で作り直し、古い下書きを消すようユーザーに伝えろ。'
}
