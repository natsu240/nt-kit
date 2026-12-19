import type { On } from 'claude-code'
import { describe, expect, mock, test } from 'claude-code/testing'
import { ran, stubEngine } from '../testing'

const response = (status: number, text = '{}') => ({ value: { status, ok: status < 300, headers: {}, text } })
const NOW = Date.parse('2026-10-22T05:00:00Z')

/** Elasticsearch への送信を積み、テンプレートが無い状態から答える。 */
function stubEs(on: On): { docs: Record<string, unknown>[]; templates: string[] } {
  const sent = { docs: [] as Record<string, unknown>[], templates: [] as string[] }
  on('http.fetch', ($, e) => {
    if (e.url.endsWith('/_index_template/claude-hook-denials')) {
      sent.templates.push(e.init?.method ?? 'GET')
      return e.init?.method === 'PUT' ? response(200) : response(404)
    }
    if (e.url.endsWith('/claude-hook-denials/_doc')) {
      sent.docs.push(JSON.parse((e.init?.body as string | undefined) ?? '{}') as Record<string, unknown>)
      return response(201)
    }
    return response(500)
  })
  return sent
}

function stubSession(on: On): void {
  stubEngine(on)
  on('session.cwd', () => ({ value: '/w/repo' }))
  on('process.run', () => ran('', 1))
  on('fs.read', () => ({ value: '{"index_patterns":["claude-hook-denials*"]}' }))
  on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
  on('tool.call', () => ({ result: 'ran' }) as never)
}

/** ~/.claude/projects/ の下の、拒否の理由が200文字を超える長さのパス。 */
const PROJECTS_PATH = `/home/u/.claude/projects/${'x'.repeat(200)}.md`

describe('mod の拒否の記録', () => {
  test('guard が止めた呼び出しを mod 名と理由の先頭200文字つきで記録し、通した呼び出しは記録しない', async ($, on) => {
    const clock = mock.clock(on, { now: NOW })
    stubSession(on)
    const sent = stubEs(on)

    const reason = (await $.tool.call({ tool: 'Write', file_path: PROJECTS_PATH, content: 'x', agentId: 'a1' } as never)).deny ?? ''
    expect((await $.tool.call({ tool: 'Read', file_path: '/w/repo/a.ts' } as never)).result).toBe('ran')
    await clock.advance(1000)

    expect(sent.templates).toEqual(['GET', 'PUT'])
    expect(sent.docs).toHaveLength(1)
    expect(sent.docs[0]).toMatchObject({
      '@timestamp': '2026-10-22T05:00:00.000Z',
      mod: 'guard-write',
      tool: 'Write',
      session_id: 's1',
      agent_id: 'a1',
      project: 'repo',
      reason: reason.slice(0, 200),
    })
    expect(reason.length).toBeGreaterThan(200)
  })

  test('Elasticsearch が落ちていても拒否の結果は変えない', async ($, on) => {
    const clock = mock.clock(on, { now: NOW })
    stubSession(on)
    on('http.fetch', () => ({ deny: 'refused' }))

    const result = await $.tool.call({ tool: 'Write', file_path: PROJECTS_PATH, content: 'x' } as never)
    await clock.advance(1000)

    expect(result.deny).toContain('projects')
  })
})
