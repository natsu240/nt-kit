import type { On } from 'claude-code'
import { describe, expect, test, type Engine } from 'claude-code/testing'
import { ran, recordState, stubEngine } from '../testing'
import { keepWithinLimit } from './register'

const failed = { isError: true, result: 'Error: 失敗', text: 'Error: 失敗' } as const

/** ツールの答えを返す。answer が無ければ空の成功にする。 */
function answerTools(on: On, answer: (tool: string) => unknown = () => ({ result: '' })) {
  stubEngine(on)
  on('env.get', () => ({ value: undefined }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('tool.call', ($, e) => answer(e.tool) as never)
}

describe('skill の起動', () => {
  test('Skill ツールで起動した skill を名前のまま積み、サブエージェントでは agentId を付ける', async ($, on) => {
    const written = recordState(on)
    answerTools(on)
    await $.tool.call({ tool: 'Skill', skill: 'nt-developer:commit' })
    await $.tool.call({ tool: 'Skill', skill: 'pr', agentId: 'agent-1' } as never)
    expect(written.get('skills')).toEqual([{ skill: 'nt-developer:commit' }, { agentId: 'agent-1', skill: 'pr' }])
  })

  const runCommand = ($: Engine, command: string) =>
    $.command.run({ command, args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } })

  test('スラッシュコマンドの skill を積み、組み込みのコマンドは積まない', async ($, on) => {
    const written = recordState(on)
    answerTools(on)
    on('process.run', () => ran())
    on('command.list', () => ({
      value: [
        { name: 'nt-developer:commit', description: '', source: 'plugin', plugin: 'nt-developer' },
        { name: 'review', description: '', source: 'builtin' },
      ],
    }))
    on('command.run', () => ({ text: '' }))
    await runCommand($, 'nt-developer:commit')
    await runCommand($, 'review')
    expect(written.get('skills')).toEqual([{ skill: 'nt-developer:commit' }])
  })

  test('起動した skill は再開で戻るよう会話と一緒に残し、Bash は残さない', async ($, on) => {
    const lasts = new Map<string, unknown>()
    on('state.set', async ($, e, next) => {
      lasts.set(e.key, e.lasts)

      return next(e)
    })

    answerTools(on)
    on('process.run', () => ran())
    on('command.list', () => ({ value: [{ name: 'nt-developer:commit', description: '', source: 'plugin', plugin: 'nt-developer' }] }))
    on('command.run', () => ({ text: '' }))
    await $.tool.call({ tool: 'Skill', skill: 'nt-developer:commit' })
    expect(lasts.get('skills')).toBe('transcript')
    lasts.delete('skills')
    await runCommand($, 'nt-developer:commit')
    expect(lasts.get('skills')).toBe('transcript')
    await $.tool.call({ tool: 'Bash', command: 'ls' })
    expect([lasts.has('bashCommands'), lasts.get('bashCommands')]).toEqual([true, undefined])
  })

  test('記録を書けなくてもツールの結果はそのまま返す', async ($, on) => {
    on('state.set', () => ({ deny: '書けない' }))
    answerTools(on, () => ({ result: 'Launching skill: nt-developer:commit' }))
    const result = await $.tool.call({ tool: 'Skill', skill: 'nt-developer:commit' })
    expect(result.result).toBe('Launching skill: nt-developer:commit')
  })

  test('失敗した Skill ツールは積まない', async ($, on) => {
    const written = recordState(on)
    answerTools(on, () => failed)
    await $.tool.call({ tool: 'Skill', skill: 'nt-developer:commit' })
    expect(written.has('skills')).toBe(false)
  })
})

describe('AskUserQuestion', () => {
  const ask = { tool: 'AskUserQuestion', questions: [{ question: '方式はどれ？', header: '方式', multiSelect: false, options: [{ label: 'A' }, { label: 'B' }] }] } as const

  test('質問文と回答を積む', async ($, on) => {
    const written = recordState(on)
    answerTools(on, () => ({ result: { questions: ask.questions, answers: { '方式はどれ？': 'A' } } }))
    await $.tool.call(ask as never)
    expect(written.get('questions')).toEqual([{ questions: ['方式はどれ？'], answers: { '方式はどれ？': 'A' }, turn: 0 }])
  })

  test('拒否された質問は積まない', async ($, on) => {
    const written = recordState(on)
    answerTools(on, () => ({ deny: '止めた' }))
    await $.tool.call(ask as never)
    expect(written.has('questions')).toBe(false)
  })
})

describe('Bash', () => {
  const bash = (stdout: string) => ({ result: { stdout, stderr: '', interrupted: false } })

  test('成功したコマンドを積む', async ($, on) => {
    const written = recordState(on)
    answerTools(on, () => bash('a.md'))
    await $.tool.call({ tool: 'Bash', command: 'ls' })
    expect(written.get('bashCommands')).toEqual([{ command: 'ls' }])
  })

  test('失敗したコマンドは failed を付けて積む', async ($, on) => {
    const written = recordState(on)
    answerTools(on, () => failed)
    await $.tool.call({ tool: 'Bash', command: 'false' })
    expect(written.get('bashCommands')).toEqual([{ command: 'false', failed: true }])
  })

  test('拒否されたコマンドは積まない', async ($, on) => {
    const written = recordState(on)
    answerTools(on, () => ({ deny: '止めた' }))
    await $.tool.call({ tool: 'Bash', command: 'git push' })
    expect(written.has('bashCommands')).toBe(false)
  })

  test('上限を超えたら古いものから捨て、最後の1件は残す', () => {
    const records = [{ command: 'a'.repeat(10) }, { command: 'b'.repeat(10) }, { command: 'c'.repeat(10) }]
    const one = JSON.stringify([records[0]]).length
    expect(keepWithinLimit(records, one * 3)).toEqual(records)
    expect(keepWithinLimit(records, one * 2)).toEqual(records.slice(1))
    expect(keepWithinLimit(records, 1)).toEqual(records.slice(2))
  })
})
