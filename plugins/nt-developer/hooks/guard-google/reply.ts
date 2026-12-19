/** Gmail の API の threads.get（format=metadata）が返す1通。 */
export type ThreadMessage = { id: string; labelIds?: readonly string[]; payload?: { headers?: readonly { name: string; value: string }[] } }

/** 返信先の1通。receivedAt は Gmail の画面が引用の見出しに出す時刻（ミリ秒）。 */
export type ReplyTarget = { id: string; messageId: string; name: string; email: string; receivedAt: number }

/** Gmail の API の sendAs の1件。 */
export type SendAs = { sendAsEmail?: string; signature?: string; isDefault?: boolean; isPrimary?: boolean }

const JST_OFFSET_MS = 9 * 60 * 60 * 1000
const WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土']
const BLOCKQUOTE_STYLE = 'margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex'
// これらの要素が本文にあると、draft_gmail_message は本文の改行を <br> に変えない。
const RAW_TEXT = /<(pre|textarea|style|script)\b/i

function headers(message: ThreadMessage, name: string): string[] {
  return (message.payload?.headers ?? []).filter(h => h.name.toLowerCase() === name.toLowerCase()).map(h => h.value)
}

function header(message: ThreadMessage, name: string): string | undefined {
  return headers(message, name)[0]
}

/** `"名前" <addr>`・`名前 <addr>`・`addr` を名前とアドレスに分ける。 */
export function parseFrom(from: string): { name: string; email: string } {
  const angle = /^\s*(.*?)\s*<([^<>]+)>\s*$/.exec(from)
  if (angle === null) return { name: '', email: from.trim() }

  return { name: (angle[1] ?? '').replace(/^"(.*)"$/, '$1').replace(/\\(.)/g, '$1').trim(), email: (angle[2] ?? '').trim() }
}

/** Gmail の画面が引用の見出しに出す、メールボックスに届いた時刻（いちばん上の Received の日時）。自分が送ったメールのように Received が無ければ Date を使う。 */
export function receivedAt(message: ThreadMessage): number | undefined {
  const received = header(message, 'Received')
  const fromReceived = received === undefined ? NaN : Date.parse(received.slice(received.lastIndexOf(';') + 1).replace(/\([^)]*\)/g, '').trim())
  if (!Number.isNaN(fromReceived)) return fromReceived

  const date = Date.parse(header(message, 'Date') ?? '')

  return Number.isNaN(date) ? undefined : date
}

function isReplyable(message: ThreadMessage): boolean {
  return header(message, 'Message-ID') !== undefined && !message.labelIds?.includes('DRAFT') && !message.labelIds?.includes('TRASH')
}

/** draft_gmail_message と同じ規則で返信先を選ぶ。inReplyTo があればその Message-ID の1通、無ければ下書きとゴミ箱を除いた Message-ID のある最後の1通。 */
export function pickTarget(messages: readonly ThreadMessage[], inReplyTo: string | undefined): ReplyTarget | { error: string } {
  const message = inReplyTo === undefined ? messages.filter(isReplyable).at(-1) : messages.find(m => header(m, 'Message-ID') === inReplyTo)
  if (message === undefined) {
    return { error: inReplyTo === undefined ? 'スレッドに返信できるメールが無い' : `スレッドに Message-ID が ${inReplyTo} のメールが無い` }
  }

  const at = receivedAt(message)
  if (at === undefined) return { error: `返信先のメール（${message.id}）の日時が読めない` }

  return { id: message.id, messageId: header(message, 'Message-ID') ?? '', ...parseFrom(header(message, 'From') ?? ''), receivedAt: at }
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

/** 日本時間の `2026年12月16日(水) 23:08`。時は0で埋めず、秒は切り捨てる。 */
export function gmailDate(ms: number): string {
  const t = new Date(ms + JST_OFFSET_MS)

  return `${t.getUTCFullYear()}年${t.getUTCMonth() + 1}月${t.getUTCDate()}日(${WEEKDAYS[t.getUTCDay()]}) ${t.getUTCHours()}:${String(t.getUTCMinutes()).padStart(2, '0')}`
}

/** Gmail の日本語の画面の引用の見出し（gmail_attr の中身）。 */
export function attributionHtml(target: ReplyTarget): string {
  const email = escapeHtml(target.email)
  const name = target.name === '' ? '' : `${escapeHtml(target.name)} `

  return `${gmailDate(target.receivedAt)} ${name}&lt;<a href="mailto:${email}">${email}</a>&gt;:`
}

/** プレーンテキストの本文を、Gmail の画面で打ったときと同じ1行1つの div にする。 */
export function plainToHtml(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => (line === '' ? '<div><br></div>' : `<div>${escapeHtml(line).replace(/^ +| +$| {2,}/g, s => '&nbsp;'.repeat(s.length))}</div>`))
    .join('')
}

/** タグの無い本文（テキストだけのメール）は、改行を <br> にした HTML にする。 */
function asHtml(body: string): string {
  if (/<[a-z][^>]*>/i.test(body)) return body

  return escapeHtml(body).replace(/\r\n?/g, '\n').split('\n').join('<br>')
}

/** draft_gmail_message は本文の改行を <br> に変えるので、他人の HTML の改行は同じ表示になる空白にしておく。 */
function withoutNewlines(html: string): string {
  return RAW_TEXT.test(html) ? html : html.replace(/\r?\n/g, ' ')
}

/**
 * Gmail の画面で返信したときと同じ形の本文を組む。返信の本文、署名、日本語の見出し付きの引用の順に並べる。
 *
 * isHtml が偽なら reply はプレーンテキスト。signature は Gmail の署名の HTML（無ければ空）。original は返信先の本文（HTML かテキスト）。
 */
export function replyBody(reply: string, isHtml: boolean, signature: string, target: ReplyTarget, original: string): string {
  const head = `<div dir="ltr">${isHtml ? reply : plainToHtml(reply)}</div>`
  const sign = signature.trim() === '' ? '' : `<br><div dir="ltr" class="gmail_signature" data-smartmail="gmail_signature">${withoutNewlines(signature)}</div>`
  const attr = `<div dir="ltr" class="gmail_attr">${attributionHtml(target)}<br></div>`
  const quote = `<br><div class="gmail_quote gmail_quote_container">${attr}<blockquote class="gmail_quote" style="${BLOCKQUOTE_STYLE}">${withoutNewlines(asHtml(original))}</blockquote></div>`

  return `${head}${sign}${quote}`
}

/** draft_gmail_message と同じ規則で署名を選ぶ。fromEmail があればその送信元、無ければ既定・主・最初の順。 */
export function pickSignature(entries: readonly SendAs[], fromEmail: string | undefined): string {
  if (fromEmail !== undefined) return entries.find(e => e.sendAsEmail?.toLowerCase() === fromEmail.toLowerCase())?.signature ?? ''

  return (entries.find(e => e.isDefault) ?? entries.find(e => e.isPrimary) ?? entries[0])?.signature ?? ''
}
