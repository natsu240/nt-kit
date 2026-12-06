import type { ApiContentBlock, On, SessionAppendDoor } from 'claude-code'
import { describe, expect, test } from 'claude-code/testing'

const SECRETS = ['AKIAIOSFODNN7EXAMPLE', 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', 'MIIEowIBAAKCAQEAx', 'abcd1234efgh5678ijkl']
const LEAKY = `aws_access_key_id=${SECRETS[0]}\naws_secret_access_key=${SECRETS[1]}\n-----BEGIN RSA PRIVATE KEY-----\n${SECRETS[2]}\n-----END RSA PRIVATE KEY-----\nexport API_TOKEN=${SECRETS[3]}`

/** エンジンの代わりに、SECRETS と BEGIN から END までそろった秘密鍵を伏せた印に置き換えて redact に答え、受け取った文の長さを積む。append・添付は渡された文をそのまま保存する。 */
function stubSession(on: On): number[] {
  const lengths: number[] = []
  on('session.redact', ($, e) => {
    lengths.push(e.text.length)
    const masked = SECRETS.reduce((text, s) => text.replaceAll(s, '[REDACTED]'), e.text)

    return { value: masked.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED]') }
  })
  on('session.append', ($, e, next) => next(e))
  on('prompt.attachment', ($, e) => ({ text: e.text }))

  return lengths
}

function row(door: SessionAppendDoor, content: ApiContentBlock[]) {
  return { door, origin: { kind: 'tool', tool: 'Bash' } as const, uuid: 'u1', message: { type: 'user' as const, role: 'user' as const, content } }
}

describe('会話に残る行のシークレット', () => {
  test('ツールの結果の文字列とブロックの中の文を伏せる', async ($, on) => {
    stubSession(on)
    const stored = await $.session.append(
      row('tool-result', [
        { type: 'tool_result', tool_use_id: 't1', content: LEAKY },
        { type: 'tool_result', tool_use_id: 't2', content: [{ type: 'text', text: LEAKY }, { type: 'image', source: {} }] },
      ]),
    )
    const text = JSON.stringify(stored)
    for (const s of SECRETS) expect([s, text.includes(s)]).toEqual([s, false])
    expect(text).toContain('[REDACTED]')
    expect(text).toContain('"type":"image"')
  })

  test('添付・タスクの結果・hook の文・ツールが足す文の text ブロックを伏せる', async ($, on) => {
    stubSession(on)
    for (const door of ['attachment', 'delivery', 'hook-context', 'tool-message'] as const) {
      const stored = await $.session.append(row(door, [{ type: 'text', text: LEAKY }]))
      expect([door, JSON.stringify(stored).includes(SECRETS[0] ?? '')]).toEqual([door, false])
    }
  })

  test('ユーザーの発言は伏せない', async ($, on) => {
    stubSession(on)
    const stored = await $.session.append(row('prompt', [{ type: 'text', text: LEAKY }]))
    expect(JSON.stringify(stored)).toContain(SECRETS[0])
  })

  test('シークレットの無い行はそのまま保存する', async ($, on) => {
    stubSession(on)
    const content = [{ type: 'text', text: 'hello' }]
    const stored = await $.session.append(row('tool-result', content))
    expect(stored.message?.content).toEqual(content)
  })

  test('10万文字を超える文は10万文字ごとに分けて伏せる', async ($, on) => {
    const lengths = stubSession(on)
    const stored = await $.session.append(row('tool-result', [{ type: 'text', text: `${'x'.repeat(150_000)}${LEAKY}` }]))
    expect(lengths.every(n => n <= 100_000)).toBe(true)
    expect(lengths.length).toBe(2)
    expect(JSON.stringify(stored).includes(SECRETS[0] ?? '')).toBe(false)
  })

  test('10万文字目をまたぐ行は割らず、閉じていない秘密鍵はその BEGIN の行の前で切る', async ($, on) => {
    stubSession(on)
    const pemBody = 'PEMBODY'.repeat(20)
    for (const text of [
      `${'x'.repeat(99_990)}\nexport API_TOKEN=${SECRETS[3]}\n`,
      `${'x'.repeat(99_900)}\n-----BEGIN RSA PRIVATE KEY-----\n${pemBody}\n${pemBody}\n-----END RSA PRIVATE KEY-----\n`,
    ]) {
      const stored = JSON.stringify(await $.session.append(row('tool-result', [{ type: 'text', text }])))
      expect([stored.includes(SECRETS[3] ?? ''), stored.includes(pemBody)]).toEqual([false, false])
    }
  })

  test('画像と一緒に送られたファイルの文を伏せる', async ($, on) => {
    stubSession(on)
    const result = await $.prompt.attachment({ type: 'file', text: LEAKY, origin: { kind: 'engine' } } as never)
    expect(result.text?.includes(SECRETS[0] ?? '')).toBe(false)
  })
})
