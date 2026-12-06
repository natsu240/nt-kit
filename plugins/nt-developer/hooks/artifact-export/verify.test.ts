import { describe, expect, test } from 'claude-code/testing'
import { ran, stubEngine } from '../testing'

const json = (result: unknown) => ran(JSON.stringify({ result }))

describe('artifact_verify', () => {
  test('html を渡すとタブを開いて検査し、閉じる', async ($, on) => {
    stubEngine(on)
    on('fs.read', ($, e) => (e.path.endsWith('/scripts/verify-svg.js') ? { value: '// 検査\n() => []\n' } : { deny: `ENOENT: ${e.path}` }) as never)
    on('clock.now', () => ({ value: 1 }))
    on('session.cwd', () => ({ value: '/w' }))
    const runs: string[][] = []
    on('process.run', ($, e) => {
      const argv = e.argv as string[]
      runs.push(argv)
      const sub = argv.slice(1, 4).join(' ')
      if (sub.startsWith('tab profile create')) return json({ profile: { id: 'f1' } })
      if (sub.startsWith('tab create')) return json({ browserPageId: 'p1' })
      if (argv[1] === 'eval') return ran('{"findings":[]}')

      return json({})
    })
    on('tool.call', () => ({ result: '' }) as never)
    await $.tool.call({ tool: 'Skill', skill: 'nt-developer:artifact' })

    const r = await $.tool.call({ tool: 'mcp__nt-developer__artifact_verify', html: '/s/a.html' } as never)

    expect(r.result).toBe('{"findings":[]}')
    expect(runs.find(a => a[1] === 'tab' && a[2] === 'create')).toContain('file:///s/a.html')
    expect(runs.map(a => a.slice(1, 4).join(' '))).toContain('tab close --page')
    expect(runs.map(a => a.slice(1, 4).join(' '))).toContain('tab profile delete')
  })
})
