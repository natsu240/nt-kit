import type { EngineInterface, Register } from 'claude-code'

const TOOL = 'mcp__nt-setup__tech_news_sent'
const KEY = 'techNews.sent'
const KEEP_DAYS = 180

type Item = { title: string; url: string }
export type Sent = Item & { sentAt: string }

/**
 * 記録から KEEP_DAYS 日より前のものを落とし、URL がまだ無い項目だけを足す。
 */
export function merge(kept: Sent[], added: Item[], now: number): Sent[] {
  const since = now - KEEP_DAYS * 86_400_000
  const recent = kept.filter(s => Date.parse(s.sentAt) >= since)
  const urls = new Set(recent.map(s => s.url))
  const sentAt = new Date(now).toISOString()
  for (const { title, url } of added) {
    if (urls.has(url)) continue
    urls.add(url)
    recent.push({ title, url, sentAt })
  }

  return recent
}

/**
 * tool.call の入力から、見出しと URL が揃った項目だけを取り出す。
 */
function parseItems(value: unknown): Item[] {
  if (!Array.isArray(value)) return []

  return value.flatMap(v => {
    const { title, url } = (v ?? {}) as { title?: unknown; url?: unknown }
    if (typeof title !== 'string' || typeof url !== 'string' || title.trim() === '' || url.trim() === '') return []

    return [{ title: title.trim(), url: url.trim() }]
  })
}

/**
 * 渡された項目を記録し、KEEP_DAYS 日以内に送ったものの一覧を返す。
 */
async function record($: EngineInterface, items: Item[]): Promise<Sent[]> {
  const kept = await $.store.get(KEY)
  const merged = merge(Array.isArray(kept) ? (kept as Sent[]) : [], items, await $.clock.now())
  await $.store.set(KEY, merged)

  return merged
}

/**
 * セッションの開始時に tech_news_sent を登録する。
 */
export async function startTechNewsSent($: EngineInterface): Promise<void> {
  await $.tool.register({
    name: 'tech_news_sent',
    description: `tech-news ジョブで持ち主に送った技術ニュースの記録。items を渡すとそれを送ったものとして記録し、渡さなければ記録しない。どちらでも、${KEEP_DAYS}日以内に送ったものの一覧（見出し・URL・送った日時）を JSON で返す。`,
    inputSchema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          description: '今回送ったニュース',
          items: { type: 'object', required: ['title', 'url'], properties: { title: { type: 'string' }, url: { type: 'string' } } },
        },
      },
    },
  })
}

export const register: Register = on => {
  on('tool.call', { tool: TOOL }, async ($, e) => {
    const items = parseItems((e as unknown as { items?: unknown }).items)

    return { result: JSON.stringify(await record($, items), undefined, 2) }
  })
}
