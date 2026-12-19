import type { On } from 'claude-code'
import { describe, expect, mock, test, type Engine } from 'claude-code/testing'
import { bashMemoryFolders, memoryFolder } from './guard'

const HOME = '/home/u'
const BOT = `${HOME}/.orca/bots/notify`

function setUp(on: On, cwd = BOT): void {
  mock.env(on, { HOME })
  on('session.cwd', () => ({ value: cwd }))
  on('fs.read', ($, e) => {
    if (e.path.endsWith('/skills/setup/bots/notify/bot.json')) return { value: '{"name":"secretary","memory":false}' }
    if (e.path.endsWith('/skills/setup/bots/asst/bot.json')) return { value: '{"name":"assistant"}' }

    return { deny: 'ENOENT' }
  })
  on('tool.call', () => ({ result: '' }) as never)
}

const deny = async ($: Engine, input: Record<string, unknown>) => (await $.tool.call(input as never)).deny
const bash = ($: Engine, command: string) => deny($, { tool: 'Bash', command })

describe('memory: false の bot のメモリー', () => {
  test('Write・Edit・MultiEdit・NotebookEdit での MEMORY.md・memory/ への書き込みを止め、調べ方を伝える', async ($, on) => {
    setUp(on)
    for (const tool of ['Write', 'Edit', 'MultiEdit']) {
      for (const path of [`${BOT}/MEMORY.md`, `${BOT}/memory/topic.md`, 'MEMORY.md', '~/.orca/bots/notify/memory/a.md']) {
        const reason = await deny($, { tool, file_path: path, content: 'x', old_string: 'a', new_string: 'b' })
        expect([tool, path, reason]).toEqual([tool, path, expect.stringContaining('otel_search・session_read・doc_search')])
      }
    }

    expect(await deny($, { tool: 'NotebookEdit', notebook_path: `${BOT}/memory/a.ipynb`, new_source: 'x' })).toContain('メモリーを使わない')
  })

  test('Bash のリダイレクト・tee・sed -i・cp・mv・touch・mkdir での書き込みを止める', async ($, on) => {
    setUp(on)
    for (const command of [
      'echo x >> MEMORY.md',
      'echo x > "memory/a b.md"',
      'echo x 2>/dev/null >MEMORY.md',
      'echo x &> memory/log.md',
      'printf x | tee -a MEMORY.md',
      'sed -i "s/a/b/" MEMORY.md',
      "sed -i.bak 's/a/b/' memory/a.md",
      'cp /tmp/a.md memory/',
      'mv /tmp/a.md ./memory/a.md',
      'mv MEMORY.md /tmp/old.md',
      'touch MEMORY.md',
      'mkdir -p memory',
      `cd /tmp && echo x >> ${BOT}/MEMORY.md`,
      'echo x >> ~/.orca/bots/notify/memory/../MEMORY.md',
    ]) {
      expect([command, await bash($, command)]).toEqual([command, expect.stringContaining('メモリーを使わない')])
    }
  })

  test('読むだけ・forget・ほかの場所への書き込み・クォートの中の文字は止めない', async ($, on) => {
    setUp(on)
    for (const command of [
      'cat MEMORY.md',
      'grep -r foo memory/',
      'cp MEMORY.md /tmp/backup.md',
      "orca bot memory forget --fact 'old fact'",
      'echo "x > MEMORY.md" > /tmp/out.txt',
      'echo x 2>&1 | grep MEMORY.md',
      'sed "s/a/b/" MEMORY.md > /tmp/out.md',
      'touch /tmp/MEMORY.md',
      'echo memory > notes.md',
    ]) {
      expect([command, await bash($, command)]).toEqual([command, undefined])
    }

    expect(await deny($, { tool: 'Read', file_path: `${BOT}/MEMORY.md` })).toBeUndefined()
    expect(await deny($, { tool: 'Write', file_path: `${BOT}/SOUL-notes.md`, content: 'x' })).toBeUndefined()
  })

  test('定義で memory: false にしていない bot・定義の無い bot・リポジトリの中のメモリーは止めない', async ($, on) => {
    setUp(on, `${HOME}/.orca/bots/asst`)
    expect(await deny($, { tool: 'Write', file_path: 'MEMORY.md', content: 'x' })).toBeUndefined()
    expect(await bash($, 'echo x >> MEMORY.md')).toBeUndefined()
    expect(await bash($, `echo x >> ${HOME}/.orca/bots/other/MEMORY.md`)).toBeUndefined()
    expect(await deny($, { tool: 'Write', file_path: '/code/app/MEMORY.md', content: 'x' })).toBeUndefined()
  })

  test('HOME が取れない・bots の外へ出るパスは bot のメモリーとみなさない', () => {
    expect(memoryFolder('/.orca/bots/x/MEMORY.md', '/', '')).toBeUndefined()
    expect(memoryFolder(`${HOME}/.orca/bots/../MEMORY.md`, '/', HOME)).toBeUndefined()
    expect(memoryFolder(`${HOME}/.orca/bots/x/sub/MEMORY.md`, '/', HOME)).toBeUndefined()
    expect(bashMemoryFolders('echo x >> MEMORY.md', '/code/app', HOME)).toEqual([])
  })
})
