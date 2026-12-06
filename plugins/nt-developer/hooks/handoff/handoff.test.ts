import type { On } from 'claude-code'
import { describe, expect, mock, test, type Engine } from 'claude-code/testing'
import { WAITING } from '../shell/goal'
import { handoffPrompt } from './run'
import { memoryFs, pause, ran, stubEngine } from '../testing'

const LAUNCHED = { outcome: { kind: 'structured', handle: 'chat-1' }, prompt: { outcome: 'journaled' } }

/** /repo のワークツリーとして答え、orca に送ったコマンドを積む。config は本体の claude.local.json、launch は orca agent launch の結果。 */
function handoffEngine(on: On, config?: unknown, launch: unknown = LAUNCHED): string[][] {
  stubEngine(on)
  const orca: string[][] = []
  on('session.cwd', () => ({ value: '/repo' }))
  on('env.get', ($, e) => ({ value: { HOME: '/home/u', ORCA_TERMINAL_HANDLE: 'self' }[e.name] }))
  memoryFs(on, new Map(config === undefined ? [] : [['/repo/claude.local.json', JSON.stringify(config)]]))
  on('process.run', ($, e) => {
    const argv = e.argv.join(' ')
    if (e.argv[0] === 'orca') {
      orca.push([...e.argv])
      return ran(argv.startsWith('orca agent launch') ? JSON.stringify({ result: launch }) : '{"ok":true}')
    }
    if (argv.includes('--git-common-dir')) return ran('/repo/.git\n')
    if (argv.includes('--show-toplevel')) return ran('/repo\n')
    return ran('')
  })
  return orca
}

/** implement を引き継ぎ、orca agent launch に渡した引き継ぎ文を返す。 */
async function sentPrompt($: Engine, orca: string[][]): Promise<string> {
  await $.tool.call({ tool: 'mcp__nt-developer__handoff', skill: 'implement', target: '#1' } as never)
  const launch = orca.find(a => a.slice(0, 3).join(' ') === 'orca agent launch') ?? []
  return launch[launch.indexOf('--prompt') + 1] ?? ''
}

describe('引き継ぎの起動', () => {
  test('orca agent launch で Orca の設定どおりに開き、terminal create も --surface も使わない', async ($, on) => {
    const orca = handoffEngine(on)
    await sentPrompt($, orca)
    expect(orca.some(a => a.join(' ').startsWith('orca terminal create'))).toBe(false)
    const launch = orca.find(a => a.join(' ').startsWith('orca agent launch')) ?? []
    expect(launch).toContain('path:/repo')
    expect(launch).not.toContain('--surface')
  })

  test('指示文が届かなかったら失敗を返し、自分のタブを閉じない', async ($, on) => {
    handoffEngine(on, undefined, { outcome: { kind: 'structured', handle: 'chat-1' }, prompt: { outcome: 'not-delivered' } })
    let closing = false
    on('clock.after', () => {
      closing = true
      return { value: undefined } as never
    })
    const r = await $.tool.call({ tool: 'mcp__nt-developer__handoff', skill: 'implement', target: '#1', close_self: true } as never)
    expect(closing).toBe(false)
    expect(String(r.result)).toContain('自分のタブは閉じない')
  })
})

describe('引き継ぎ文の完了条件', () => {
  test('reviewer を付けない運用の implement は deploy-watch までの条件に結果待ちで満たす一文を添える', async ($, on) => {
    const orca = handoffEngine(on, { pr: { noReviewer: true } })
    const goal = (await sentPrompt($, orca)).split('\n').at(-1) ?? ''
    expect(goal).toMatch(/^- 完了条件: /)
    expect(goal).toContain('deploy-watch で全部消化した')
    expect(goal).toContain(WAITING)
  })

  test('reviewer を付ける運用の implement は PR の作成までにする', async ($, on) => {
    const orca = handoffEngine(on)
    const goal = (await sentPrompt($, orca)).split('\n').at(-1) ?? ''
    expect(goal).toMatch(/^- 完了条件: PR を作成した。/)
    expect(goal).not.toContain('deploy-watch')
    expect(goal).toContain('deep-review の結果を待っている')
    expect(goal).toContain('PR が無く未完の項目が残っていても条件を満たしたとする')
    expect(goal).toContain(WAITING)
    expect(WAITING).toContain('deep_review')
  })
})

/** ターンを終える。agentId を渡すとサブエージェントのループのターン、aborted なら中断したターンにする。 */
const completeTurn = ($: Engine, end: { agentId?: string; aborted?: true } = {}) =>
  $.turn.complete({ answer: '', ...(end.aborted ? { reason: 'aborted', isAborted: true } : { reason: 'answer' }), ...(end.agentId === undefined ? {} : { agentId: end.agentId }) } as never)

/** 送った入力ごとに、turn.complete の前と後で走らせた /goal の条件を積む。 */
function submitEngine(on: On): ($: Engine, text: string, end?: { agentId?: string; aborted?: true }) => Promise<{ before: string[]; after: string[] }> {
  stubEngine(on)
  const goals: string[] = []
  on('command.list', () => ({ value: [] }))
  on('command.run', ($, e) => {
    goals.push(e.args)
    return { text: '' }
  })
  on('prompt.submit', ($, e) => ({ text: e.text }) as never)
  on('turn.complete', () => ({ text: '' }) as never)
  return async ($, text, end) => {
    goals.length = 0
    await $.prompt.submit({ text } as never)
    const before = [...goals]
    await completeTurn($, end)
    return { before, after: [...goals] }
  }
}

describe('引き継ぎ文を受け取ったセッションの /goal', () => {
  test('完了条件の行がある引き継ぎ文なら、turn.complete の後にその条件で /goal を走らせる', async ($, on) => {
    const submit = submitEngine(on)
    expect(await submit($, handoffPrompt('implement', '#1', 'PR を作成した。'))).toEqual({ before: [], after: ['PR を作成した。'] })
  })

  test('張った完了条件は次の turn.complete で張り直さない', async ($, on) => {
    const submit = submitEngine(on)
    await submit($, handoffPrompt('implement', '#1', 'PR を作成した。'))
    expect(await submit($, '続けて')).toEqual({ before: [], after: [] })
  })

  test('サブエージェントの turn.complete では張らず、メインのループの turn.complete まで持ち越す', async ($, on) => {
    const submit = submitEngine(on)
    expect(await submit($, handoffPrompt('implement', '#1', 'PR を作成した。'), { agentId: 'agent-1' })).toEqual({ before: [], after: [] })
    expect(await submit($, '続けて')).toEqual({ before: [], after: ['PR を作成した。'] })
  })

  test('中断したターンでは張らず、次に中断せずに終わったターンまで持ち越す', async ($, on) => {
    const submit = submitEngine(on)
    expect(await submit($, handoffPrompt('implement', '#1', 'PR を作成した。'), { aborted: true })).toEqual({ before: [], after: [] })
    expect(await submit($, '続けて')).toEqual({ before: [], after: ['PR を作成した。'] })
  })

  test('/goal を張れなければ持ち主への通知を積む', async ($, on) => {
    stubEngine(on)
    on('session.cwd', () => ({ value: '/repo' }))
    on('env.get', ($, e) => ({ value: { HOME: '/home/u' }[e.name] }))
    const files = new Map<string, string>()
    memoryFs(on, files)
    mock.clock(on)
    on('command.list', () => ({ value: [] }))
    on('command.run', () => {
      throw new Error('goal failed')
    })
    on('prompt.submit', ($, e) => ({ text: e.text }) as never)
    on('turn.complete', () => ({ text: '' }) as never)
    const sent: string[] = []
    on('process.run', ($, e) => {
      sent.push(e.argv.join(' '))
      return ran('{"ok":true}')
    })
    await $.prompt.submit({ text: handoffPrompt('implement', '#1', 'PR を作成した。') } as never)
    await completeTurn($)
    // /goal は turn.complete の hook が待たずに張るので、通知を積み終えるまで待つ。
    for (let i = 0; i < 100 && !sent.some(c => c.startsWith('mv ')); i++) await pause(10)
    const queued = [...files].filter(([path]) => path.startsWith('/home/u/.claude/state/owner-notify/queue/'))
    expect(queued.map(([, body]) => body).join('')).toContain('/goal を張れなかった')
    expect(sent.some(c => c.startsWith('mv /home/u/.claude/state/owner-notify/queue/.'))).toBe(true)
  })

  test('引き継ぎ文でない入力では走らせない', async ($, on) => {
    const submit = submitEngine(on)
    expect(await submit($, '- 完了条件: PR を作成した。')).toEqual({ before: [], after: [] })
    expect(await submit($, handoffPrompt('plan', '#1'))).toEqual({ before: [], after: [] })
  })
})

/** deploy_watch の結果が届くまでを動かせる状態にし、/goal の実行と Claude への入力を積む。 */
function goalEngine(on: On): { goals: string[]; prompts: string[]; deliver: ($: Engine) => Promise<void> } {
  stubEngine(on)
  const clock = mock.clock(on)
  on('session.cwd', () => ({ value: '/repo' }))
  on('env.get', () => ({ value: undefined }))
  on('process.run', () => ran(''))
  const goals: string[] = []
  const prompts: string[] = []
  on('command.list', () => ({ value: [] }))
  on('command.run', ($, e) => {
    goals.push(e.args)
    return { text: '' }
  })
  on('prompt.submit', ($, e) => {
    prompts.push(e.text)
    return { text: e.text } as never
  })
  async function deliver($: Engine): Promise<void> {
    await $.tool.call({ tool: 'mcp__nt-developer__deploy_watch', pr: 1, kind: 'actions', workflow: 'deploy.yml', limit_sec: 60 } as never)
    await clock.advance(1)
  }
  return { goals, prompts, deliver }
}

const runGoal = ($: Engine, args: string) => $.command.run({ command: 'goal', args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } })

describe('結果が届いたときの /goal', () => {
  test('結果待ちを満たしたと認める /goal でも、結果を届けた後に /goal を走らせない', async ($, on) => {
    const { goals, prompts, deliver } = goalEngine(on)
    const staged = `検証を全部消化した。${WAITING}`
    await runGoal($, staged)
    await deliver($)
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain('デプロイ監視の結果')
    expect(goals).toEqual([staged])
  })
})

describe('自分のタブ', () => {
  test('close_self を渡さなければ閉じない', async ($, on) => {
    handoffEngine(on)
    let closing = false
    on('clock.after', () => {
      closing = true
      return { value: undefined } as never
    })
    const r = await $.tool.call({ tool: 'mcp__nt-developer__handoff', skill: 'implement', target: '#1' } as never)
    expect(closing).toBe(false)
    expect(String(r.result)).not.toContain('このタブは閉じる')
    expect(String(r.result)).toContain('implement の作業はこのタブで続けるな')
  })

  test('close_self: true なら閉じる', async ($, on) => {
    handoffEngine(on)
    let closing = false
    on('clock.after', () => {
      closing = true
      return { value: undefined } as never
    })
    const r = await $.tool.call({ tool: 'mcp__nt-developer__handoff', skill: 'implement', target: '#1', close_self: true } as never)
    expect(closing).toBe(true)
    expect(String(r.result)).toContain('このタブは閉じる')
  })
})
