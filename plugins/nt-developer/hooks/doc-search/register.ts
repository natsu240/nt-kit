import type { EngineInterface, Register } from 'claude-code'
import { searchAll } from './run'
import { formatResults, INTERNAL_SEARCH } from './rules'

type SearchInput = { keywords?: unknown; from?: string; to?: string }

const DATE = /^\d{4}-\d{2}-\d{2}$/

export async function startInternalSearch($: EngineInterface, attended: boolean): Promise<void> {
  await $.tool.register({
    name: INTERNAL_SEARCH.split('__').at(-1) ?? INTERNAL_SEARCH,
    description:
      '資料（GitHub・Google・過去の実装計画・過去の会話と、他のプラグインが足した検索先）を検索語でまとめて探し、タイトル・URL・抜粋を返す。判断・質問・回答・着手の前に呼び、当たった資料は全文読め。',
    inputSchema: {
      type: 'object',
      required: ['keywords'],
      properties: {
        keywords: { type: 'array', items: { type: 'string' }, description: '固有名詞・テーブル名・列名・機能名・案件名。1〜4個。話題を絞るなら1つの検索語に空白区切りで語を並べろ' },
        from: { type: 'string', description: 'この日以降に絞る（YYYY-MM-DD）。今の状態を知りたいときは渡せ' },
        to: { type: 'string', description: 'この日以前に絞る（YYYY-MM-DD）' },
      },
    },
    isDeferred: !attended,
  })
}

async function docSearch($: EngineInterface, input: SearchInput): Promise<{ result: string }> {
  const keywords = Array.isArray(input.keywords) ? input.keywords.filter((k): k is string => typeof k === 'string' && k.trim() !== '').slice(0, 4) : []
  if (keywords.length === 0) return { result: 'keywords に検索語を1つ以上渡せ' }
  if ([input.from, input.to].some(d => d !== undefined && !DATE.test(d))) return { result: 'from・to は YYYY-MM-DD で渡せ' }

  const results = await searchAll($, keywords, { from: input.from, to: input.to })

  return { result: formatResults(keywords, results, { conversationGuide: true }) }
}

export const register: Register = on => {
  on('tool.call', { tool: INTERNAL_SEARCH }, async ($, e) => docSearch($, e as unknown as SearchInput))
}
