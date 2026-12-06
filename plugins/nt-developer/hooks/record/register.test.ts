import type { On } from 'claude-code'
import { describe, expect, test, type Engine } from 'claude-code/testing'
import { ran, recordState, stubEngine } from '../testing'
import { modelSwitchLog } from './model-switch'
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
    await $.tool.call({ tool: 'Skill', skill: 'nt-developer:plan' })
    await $.tool.call({ tool: 'Skill', skill: 'review', agentId: 'agent-1' } as never)
    expect(written.get('skills')).toEqual([{ skill: 'nt-developer:plan', turn: 0 }, { agentId: 'agent-1', skill: 'review', turn: 0 }])
  })

  const runCommand = ($: Engine, command: string) =>
    $.command.run({ command, args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } })

  test('スラッシュコマンドの skill を積み、組み込みのコマンドと mod のコマンドは積まない', async ($, on) => {
    const written = recordState(on)
    answerTools(on)
    on('process.run', () => ran())
    on('command.list', () => ({
      value: [
        { name: 'nt-developer:plan', description: '', source: 'plugin', plugin: 'nt-developer' },
        { name: 'review', description: '', source: 'builtin' },
      ],
    }))
    on('command.run', () => ({ text: '' }))
    await runCommand($, 'nt-developer:plan')
    await runCommand($, 'review')
    await runCommand($, 'deep-review')
    expect(written.get('skills')).toEqual([{ skill: 'nt-developer:plan', typed: true, turn: 0 }])
  })

  test('記録を書けなくてもツールの結果はそのまま返す', async ($, on) => {
    on('state.set', () => ({ deny: '書けない' }))
    answerTools(on, () => ({ result: 'Launching skill: nt-developer:plan' }))
    const result = await $.tool.call({ tool: 'Skill', skill: 'nt-developer:plan' })
    expect(result.result).toBe('Launching skill: nt-developer:plan')
  })

  test('失敗した Skill ツールは積まない', async ($, on) => {
    const written = recordState(on)
    answerTools(on, () => failed)
    await $.tool.call({ tool: 'Skill', skill: 'nt-developer:plan' })
    expect(written.has('skills')).toBe(false)
  })
})

describe('Read', () => {
  test('範囲を指定しない Read のパスだけを積む', async ($, on) => {
    const written = recordState(on)
    answerTools(on)
    await $.tool.call({ tool: 'Read', file_path: '/r/a.md' })
    await $.tool.call({ tool: 'Read', file_path: '/r/b.md', offset: 10 })
    await $.tool.call({ tool: 'Read', file_path: '/r/c.md', limit: 5 })
    await $.tool.call({ tool: 'Read', file_path: '/r/d.pdf', pages: '1-3' })
    expect(written.get('reads')).toEqual([{ filePath: '/r/a.md' }])
  })

  test('失敗した Read は積まない', async ($, on) => {
    const written = recordState(on)
    answerTools(on, () => failed)
    await $.tool.call({ tool: 'Read', file_path: '/r/a.md' })
    expect(written.has('reads')).toBe(false)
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

  test('plan_confirm が出した確定の質問は plan-confirm の札で積む', async ($, on) => {
    const written = recordState(on)
    stubEngine(on)
    on('env.get', () => ({ value: undefined }))
    on('session.cwd', () => ({ value: '/repo' }))
    on('tool.call', ($, e) => {
      const question = (e as { questions?: { question: string }[] }).questions?.[0]?.question ?? ''

      return { result: { questions: [], answers: { [question]: '確定する' } } } as never
    })
    await $.tool.call({ tool: 'mcp__nt-developer__plan_confirm', background: '理由', changes: '- 出る。', url: 'https://x/1' } as never)
    const [record] = written.get('questions') as { questions: string[]; answers: Record<string, string>; source?: string }[]
    expect(record?.source).toBe('plan-confirm')
    expect(Object.values(record?.answers ?? {})).toEqual(['確定する'])
  })

  test('拒否された質問は積まない', async ($, on) => {
    const written = recordState(on)
    answerTools(on, () => ({ deny: '止めた' }))
    await $.tool.call(ask as never)
    expect(written.has('questions')).toBe(false)
  })
})

describe('Bash', () => {
  const bash = (stdout: string, gitOperation?: unknown) => ({ result: { stdout, stderr: '', interrupted: false, ...(gitOperation ? { gitOperation } : {}) } })

  test('成功したコマンドを gitOperation と一緒に積む', async ($, on) => {
    const written = recordState(on)
    const commit = { commit: { sha: 'abc1234', kind: 'committed', branch: 'main' } }
    answerTools(on, () => bash('[main abc1234] 直す', commit))
    await $.tool.call({ tool: 'Skill', skill: 'implement' })
    await $.tool.call({ tool: 'Skill', skill: 'commit' })
    await $.tool.call({ tool: 'Bash', command: 'git commit -m 直す' })
    expect(written.get('bashCommands')).toEqual([{ command: 'git commit -m 直す', turn: 0, gitOperation: commit }])
  })

  test('gitOperation の無いコマンドはコマンドだけを積む', async ($, on) => {
    const written = recordState(on)
    answerTools(on, () => bash('a.md'))
    await $.tool.call({ tool: 'Bash', command: 'ls' })
    expect(written.get('bashCommands')).toEqual([{ command: 'ls', turn: 0 }])
  })

  test('失敗したコマンドは failed を付けて積む', async ($, on) => {
    const written = recordState(on)
    answerTools(on, () => failed)
    await $.tool.call({ tool: 'Bash', command: 'false' })
    expect(written.get('bashCommands')).toEqual([{ command: 'false', failed: true, turn: 0 }])
  })

  test('拒否されたコマンドは積まない', async ($, on) => {
    const written = recordState(on)
    answerTools(on, () => ({ deny: '止めた' }))
    await $.tool.call({ tool: 'Bash', command: 'git push' })
    expect(written.has('bashCommands')).toBe(false)
  })

  test('上限を超えたら古いものから捨て、最後の1件は残す', () => {
    const records = [{ command: 'a'.repeat(10), turn: 0 }, { command: 'b'.repeat(10), turn: 0 }, { command: 'c'.repeat(10), turn: 0 }]
    const one = JSON.stringify([records[0]]).length
    expect(keepWithinLimit(records, one * 3)).toEqual(records)
    expect(keepWithinLimit(records, one * 2)).toEqual(records.slice(1))
    expect(keepWithinLimit(records, 1)).toEqual(records.slice(2))
  })
})

describe('モデルの切り替え', () => {
  test('OTLP のログに前後のモデルとセッションを載せる', () => {
    const log = JSON.stringify(modelSwitchLog('s1', 'claude-opus', 'claude-sonnet', 1_000))
    expect(log).toContain('"from_model"')
    expect(log).toContain('claude-sonnet')
    expect(log).toContain('"timeUnixNano":"1000000000"')
  })
})
