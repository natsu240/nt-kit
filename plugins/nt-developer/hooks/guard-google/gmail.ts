import type { EngineInterface } from 'claude-code'
import { callWhenConnected, mcpText } from '../shell/mcp'
import type { SendAs, ThreadMessage } from './reply'

const GMAIL_API = 'https://gmail.googleapis.com/gmail/v1/users/me'
const TOKEN_HOSTS = ['oauth2.googleapis.com', 'accounts.google.com']
export const GOOGLE_SERVERS = ['plugin:nt-developer:google-workspace', 'google-workspace'] as const

type Credential = { client_id: string; client_secret: string; refresh_token: string; token_uri?: string }

function form(values: Record<string, string>): string {
  return Object.entries(values)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&')
}

/** google-workspace MCP が保存した account の資格情報でアクセストークンを取る。 */
export async function accessToken($: EngineInterface, account: string): Promise<string> {
  const path = `${(await $.env.get('HOME')) ?? ''}/.google_workspace_mcp/credentials/${account}.json`
  const saved = await $.fs.read(path).catch(() => undefined)
  if (typeof saved !== 'string') throw new Error(`${account} の資格情報が無い。google-workspace の start_google_auth で認証しろ`)

  const credential = JSON.parse(saved) as Credential
  const tokenUri = credential.token_uri ?? 'https://oauth2.googleapis.com/token'
  // 発行先はファイル内の値で決まるため、Google 以外へ秘密情報を送らない
  if (!TOKEN_HOSTS.includes(/^https:\/\/([^/:?#]+)/.exec(tokenUri)?.[1] ?? '')) throw new Error('資格情報のトークン発行先が Google 以外を指している')

  const response = await $.http.fetch(tokenUri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form({ client_id: credential.client_id, client_secret: credential.client_secret, refresh_token: credential.refresh_token, grant_type: 'refresh_token' }),
  })
  if (!response.ok) throw new Error(`アクセストークンを更新できなかった（HTTP ${response.status}）。google-workspace の start_google_auth で認証し直せ`)

  return (JSON.parse(response.text) as { access_token: string }).access_token
}

async function gmailGet($: EngineInterface, bearer: string, path: string): Promise<unknown> {
  const response = await $.http.fetch(`${GMAIL_API}${path}`, { headers: { Authorization: `Bearer ${bearer}` } })
  if (!response.ok) throw new Error(`Gmail API の ${path.split('?')[0]} が HTTP ${response.status} で失敗した`)

  return JSON.parse(response.text)
}

/** スレッドの各メールの、返信先を選ぶのと見出しに要るヘッダー。 */
export async function threadMessages($: EngineInterface, bearer: string, threadId: string): Promise<ThreadMessage[]> {
  const names = ['Message-ID', 'From', 'Date', 'Received'].map(n => `&metadataHeaders=${n}`).join('')
  const thread = (await gmailGet($, bearer, `/threads/${encodeURIComponent(threadId)}?format=metadata${names}`)) as { messages?: ThreadMessage[] }

  return thread.messages ?? []
}

/** 送信元ごとの署名。 */
export async function sendAsList($: EngineInterface, bearer: string): Promise<SendAs[]> {
  return ((await gmailGet($, bearer, '/settings/sendAs')) as { sendAs?: SendAs[] }).sendAs ?? []
}

type BodyPage = { body?: string; next_offset?: number | null; complete?: boolean; body_sha256?: string }

/** 返信先の本文の HTML（HTML が無いメールはテキスト）。文字コードの変換は google-workspace MCP に任せる。 */
export async function messageHtml($: EngineInterface, account: string, messageId: string): Promise<string> {
  let html = ''
  let offset = 0
  let sha: string | undefined
  for (;;) {
    const args = { user_google_email: account, message_id: messageId, body_format: 'html', include_headers: false, page_offset: offset, ...(sha === undefined ? {} : { expected_sha256: sha }) }
    const result = await callWhenConnected($, { servers: GOOGLE_SERVERS, tool: 'get_gmail_message_content', args }, undefined, 30)
    const text = mcpText(result)
    if (result.isError) throw new Error(text.slice(0, 300) || 'get_gmail_message_content がエラーを返した')

    const parsed = JSON.parse(text) as BodyPage | { result: string }
    const page = ('result' in parsed ? JSON.parse(parsed.result) : parsed) as BodyPage
    html += page.body ?? ''
    if (page.complete === true || typeof page.next_offset !== 'number') return html

    offset = page.next_offset
    sha = page.body_sha256
  }
}

// 3 の倍数にすると、区切って読んだ base64 をつなげても1つの base64 になる。
const CHUNK_BYTES = 3 * 1024 * 1024

// content で渡した添付は MCP が種類を application/octet-stream にするので、よく使う拡張子だけ種類を付ける。
const MIME_TYPES: Record<string, string> = {
  pdf: 'application/pdf',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/vnd.ms-excel',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  doc: 'application/msword',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  csv: 'text/csv',
  txt: 'text/plain',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  zip: 'application/zip',
}

export type Attachment = { path?: string; content?: string; url?: string; filename?: string; [key: string]: unknown }

/** google-workspace MCP は決まったフォルダの外の path を読めないので、path の添付を中身（base64）に置き換える。 */
export async function inlineAttachments($: EngineInterface, attachments: readonly Attachment[]): Promise<Attachment[]> {
  const home = (await $.env.get('HOME')) ?? ''
  const inlined: Attachment[] = []
  for (const attachment of attachments) inlined.push(await inlineOne($, attachment, home))

  return inlined
}

async function inlineOne($: EngineInterface, attachment: Attachment, home: string): Promise<Attachment> {
  if (attachment.path === undefined || attachment.content !== undefined || attachment.url !== undefined) return attachment

  const { path, ...rest } = attachment
  const file = path.replace(/^~(?=\/)/, home)
  const { size } = await $.fs.stat(file)
  let content = ''
  for (let offset = 0; offset < size; offset += CHUNK_BYTES) content += (await $.fs.read(file, { as: 'bytes', offset, length: CHUNK_BYTES })).base64

  const filename = attachment.filename ?? file.slice(file.lastIndexOf('/') + 1)
  const mimeType = MIME_TYPES[filename.slice(filename.lastIndexOf('.') + 1).toLowerCase()]

  return { ...(mimeType === undefined ? {} : { mime_type: mimeType }), ...rest, content, filename }
}
