import type { On, ProcessRunResult } from 'claude-code'
import { describe, expect, mock, test, type Engine, type Plugin, type PluginTier } from 'claude-code/testing'

type World = {
  tags: Set<string>
  releaseFails: boolean
  fetchFails: boolean
  lsRemoteFails: boolean
  mergeFails: boolean
  unattended: boolean
  runs: string[]
  prompts: string[]
}

const ran = (stdout = '', exitCode = 0): { value: ProcessRunResult } => ({
  value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
})

const MANIFESTS: Record<string, string> = {
  'plugins/a/.claude-plugin/plugin.json': '{"name":"a","version":"1.1.0"}',
  'plugins/b/.claude-plugin/plugin.json': '{"name":"b","version":"2.0.0"}',
}

/** /repo を origin/main の先頭 abc123 に plugins/a と plugins/b を持つリポジトリとして答える。 */
function repoEngine(on: On, world: World, bashResult: unknown = { stdout: '', stderr: '', interrupted: false }, isError = false) {
  on('session.cwd', () => ({ value: '/repo/sub' }))
  on('ui.toast', () => ({ value: undefined }))
  on('tool.call', () => ({ result: bashResult, isError }) as never)
  on('env.get', ($, e) => ({ value: e.name === 'NT_UNATTENDED' && world.unattended ? '1' : undefined }))
  on('prompt.submit', ($, e) => {
    world.prompts.push(e.text)
    return { text: e.text } as never
  })
  on('process.run', ($, e) => {
    const argv = e.argv
    world.runs.push(argv.join(' '))
    if (argv[0] === 'gh' && argv[2] === 'merge') return world.mergeFails ? ran('', 1) : ran()
    if (argv[0] === 'gh' && argv[1] === 'pr') return ran('{"title":"直す","url":"https://github.com/o/r/pull/12"}')
    if (argv[0] === 'gh' && argv[1] === 'release') return world.releaseFails ? ran('', 1) : ran()
    const args = argv.slice(3)
    switch (args[0]) {
      case 'rev-parse':
        if (args[1] === '--show-toplevel') return ran('/repo\n')
        return ran('abc123\n')
      case 'fetch':
        return world.fetchFails ? ran('', 1) : ran()
      case 'ls-remote':
        if (world.lsRemoteFails) return ran('', 128)
        return ran([...world.tags].map(tag => `abc\trefs/tags/${tag}\nabc\trefs/tags/${tag}^{}\n`).join(''))
      case 'symbolic-ref':
        return ran('origin/main\n')
      case 'log':
        return ran('Merge pull request #12 from o/x\n')
      case 'ls-tree':
        return ran(`README.md\n${Object.keys(MANIFESTS).join('\n')}\nplugins/a/skills/x/SKILL.md\n`)
      case 'show': {
        const text = MANIFESTS[(args[1] ?? '').replace('origin/main:', '')]
        return text === undefined ? ran('', 128) : ran(text)
      }
    }
    return ran('', 1)
  })
}

const world = (tags: string[] = ['b--v2.0.0']): World => ({
  tags: new Set(tags),
  releaseFails: false,
  fetchFails: false,
  lsRemoteFails: false,
  mergeFails: false,
  unattended: false,
  runs: [],
  prompts: [],
})
const releases = (w: World) => w.runs.filter(r => r.startsWith('gh release create'))

/** next を呼ばずに pr_merge に答え、中で gh pr merge を流すプラグイン。 */
const merger = (tier: PluginTier): Plugin => ({
  name: 'merger',
  tier,
  register(on) {
    on('tool.call', { tool: 'mcp__nt-developer__pr_merge' }, async $ => {
      const r = await $.process.run(['gh', 'pr', 'merge', '12', '--merge', '--delete-branch'], { cwd: '/repo' })
      return { result: `exit ${r.exitCode}`, ...(r.exitCode === 0 ? {} : { isError: true }) }
    })
  },
})

/** モデルがツールを呼んだときと同じく、ツールを呼んでから結果の行を会話に足す。 */
async function callTool($: Engine, tool: string) {
  const result = await $.tool.call({ tool, pr: 12 } as never)
  await $.session.append({
    message: { type: 'user', role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: String(result.result), is_error: result.isError === true }] },
    door: 'tool-result',
    origin: { kind: 'tool', tool },
    uuid: 'row-1',
  })

  return result
}

async function prMerge($: Engine) {
  return callTool($, 'mcp__nt-developer__pr_merge')
}

async function bash($: Engine, command: string) {
  return $.tool.call({ tool: 'Bash', command } as never)
}

describe('マージ後のリリース', () => {
  test('version を上げたプラグインだけ、default ブランチの先頭にタグと Release を作る', async ($, on) => {
    const w = world()
    repoEngine(on, w)
    const result = await bash($, 'gh pr merge 12 --merge')
    expect(releases(w)).toEqual(['gh release create a--v1.1.0 --target abc123 --title a--v1.1.0 --notes 直す (#12) https://github.com/o/r/pull/12'])
    expect(result.context?.join('\n')).toContain('a--v1.1.0')
  })

  for (const command of ['git status && gh pr merge 12 -R o/r --merge', 'gh pr merge --merge 12', 'gh -R o/r pr merge 12', 'gh pr merge']) {
    test(`マージのコマンドとして拾う: ${command}`, async ($, on) => {
      const w = world()
      repoEngine(on, w)
      await bash($, command)
      expect(releases(w)).toEqual(['gh release create a--v1.1.0 --target abc123 --title a--v1.1.0 --notes 直す (#12) https://github.com/o/r/pull/12'])
    })
  }

  for (const tier of ['prepend', 'user'] as const) {
    test(`pr_merge に答えるプラグインが ${tier} 階層にいても、中の gh pr merge の後に作って次の入力で知らせる`, { plugins: [merger(tier)] }, async ($, on) => {
      const clock = mock.clock(on)
      const w = world()
      repoEngine(on, w)
      const result = await prMerge($)
      await clock.advance(0)
      expect(result.result).toBe('exit 0')
      expect(releases(w)).toEqual(['gh release create a--v1.1.0 --target abc123 --title a--v1.1.0 --notes 直す (#12) https://github.com/o/r/pull/12'])
      expect(w.prompts.join('\n')).toContain('a--v1.1.0')
    })
  }

  test('無人実行では次の入力で知らせない', { plugins: [merger('prepend')] }, async ($, on) => {
    const w = world()
    w.unattended = true
    const clock = mock.clock(on)
    repoEngine(on, w)
    await prMerge($)
    await clock.advance(0)
    expect(releases(w)).toHaveLength(1)
    expect(w.prompts).toHaveLength(0)
  })

  test('pr_merge の中の gh pr merge が失敗したら何もしない', { plugins: [merger('prepend')] }, async ($, on) => {
    const w = world()
    w.mergeFails = true
    repoEngine(on, w)
    await prMerge($)
    expect(w.runs).toEqual(['gh pr merge 12 --merge --delete-branch'])
  })

  test('pr_merge でないツールの結果の行では作らない', { plugins: [{ ...merger('prepend'), register(on) { on('tool.call', { tool: 'mcp__nt-developer__pr_view' }, () => ({ result: 'ok' })) } }] }, async ($, on) => {
    const w = world()
    repoEngine(on, w)
    await callTool($, 'mcp__nt-developer__pr_view')
    expect(w.runs).toHaveLength(0)
  })

  test('--auto の gh pr merge では作らない', { plugins: [{ ...merger('user'), register(on) { on('tool.call', { tool: 'mcp__nt-developer__pr_merge' }, async $ => { await $.process.run(['gh', 'pr', 'merge', '12', '--auto']); return { result: 'ok' } }) } }] }, async ($, on) => {
    const w = world()
    repoEngine(on, w)
    await prMerge($)
    expect(w.runs).toEqual(['gh pr merge 12 --auto'])
  })

  test('マージが失敗したら何もしない', async ($, on) => {
    const w = world()
    repoEngine(on, w, { stdout: '', stderr: 'failed', interrupted: false }, true)
    await bash($, 'gh pr merge 12 --merge')
    expect(w.runs).toHaveLength(0)
  })

  test('結果の gitOperation があればそれを使う', async ($, on) => {
    const w = world()
    repoEngine(on, w, { stdout: '', stderr: '', interrupted: false, gitOperation: { pr: { number: 12, action: 'merged' } } })
    await bash($, 'bash merge.sh')
    expect(releases(w)).toHaveLength(1)
  })

  test('タグが全部あれば何も作らず、何も知らせない', async ($, on) => {
    const w = world(['a--v1.1.0', 'b--v2.0.0'])
    repoEngine(on, w)
    const result = await bash($, 'gh pr merge 12 --merge')
    expect(releases(w)).toHaveLength(0)
    expect(result.context ?? []).toHaveLength(0)
  })

  test('作れなかったタグを知らせる', async ($, on) => {
    const w = world()
    w.releaseFails = true
    repoEngine(on, w)
    const result = await bash($, 'gh pr merge 12 --merge')
    expect(result.context?.join('\n')).toContain('作成に失敗しました: a--v1.1.0')
  })

  test('origin のタグを取れなかったら作らずに知らせる', async ($, on) => {
    const w = world()
    w.lsRemoteFails = true
    repoEngine(on, w)
    const result = await bash($, 'gh pr merge 12 --merge')
    expect(releases(w)).toHaveLength(0)
    expect(result.context?.join('\n')).toContain('origin のタグを取得できなかった')
  })

  test('fetch に失敗したら作らずに知らせる', async ($, on) => {
    const w = world()
    w.fetchFails = true
    repoEngine(on, w)
    const result = await bash($, 'gh pr merge 12 --merge')
    expect(releases(w)).toHaveLength(0)
    expect(result.context?.join('\n')).toContain('git fetch に失敗')
  })
})

describe('発火しないコマンド', () => {
  for (const command of [
    `git commit -m "gh pr merge 12 を実行する"`,
    `git commit -F - <<'EOF'\ngh pr merge 12\nEOF`,
    'gh pr merge 12 --merge --auto',
    'gh pr view 12',
    'echo gh pr merge 12',
  ]) {
    test(command, async ($, on) => {
      const w = world()
      repoEngine(on, w)
      await bash($, command)
      expect(w.runs).toHaveLength(0)
    })
  }
})
