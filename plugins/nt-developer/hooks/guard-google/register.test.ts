import type { On } from 'claude-code'
import { describe, expect, test, type Engine } from 'claude-code/testing'
import { stubEngine } from '../testing'

const PLUGIN = 'mcp__plugin_nt-developer_google-workspace__'

const call = async ($: Engine, tool: string) => (await $.tool.call({ tool, to: 'me@example.com', body: '本文' } as never)).deny

describe('google-workspace の送信', () => {
  test('Gmail の送信は止め、下書きを作るよう案内する', async ($, on) => {
    stubEngine(on)
    on('tool.call', () => ({ result: '' }) as never)
    const deny = await call($, `${PLUGIN}send_gmail_message`)
    expect(deny).toContain('draft_gmail_message')
    expect(await call($, 'mcp__google-workspace__send_gmail_message')).toContain('draft_gmail_message')
  })

  test('Google Chat の送信は止め、owner_notify へ案内する', async ($, on) => {
    stubEngine(on)
    on('tool.call', () => ({ result: '' }) as never)
    expect(await call($, `${PLUGIN}send_message`)).toContain('mcp__nt-developer__owner_notify')
  })

  test('下書き・読み取り・Slack の下書きは止めない', async ($, on) => {
    stubEngine(on)
    on('tool.call', () => ({ result: '' }) as never)
    for (const tool of [`${PLUGIN}draft_gmail_message`, `${PLUGIN}get_messages`, `${PLUGIN}search_messages`, `${PLUGIN}send_gmail_message_extra`, 'mcp__claude_ai_Slack__slack_send_message_draft']) {
      expect([tool, await call($, tool)]).toEqual([tool, undefined])
    }
  })
})

const DRAFT = `${PLUGIN}draft_gmail_message`
const ME = 'me@example.com'
const SIGNATURE = '<div>--</div>\n<div>署名</div>'
// Received の日時は 2026-12-16 23:08:23 +0900、Date は 23:07:06。
const THREAD = {
  messages: [
    { id: 'm1', labelIds: ['INBOX'], payload: { headers: [{ name: 'Message-ID', value: '<a@x>' }, { name: 'From', value: '"古い人" <old@example.com>' }, { name: 'Date', value: 'Mon, 14 Dec 2026 10:00:00 +0900' }] } },
    { id: 'm2', labelIds: ['INBOX'], payload: { headers: [{ name: 'Received', value: 'by 2002:a05 with SMTP id x;\r\n        Wed, 16 Dec 2026 06:08:23 -0800 (PST)' }, { name: 'Received', value: 'from y; Wed, 16 Dec 2026 06:07:39 -0800 (PST)' }, { name: 'Message-ID', value: '<b@x>' }, { name: 'From', value: '"猪熊文恵_SBI" <finokuma@example.com>' }, { name: 'Date', value: 'Wed, 16 Dec 2026 23:07:06 +0900' }] } },
    { id: 'm3', labelIds: ['DRAFT'], payload: { headers: [{ name: 'Message-ID', value: '<c@x>' }, { name: 'From', value: ME }, { name: 'Date', value: 'Thu, 17 Dec 2026 09:00:00 +0900' }] } },
  ],
}

/** google-workspace の資格情報・Gmail の API・MCP に答え、MCP へ渡った draft_gmail_message の入力を返す。 */
function gmailEngine(on: On, files: Record<string, string> = {}): Record<string, unknown>[] {
  stubEngine(on)
  const drafts: Record<string, unknown>[] = []
  const all: Record<string, string> = { [`/home/u/.google_workspace_mcp/credentials/${ME}.json`]: JSON.stringify({ client_id: 'c', client_secret: 's', refresh_token: 'r' }), ...files }
  on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
  on('fs.read', ($, e) => {
    const text = all[e.path]
    if (text === undefined) return { deny: `ENOENT: ${e.path}` }
    if (e.as !== 'bytes') return { value: text }
    const from = e.offset ?? 0

    return { value: { base64: btoa(text.slice(from, from + (e.length ?? text.length))) } } as never
  })
  on('fs.list', ($, e) => (e.path.endsWith('/credentials') ? { value: [{ name: `${ME}.json`, kind: 'file' }] as never } : { deny: 'ENOENT' }))
  on('fs.stat', ($, e) => (all[e.path] === undefined ? { deny: 'ENOENT' } : { value: { kind: 'file', size: (all[e.path] ?? '').length, mtimeMs: 0, isLink: false } }))
  on('http.fetch', ($, e) => {
    if (e.url.includes('oauth2')) return { value: { ok: true, status: 200, text: '{"access_token":"t"}' } } as never
    if (e.url.includes('/threads/')) return { value: { ok: true, status: 200, text: JSON.stringify(THREAD) } } as never
    if (e.url.endsWith('/settings/sendAs')) return { value: { ok: true, status: 200, text: JSON.stringify({ sendAs: [{ sendAsEmail: 'alias@example.com', signature: '別名' }, { sendAsEmail: ME, isDefault: true, signature: SIGNATURE }] }) } } as never
    return { value: { ok: false, status: 404, text: '' } } as never
  })
  on('mcp.call', ($, e) => {
    const body = e.args?.message_id === 'm2' ? '<div dir="ltr">松村様<br>\nよろしく</div>' : 'テキストだけ\n2行目'
    return { value: { content: [{ type: 'text', text: JSON.stringify({ result: JSON.stringify({ body, complete: true, next_offset: null }) }) }], isError: false } }
  })
  on('tool.call', ($, e) => {
    if (e.tool === DRAFT) drafts.push(e as unknown as Record<string, unknown>)
    return { result: 'Draft created' } as never
  })

  return drafts
}

describe('返信の下書き', () => {
  test('HTML の本文・署名・日本語の見出しの引用の順に組み、署名と引用は MCP に付けさせない', async ($, on) => {
    const drafts = gmailEngine(on)
    await $.tool.call({ tool: DRAFT, user_google_email: ME, thread_id: 't1', body: '猪熊 様\n\nありがとうございます。<確認>' } as never)
    const draft = drafts[0] ?? {}
    expect(draft).toMatchObject({ body_format: 'html', include_signature: false, quote_original: false, in_reply_to: '<b@x>', thread_id: 't1' })
    expect(draft.body).toBe(
      '<div dir="ltr"><div>猪熊 様</div><div><br></div><div>ありがとうございます。&lt;確認&gt;</div></div>' +
        '<br><div dir="ltr" class="gmail_signature" data-smartmail="gmail_signature"><div>--</div> <div>署名</div></div>' +
        '<br><div class="gmail_quote gmail_quote_container"><div dir="ltr" class="gmail_attr">2026年12月16日(水) 23:08 猪熊文恵_SBI &lt;<a href="mailto:finokuma@example.com">finokuma@example.com</a>&gt;:<br></div>' +
        '<blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex"><div dir="ltr">松村様<br> よろしく</div></blockquote></div>',
    )
  })

  test('in_reply_to の1通に返信し、HTML で渡した本文・送信元の署名・テキストだけの元のメールをそのまま使う', async ($, on) => {
    const drafts = gmailEngine(on)
    await $.tool.call({ tool: DRAFT, thread_id: 't1', in_reply_to: '<a@x>', from_email: 'alias@example.com', body: '<p>了解です</p>', body_format: 'html', include_signature: false } as never)
    const body = String(drafts[0]?.body)
    expect(drafts[0]).toMatchObject({ user_google_email: ME, in_reply_to: '<a@x>', include_signature: false })
    expect(body).toStartWith('<div dir="ltr"><p>了解です</p></div><br><div dir="ltr" class="gmail_signature" data-smartmail="gmail_signature">別名</div>')
    expect(body).toContain('2026年12月14日(月) 10:00 古い人 &lt;')
    expect(body).toContain('>テキストだけ<br>2行目</blockquote>')
  })

  test('返信先が無ければ止める', async ($, on) => {
    const drafts = gmailEngine(on)
    const result = await $.tool.call({ tool: DRAFT, user_google_email: ME, thread_id: 't1', in_reply_to: '<none@x>', body: 'b' } as never)
    expect(result.deny).toContain('Message-ID が <none@x> のメールが無い')
    expect(drafts).toEqual([])
  })

  test('新しいメール・転送の下書きは本文を変えず、path の添付は中身にして渡す', async ($, on) => {
    const drafts = gmailEngine(on, { '/home/u/Downloads/a.txt': 'abcdef' })
    await $.tool.call({ tool: DRAFT, to: 'a@example.com', subject: 's', body: 'b', attachments: [{ path: '~/Downloads/a.txt' }, { url: 'https://x/y' }] } as never)
    await $.tool.call({ tool: DRAFT, forward_message_id: 'm2', thread_id: 't1', body: 'fyi' } as never)
    expect(drafts[0]).toMatchObject({ body: 'b', attachments: [{ content: btoa('abcdef'), filename: 'a.txt', mime_type: 'text/plain' }, { url: 'https://x/y' }] })
    expect(drafts[0]?.body_format).toBeUndefined()
    expect(drafts[1]).toMatchObject({ body: 'fyi' })
    expect(drafts[1]?.body_format).toBeUndefined()
  })
})
