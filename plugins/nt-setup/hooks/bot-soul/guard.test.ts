import { describe, expect, mock, test, type Engine } from 'claude-code/testing'
import { soulFolder } from './guard'

async function write($: Engine, tool: string, path: string): Promise<string | undefined> {
  return (await $.tool.call({ tool, file_path: path, content: 'x', old_string: 'a', new_string: 'b' } as never)).deny
}

describe('Orca の bot の SOUL.md', () => {
  test('Write・Edit・MultiEdit での書き込みを止め、正本の場所を伝える', async ($, on) => {
    mock.env(on, { HOME: '/home/u' })
    on('tool.call', () => ({ result: '' }) as never)
    for (const tool of ['Write', 'Edit', 'MultiEdit']) {
      expect([tool, await write($, tool, '/home/u/.orca/bots/x/SOUL.md')]).toEqual([tool, expect.stringContaining('bots/x/SOUL.md')])
    }

    expect(await write($, 'Edit', '~/.orca/bots/x/SOUL.md')).toBeDefined()
  })

  test('記憶・リポジトリの正本・ほかの SOUL.md・読むだけのツールは止めない', async ($, on) => {
    mock.env(on, { HOME: '/home/u' })
    on('tool.call', () => ({ result: '' }) as never)
    for (const path of [
      '/home/u/.orca/bots/x/MEMORY.md',
      '/home/u/.orca/bots/x/memory/a.md',
      '/code/nt-kit/plugins/nt-setup/skills/setup/bots/x/SOUL.md',
      '/home/u/SOUL.md',
      '/home/u/.orca/bots/x/sub/SOUL.md',
      '/other/.orca/bots/x/SOUL.md',
    ]) {
      expect([path, await write($, 'Write', path)]).toEqual([path, undefined])
    }

    expect(await write($, 'Read', '/home/u/.orca/bots/x/SOUL.md')).toBeUndefined()
  })

  test('HOME が取れなければ判定しない', () => {
    expect(soulFolder('/.orca/bots/x/SOUL.md', '')).toBeUndefined()
  })

  test('.. で bots の外へ出るパスは bot の SOUL.md とみなさない', () => {
    expect(soulFolder('/home/u/.orca/bots/../SOUL.md', '/home/u')).toBeUndefined()
  })
})
