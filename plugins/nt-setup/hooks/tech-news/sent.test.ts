import type { On } from 'claude-code'
import { describe, expect, mock, test, type Engine } from 'claude-code/testing'
import { merge, type Sent } from './sent'

const NOW = Date.parse('2026-11-28T09:00:00+09:00')
const DAY = 86_400_000

/** 記録を store に持たせ、書き込みのたびに kept を書き換える。 */
function setUp(on: On, initial: Sent[] = []): { kept: Record<string, unknown> } {
  const kept: Record<string, unknown> = { 'techNews.sent': initial }
  mock.clock(on, { now: NOW })
  on('store.get', ($, e) => ({ value: kept[e.key] }))
  on('store.set', ($, e) => {
    kept[e.key] = e.value

    return { value: undefined }
  })
  on('tool.call', () => ({ result: '' }) as never)

  return { kept }
}

async function call($: Engine, input: Record<string, unknown> = {}): Promise<Sent[]> {
  return JSON.parse(String((await $.tool.call({ tool: 'mcp__nt-setup__tech_news_sent', ...input } as never)).result)) as Sent[]
}

describe('tech_news_sent', () => {
  test('渡した項目を送った日時付きで記録し、一覧を返す', async ($, on) => {
    const { kept } = setUp(on)
    const list = await call($, { items: [{ title: 'Bun 2.0', url: 'https://bun.sh/blog/2' }] })

    expect(list).toEqual([{ title: 'Bun 2.0', url: 'https://bun.sh/blog/2', sentAt: new Date(NOW).toISOString() }])
    expect(kept['techNews.sent']).toEqual(list)
  })

  test('items を渡さなければ記録を変えずに一覧だけ返す', async ($, on) => {
    const old = [{ title: 'a', url: 'https://a', sentAt: new Date(NOW - DAY).toISOString() }]
    setUp(on, old)

    expect(await call($)).toEqual(old)
  })

  test('見出しか URL の無い項目は記録しない', async ($, on) => {
    setUp(on)

    expect(await call($, { items: [{ title: 'x' }, { url: 'https://y' }, { title: 'z', url: ' ' }, { title: ' ', url: 'https://w' }] })).toEqual([])
  })
})

describe('記録の更新', () => {
  test('180日より前のものを落とし、同じ URL は足さない', () => {
    const kept = [
      { title: 'old', url: 'https://old', sentAt: new Date(NOW - 181 * DAY).toISOString() },
      { title: 'edge', url: 'https://edge', sentAt: new Date(NOW - 180 * DAY).toISOString() },
    ]
    const merged = merge(kept, [{ title: 'edge again', url: 'https://edge' }, { title: 'new', url: 'https://new' }, { title: 'dup', url: 'https://new' }], NOW)

    expect(merged.map(s => s.title)).toEqual(['edge', 'new'])
  })
})
