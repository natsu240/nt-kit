import type { On } from 'claude-code'
import { describe, expect, test, type Engine } from 'claude-code/testing'
import { stubEngine } from '../testing'
import { mcpSourceDenial, webResearchDenial } from './register'

function webEngine(on: On) {
  stubEngine(on)
  on('prompt.submit', ($, e) => ({ text: e.text }) as never)
  on('tool.call', () => ({ result: '' }) as never)
}

const fetch = async ($: Engine, extra: Record<string, unknown> = {}) =>
  (await $.tool.call({ tool: 'WebFetch', url: 'https://example.com', prompt: 'x', ...extra } as never)).deny

describe('WebFetch・WebSearch の直叩き', () => {
  test('人の入力に調査の語があれば止め、無ければ3回目から止める', () => {
    expect(webResearchDenial('この仕様を調査して', 1)).toContain('徹底調査')
    expect(webResearchDenial('天気を見て', 2)).toBeUndefined()
    expect(webResearchDenial('天気を見て', 3)).toContain('3 回目')
  })

  test('真偽を確かめる聞き方を調査の語として拾う', () => {
    for (const prompt of ['これ合ってる？', '本当？', '本当?', 'それ本当か', 'まじ？']) {
      expect([prompt, webResearchDenial(prompt, 1) !== undefined]).toEqual([prompt, true])
    }
    for (const prompt of ['本当にありがとう', '天気を見て']) {
      expect([prompt, webResearchDenial(prompt, 1)]).toEqual([prompt, undefined])
    }
  })

  test('直近の入力で数え直し、research を起動した後は通す', async ($, on) => {
    webEngine(on)
    await $.prompt.submit({ text: 'この仕様を調査して' } as never)
    expect(await fetch($)).toContain('徹底調査')
    await $.prompt.submit({ text: 'ありがとう、次はこれ' } as never)
    expect(await fetch($)).toBeUndefined()
    expect(await fetch($)).toBeUndefined()
    expect(await fetch($)).toContain('3 回目')
    await $.tool.call({ tool: 'Skill', skill: 'research', args: 'x' } as never)
    expect(await fetch($)).toBeUndefined()
  })

  test('サブエージェントは止めない', async ($, on) => {
    webEngine(on)
    await $.prompt.submit({ text: 'この仕様を調査して' } as never)
    expect(await fetch($, { agentId: 'a1' })).toBeUndefined()
  })
})

describe('research の調査テーマ', () => {
  test('MCP で読める情報源の URL を止める', () => {
    for (const args of [
      'https://example.slack.com/archives/C123/p1700000000 の反映状況',
      'https://www.notion.so/abc123 の仕様',
      'https://www.figma.com/design/abc/画面 のデザイン',
      'https://docs.google.com/spreadsheets/d/abc/edit の項目一覧',
      'https://linear.app/team/issue/ABC-1 の対象範囲',
    ]) {
      expect([args, mcpSourceDenial(args) !== undefined]).toEqual([args, true])
    }
  })

  test('公開ドキュメント・URL の無いテーマは止めない', () => {
    for (const args of ['https://api.slack.com/methods/chat.postMessage の仕様', 'https://developers.notion.com/reference/intro', 'https://www.figma.com/developers/api', 'https://developers.google.com/sheets/api', 'launchd の plist', '']) {
      expect([args, mcpSourceDenial(args)]).toEqual([args, undefined])
    }
  })

  test('research 以外の skill には掛けない', async ($, on) => {
    webEngine(on)
    const url = 'https://example.slack.com/archives/C123 を見て'
    expect((await $.tool.call({ tool: 'Skill', skill: 'nt-developer:research', args: url } as never)).deny).toContain('MCP ツール')
    expect((await $.tool.call({ tool: 'Skill', skill: 'nt-developer:plan', args: url } as never)).deny).toBeUndefined()
  })
})
