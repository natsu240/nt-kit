import type { On } from 'claude-code'
import { describe, expect, mock, test, type Engine } from 'claude-code/testing'
import { ran, stubEngine } from '../testing'
import { agentBashDenial, BROWSER_OPERATOR } from './readonly'

/** ツールの呼び出しに成功で答え、環境変数は unattended だけ渡す。 */
function agentEngine(on: On, unattended?: string) {
  stubEngine(on)
  on('env.get', ($, e) => ({ value: e.name === 'NT_UNATTENDED' ? unattended : undefined }))
  on('tool.call', () => ({ result: '' }) as never)
}

async function spawn($: Engine, input: Record<string, unknown>): Promise<string | undefined> {
  return (await $.tool.call({ tool: 'Agent', prompt: '調べろ', description: 'x', ...input } as never)).deny
}

describe('Agent の種類', () => {
  test('fork・標準のエージェント・未指定・専用のエージェント・Agent Teams は止めない', async ($, on) => {
    agentEngine(on)
    for (const type of ['fork', 'Explore', 'general-purpose', 'nt-developer:browser-operator', 'claude', 'Plan', 'statusline-setup', 'claude-code-guide']) {
      expect([type, await spawn($, { subagent_type: type, team_name: '' })]).toEqual([type, undefined])
    }
    expect(await spawn($, { prompt: '公式ドキュメントを調査して' })).toBeUndefined()
    expect(await spawn($, { subagent_type: 'Explore', team_name: 'research' })).toBeUndefined()
  })
})

describe('前で走らせる Agent', () => {
  /** Agent の呼び出しがエンジンへ届いたときの run_in_background を積む。 */
  function backgroundEngine(on: On): (boolean | undefined)[] {
    mock.clock(on)
    stubEngine(on)
    on('env.get', () => ({ value: undefined }))
    on('fs.read', () => ({ deny: 'ENOENT' }))
    on('fs.exists', () => ({ value: false }))
    on('fs.list', () => ({ value: [] }))
    on('process.run', () => ran('', 1))
    const passed: (boolean | undefined)[] = []
    on('tool.call', ($, e) => {
      passed.push((e as { run_in_background?: boolean }).run_in_background)
      return { result: '' } as never
    })

    return passed
  }

  test('人が見ているセッションのメインの false だけを裏へ回す', async ($, on) => {
    const passed = backgroundEngine(on)
    await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
    await spawn($, { subagent_type: 'Explore', run_in_background: false })
    await spawn($, { subagent_type: 'Explore', run_in_background: false, agentId: 'a1' })
    await spawn($, { subagent_type: 'Explore' })
    expect(passed).toEqual([true, false, undefined])
  })

  test('人が見ていないセッションは前で走らせる指定を変えない', async ($, on) => {
    const passed = backgroundEngine(on)
    await $.session.start({ cwd: '/tmp', surface: 'sdk', isInteractive: false } as never)
    await spawn($, { subagent_type: 'Explore', run_in_background: false })
    expect(passed).toEqual([false])
  })
})

describe('nt-developer の agent の Bash', () => {
  test('browser-operator は Issue の読み取りを通し、書き込みとリダイレクトを止める', () => {
    expect(agentBashDenial(BROWSER_OPERATOR, 'gh issue view 3 --json body')).toBeUndefined()
    expect(agentBashDenial(BROWSER_OPERATOR, 'gh issue edit 3 --body x')).toContain('browser-operator')
    expect(agentBashDenial(BROWSER_OPERATOR, 'echo x > a.md')).toContain('リダイレクト')
  })

  test('browser-operator の読み取りの書き方は止めない', () => {
    for (const command of [
      'cd /repo && git log --oneline -3',
      'gh api repos/o/r/contents/a.sh --jq .content | base64 -d | head',
      "git grep -n x origin/main -- a.php | awk -F: '$3>10' | tail",
      'wc -l $(find agents -type f) README.md cdk.json | sort -n',
      'F="/Users/u/Library/Application Support/x/index.d.ts"; wc -c "$F"',
      'for m in a b; do for s in c d; do ls $m/$s; done; done',
    ]) {
      expect([command, agentBashDenial(BROWSER_OPERATOR, command)]).toEqual([command, undefined])
    }
  })

  test('browser-operator の書き込みになる base64・awk は止める', () => {
    for (const command of ['base64 -o out.txt in.txt', `awk '{ print > "x.txt" }' a`, `awk 'BEGIN { system("rm a") }'`, 'wc -l $(touch a)']) {
      expect([command, agentBashDenial(BROWSER_OPERATOR, command) !== undefined]).toEqual([command, true])
    }
  })

  test('browser-operator は orca・mkdir と読み取りだけ通す', () => {
    expect(agentBashDenial(BROWSER_OPERATOR, 'orca snapshot --page p1 --json')).toBeUndefined()
    expect(agentBashDenial(BROWSER_OPERATOR, 'mkdir -p /s/shots && ls /s/shots')).toBeUndefined()
    expect(agentBashDenial(BROWSER_OPERATOR, 'sed -i s/a/b/ src/app.vue')).toContain('browser-operator')
  })


  test('nt-developer の agent でなければ止めない', () => {
    expect(agentBashDenial('Explore', 'rm -rf x')).toBeUndefined()
  })

  test('サブエージェントの種類で止め、メインと標準のエージェントは止めない', async ($, on) => {
    agentEngine(on)
    on('session.cwd', () => ({ value: '/repo' }))
    on('process.run', () => ran('', 1))
    on('agent.list', () => ({ value: [{ id: 'bo', type: BROWSER_OPERATOR }, { id: 'ex', type: 'Explore' }] as never }))
    const bash = async (agentId?: string) => (await $.tool.call({ tool: 'Bash', command: 'gh issue edit 3 --body x', ...(agentId === undefined ? {} : { agentId }) } as never)).deny
    expect(await bash('bo')).toContain('browser-operator')
    expect(await bash('ex')).toBeUndefined()
    expect(await bash()).toBeUndefined()
  })
})
