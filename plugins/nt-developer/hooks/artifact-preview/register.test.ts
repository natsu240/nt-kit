import { describe, expect, mock, test } from 'claude-code/testing'
import { artifactFiles, stubEngine } from '../testing'

describe('artifact_preview', () => {
  test('HTML のフォルダを配るサーバーを起動して URL を返し、stop で止める', async ($, on) => {
    stubEngine(on)
    const spawned: string[][] = []
    on('process.spawn', async function* ($: unknown, e: { argv: readonly string[] }) {
      spawned.push([...e.argv])
      await new Promise(() => undefined)
      return { code: 0, signal: null }
    } as never)
    on('tool.call', () => ({ result: '' }) as never)
    const call = (input: Record<string, unknown>) => $.tool.call({ tool: 'mcp__nt-developer__artifact_preview', ...input } as never)

    expect((await call({ path: '/s/verify.html' })).result).toBe('確認用の URL: http://localhost:8931/verify.html')
    expect(spawned[0]?.[0]).toBe('node')
    expect(spawned[0]?.[1]).toMatch(/\/hooks\/artifact-preview\/server\.mjs$/)
    expect(spawned[0]?.slice(2)).toEqual(['8931', '/s'])
    expect((await call({ stop: true })).result).toBe('確認用サーバーを止めた')
    expect((await call({ stop: true })).result).toBe('動いている確認用サーバーは無い')
    expect((await call({ path: 'verify.html' })).result).toContain('絶対パス')
  })

  test('data で起動したサーバーが JSON を書き換えたと知らせると、HTML を組み立て直して結果をサーバーへ返す', async ($, on) => {
    stubEngine(on)
    const clock = mock.clock(on)
    const files = new Map<string, string>()
    const figure = (x: number) => ({ title: '図', width: 400, height: 200, nodes: [{ id: 'a', x, y: 0, label: 'a' }] })
    files.set('/s/page.json', JSON.stringify({ type: 'diagram', title: 't', figures: [figure(0)] }))
    const spawned: string[][] = []
    let notify = () => undefined as void
    artifactFiles(on, files, async function* (argv) {
      spawned.push([...argv])
      await new Promise<void>(resolve => (notify = resolve))
      files.set('/s/page.json', JSON.stringify({ type: 'diagram', title: 't', figures: [figure(80)] }))
      yield { stream: 'stdout', text: 'saved\n' }
    })
    const reported: { url: string; body?: string }[] = []
    on('http.fetch', ($, e) => {
      reported.push({ url: e.url, body: (e.init?.body as string | undefined) })
      return { value: { ok: true, status: 200, text: 'ok' } as never }
    })
    on('tool.call', () => ({ result: '' }) as never)

    await $.tool.call({ tool: 'mcp__nt-developer__artifact_preview', data: '/s/page.json' } as never)
    expect(spawned[0]?.slice(2)).toEqual(['8931', '/s', '/s/page.json'])
    expect(files.get('/s/page.html')).toContain('x="0" y="0" width="160"')
    notify()
    await clock.settle()
    expect(files.get('/s/page.html')).toContain('x="80" y="0" width="160"')
    expect(reported).toEqual([{ url: 'http://127.0.0.1:8931/__built', body: '{"ok":true}' }])
    await $.tool.call({ tool: 'mcp__nt-developer__artifact_preview', stop: true } as never)
  })
})
