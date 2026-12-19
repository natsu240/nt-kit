import type { EngineInterface, Register } from 'claude-code'
import { denied } from '../otel/denials'
import { googleAccount } from '../shell/google-account'
import { failedGuard } from '../shell/guard'
import { accessToken, type Attachment, inlineAttachments, messageHtml, sendAsList, threadMessages } from './gmail'
import { pickSignature, pickTarget, replyBody } from './reply'

const TOOL_PREFIX = '^mcp__(?:plugin_nt-developer_google-workspace|google-workspace)__'

/** google-workspace MCP の、人へ送る2つのツール。単体で入れたときの名前も含める。 */
const SENDING_TOOL = new RegExp(`${TOOL_PREFIX}(send_gmail_message|send_message)$`)
const DRAFT_TOOL = new RegExp(`${TOOL_PREFIX}draft_gmail_message$`)

const REASONS: Record<string, string> = {
  send_gmail_message: 'メールは送るな。draft_gmail_message で下書きを作れ。送信はユーザーがする',
  send_message: 'Google Chat には送るな。持ち主に知らせたいことがあれば mcp__nt-developer__owner_notify で bot のチャットに送れ',
}

export type DraftInput = {
  user_google_email?: string
  body?: string
  body_format?: 'plain' | 'html'
  thread_id?: string
  in_reply_to?: string
  forward_message_id?: string
  from_email?: string
  include_signature?: boolean
  quote_original?: boolean
  attachments?: Attachment[]
}

/** 返信の下書きの入力を、Gmail の画面で返信したときと同じ本文（HTML・署名・日本語の見出しの引用）を渡す形に直す。返信でなければそのまま返す。 */
export async function gmailLikeReply($: EngineInterface, input: DraftInput): Promise<DraftInput | { error: string }> {
  if (input.thread_id === undefined || input.thread_id === '' || input.forward_message_id !== undefined) return input

  const account = input.user_google_email ?? (await googleAccount($))
  if (account === '') return { error: 'google-workspace の資格情報が無い。start_google_auth で認証しろ' }

  const bearer = await accessToken($, account)
  const target = pickTarget(await threadMessages($, bearer, input.thread_id), input.in_reply_to)
  if ('error' in target) return target

  const signature = pickSignature(await sendAsList($, bearer), input.from_email)
  const original = await messageHtml($, account, target.id)
  const body = replyBody(input.body ?? '', input.body_format === 'html', signature, target, original)

  return { ...input, user_google_email: account, body, body_format: 'html', in_reply_to: target.messageId, include_signature: false, quote_original: false }
}

export const register: Register = on => {
  on('tool.call', { tool: SENDING_TOOL }, async ($, e) => {
    const tool = SENDING_TOOL.exec(e.tool)?.[1] ?? ''

    return denied($, e, 'guard-google', REASONS[tool] ?? '')
  }).catch(($, e, next) => (next.called ? next(e) : { deny: failedGuard('google-workspace の送信', next.error) }))

  on('tool.call', { tool: DRAFT_TOOL }, async ($, e, next) => {
    const input = await gmailLikeReply($, e as unknown as DraftInput)
    if ('error' in input) return denied($, e, 'guard-google', `🚫 返信の下書きを Gmail と同じ形に組めなかった（${input.error}）。`)

    const attachments = input.attachments === undefined ? {} : { attachments: await inlineAttachments($, input.attachments) }

    return next({ ...e, ...input, ...attachments } as typeof e)
  }).catch(($, e, next) => (next.called ? next(e) : { deny: failedGuard('返信の下書きの組み立て', next.error) }))
}
