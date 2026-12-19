import { describe, expect, test } from 'claude-code/testing'
import { prBodyRuleDenial } from '../guard-bash/pr-rules'
import { captureSection, handWrittenCaptureSection, withCaptureSection } from '../shell/pr-body'
import { memoryFs, ran, stubEngine } from '../testing'

const BUILT = captureSection([
  { what: 'ログイン画面 | 375px', before: '/s/before-01.png', after: '/s/after-01.png' },
  { what: '一覧\nの空表示', before: '/s/before-02.png', after: '/s/after-02.png' },
])
const HAND = '## 画面のキャプチャ\n\n### ログイン画面\n\n![変更前](/s/before-01.png)\n![変更後](/s/after-01.png)\n'

describe('画面のキャプチャ節', () => {
  test('実装前後の表を details で畳み、セルの改行と | を崩さない', () => {
    expect(BUILT).toBe(
      [
        '## 画面のキャプチャ',
        '',
        '<details><summary>実装前後のキャプチャ（2 件）</summary>',
        '',
        '| 番号 | 何を確認したか | 実装前 | 実装後 |',
        '|---|---|---|---|',
        '| 1 | ログイン画面 \\| 375px | ![実装前 1](/s/before-01.png) | ![実装後 1](/s/after-01.png) |',
        '| 2 | 一覧 の空表示 | ![実装前 2](/s/before-02.png) | ![実装後 2](/s/after-02.png) |',
        '',
        '</details>',
      ].join('\n'),
    )
  })

  test('節があれば次の節を残して差し替え、無ければ末尾に足す', () => {
    expect(withCaptureSection(`## 変更概要\n\nx\n\n${HAND}\n## 懸念点\n\ny\n`, BUILT)).toBe(`## 変更概要\n\nx\n\n${BUILT}\n\n## 懸念点\n\ny\n`)
    expect(withCaptureSection(`## 変更概要\n\nx\n\n${HAND}`, BUILT)).toBe(`## 変更概要\n\nx\n\n${BUILT}\n`)
    expect(withCaptureSection('## 変更概要\n\nx\n', BUILT)).toBe(`## 変更概要\n\nx\n\n${BUILT}\n`)
  })

  test('組んだ表（上げた後の URL も）・節の無い本文・コードブロックの中の見出しは手書きとみなさない', () => {
    expect(handWrittenCaptureSection(`## 変更概要\n\nx\n\n${BUILT}\n`)).toBe(false)
    expect(handWrittenCaptureSection(BUILT.replaceAll(/\(\/s\/[a-z0-9-]+\.png\)/g, '(https://github.com/user-attachments/assets/9e09b785)'))).toBe(false)
    expect(handWrittenCaptureSection(`${BUILT}\n' && echo done`)).toBe(false)
    expect(handWrittenCaptureSection('## 変更概要\n\nx\n')).toBe(false)
    expect(handWrittenCaptureSection(`\`\`\`\n${HAND}\`\`\`\n`)).toBe(false)
  })

  test('見出しと画像を並べただけ・件数の合わない表・表の後に足した画像は手書きとみなす', () => {
    expect(handWrittenCaptureSection(HAND)).toBe(true)
    expect(handWrittenCaptureSection(BUILT.replace('（2 件）', '（3 件）'))).toBe(true)
    expect(handWrittenCaptureSection(BUILT.replace('</details>', '![追加](/s/x.png)\n\n</details>'))).toBe(true)
    expect(handWrittenCaptureSection('## 画面のキャプチャ\n\n![変更前](/s/a.png)\n')).toBe(true)
  })
})

describe('手書きのキャプチャ節の検査', () => {
  const check = (command: string, files: Record<string, string> = {}) => {
    const $ = { fs: { read: async (path: string) => files[path] ?? Promise.reject(new Error('ENOENT')) } } as never

    return prBodyRuleDenial($, { command, stripped: command, cwd: '/repo' })
  }

  test('gh pr create・edit の本文に手書きの節があれば pr_captures を案内して止める', async () => {
    expect(await check('gh pr edit 7 --body-file /repo/b.md', { '/repo/b.md': HAND })).toContain('mcp__nt-developer__pr_captures')
    expect(await check('gh pr create --base main --title t --body-file /repo/b.md', { '/repo/b.md': HAND })).toContain('mcp__nt-developer__pr_captures')
  })

  test('組んだ表のままの本文・節の無い本文・本文を書かないコマンドは通す', async () => {
    expect(await check('gh pr edit 7 --body-file /repo/b.md', { '/repo/b.md': `## 変更概要\n\nx\n\n${BUILT}\n` })).toBeUndefined()
    expect(await check('gh pr edit 7 --body-file /repo/b.md', { '/repo/b.md': '## 変更概要\n\nx\n' })).toBeUndefined()
    expect(await check('gh pr comment 7 --body-file /repo/b.md', { '/repo/b.md': HAND })).toBeUndefined()
  })
})

describe('pr_captures', () => {
  test('pr_create の本文に手書きの節があれば、push も作成もせずに pr_captures を案内する', async ($, on) => {
    stubEngine(on)
    const runs: string[] = []
    on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
    on('session.cwd', () => ({ value: '/repo' }))
    on('clock.now', () => ({ value: 1 }))
    memoryFs(on, new Map())
    on('process.run', ($, e) => {
      runs.push(e.argv.join(' '))
      return e.argv.includes('--show-toplevel') ? ran('/repo\n') : ran('')
    })
    on('tool.call', () => ({ result: '' }) as never)
    const result = await $.tool.call({ tool: 'mcp__nt-developer__pr_create', title: 't', body: `## 変更概要\n\nx\n\n${HAND}`, base: 'main', draft: true } as never)

    expect(String(result.result)).toContain('mcp__nt-developer__pr_captures')
    expect(runs.some(r => r.includes(' push ') || r.includes('pr create'))).toBe(false)
  })

  test('本文の手書きの節を表に差し替え、画像を重ねずに添えて gh pr edit する', async ($, on) => {
    stubEngine(on)
    const files = new Map<string, string>()
    const runs: string[] = []
    on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
    on('session.cwd', () => ({ value: '/repo' }))
    on('clock.now', () => ({ value: 1 }))
    memoryFs(on, files)
    on('process.run', ($, e) => {
      const argv = e.argv.join(' ')
      runs.push(argv)
      if (argv.includes('--show-toplevel')) return ran('/repo\n')
      if (argv.startsWith('gh pr view 7 --json body')) return ran(`## 変更概要\n\nx\n\n${HAND}\n## 懸念点\n\ny\n\n`)
      if (argv.startsWith('gh pr edit')) return ran('https://github.com/o/r/pull/7\n')

      return ran('')
    })
    on('tool.call', () => ({ result: '' }) as never)
    const captures = [
      { what: 'ログイン画面', before: '/s/before-01.png', after: '/s/after-01.png' },
      { what: '一覧', before: '/s/before-01.png', after: '/s/after-02.png' },
    ]
    const result = await $.tool.call({ tool: 'mcp__nt-developer__pr_captures', pr: 7, captures } as never)

    expect(String(result.result)).toContain('2 件')
    const body = files.get('/home/u/.claude/state/pr-captures/1.md') ?? ''
    expect(body).toBe(`## 変更概要\n\nx\n\n${captureSection(captures)}\n\n## 懸念点\n\ny\n`)
    expect(runs).toContain('gh pr edit 7 --body-file /home/u/.claude/state/pr-captures/1.md --attach /s/before-01.png --attach /s/after-01.png --attach /s/after-02.png')
  })

  test('空白・括弧を含むパスと欠けた項目は gh を呼ばずに返す', async ($, on) => {
    stubEngine(on)
    const runs: string[] = []
    on('session.cwd', () => ({ value: '/repo' }))
    on('process.run', ($, e) => {
      runs.push(e.argv.join(' '))
      return e.argv.includes('--show-toplevel') ? ran('/repo\n') : ran('')
    })
    const call = (captures: unknown) => $.tool.call({ tool: 'mcp__nt-developer__pr_captures', pr: 7, captures } as never)

    expect(String((await call([{ what: 'a', before: '/s/a b.png', after: '/s/c(1).png' }])).result)).toContain('/s/a b.png、/s/c(1).png')
    expect(String((await call([{ what: 'a', before: '/s/a.png' }])).result)).toContain('what・before・after')
    expect(runs.some(r => r.startsWith('gh '))).toBe(false)
  })
})
