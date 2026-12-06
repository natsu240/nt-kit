import type { On } from 'claude-code'
import { describe, expect, mock, test } from 'claude-code/testing'
import { parseMcpList } from './register'

const MCP_LIST = [
  'Checking MCP server health…',
  '',
  'claude.ai Slack: https://x - ✔ Connected',
  'plugin:nt-developer:google-workspace: uvx workspace-mcp - ✗ Failed to connect',
  'plugin:nt-developer:sample-db: https://m (HTTP) - ✔ Connected',
  'sample-db: https://m (HTTP) - ✔ Connected',
].join('\n')

const ok = (stdout: string) => ({ value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
const fail = { value: { exitCode: 1, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
const b64 = (text: string) => btoa(text)

/** nt-kit の GitHub（ghFails なら全部 HTTP 401）・claude mcp list・手元の skill フォルダに答え、実行した gh を返す。 */
function gapsEngine(on: On, env: Record<string, string> = {}, ghFails = false, commands: string[] = [], email = 'me@x'): string[] {
  const gh: string[] = []
  mock.env(on, { HOME: '/home/u' })
  on('clock.now', () => ({ value: Date.parse('2026-10-22T00:00:00Z') }))
  on('fs.list', ($, e) => {
    const dirs: Record<string, string[]> = { '/home/u/.claude/skills': ['commit', 'mine'], '/code': ['app', 'web'], '/code/app/.claude/skills': ['plan'] }
    return { value: (dirs[e.path] ?? []).map(name => ({ name, kind: 'dir', size: 0, mtimeMs: 0, isLink: false })) } as never
  })
  on('fs.exists', ($, e) => ({ value: e.path === '/code/app' }))
  on('fs.read', ($, e) => (e.path === '/home/u/.claude/plugins/known_marketplaces.json' ? { value: JSON.stringify({ 'nt-kit': { source: { source: 'github', repo: 'acme/nt-kit' } } }) } : { deny: `ENOENT: ${e.path}` }))
  on('process.run', ($, e) => {
    const argv = [...e.argv]
    if (argv[0] === 'claude') return ok(MCP_LIST)
    if (argv[0] === 'git' && argv[1] === '-C') return argv[2] === '/code/app' && argv[4] === '--all' && argv[5] === '--author=me@x' && argv[6] === '--since=30.days.ago' ? ok('a1b2c3\nd4e5f6\n') : fail
    if (argv[0] === 'git') return ok(`${email}\n`)
    if (argv[0] === 'which') return commands.includes(argv[1] ?? '') ? ok(`/bin/${argv[1]}\n`) : fail
    if (argv[0] === 'printenv') return env[argv[1] ?? ''] === undefined ? fail : ok(`${env[argv[1] ?? '']}\n`)
    gh.push(argv.join(' '))
    if (ghFails) return { value: { exitCode: 1, stdout: '', stderr: 'HTTP 401', isStdoutTruncated: false, isStderrTruncated: false } }
    const path = argv[2] ?? ''
    if (path === 'user') return ok('me\n')
    if (path.startsWith('repos/acme/nt-kit/commits?author=me')) return ok('1\n')
    if (path === 'user/orgs') return ok(JSON.stringify([{ login: 'acme' }]))
    if (path.startsWith('search/commits')) {
      return ok(
        JSON.stringify({
          items: [
            { repository: { full_name: 'acme/app' }, commit: { author: { date: '2026-10-01T00:00:00Z' } } },
            { repository: { full_name: 'acme/api' }, commit: { author: { date: '2026-10-10T00:00:00Z' } } },
            { repository: { full_name: 'acme/old' }, commit: { author: { date: '2026-01-01T00:00:00Z' } } },
          ],
        }),
      )
    }
    if (path.endsWith('/contents/plugins')) return ok(JSON.stringify([{ name: 'nt-developer', type: 'dir' }]))
    if (path.endsWith('/nt-developer/skills')) return ok(JSON.stringify([{ name: 'commit', type: 'dir' }, { name: 'plan', type: 'dir' }]))
    if (path.endsWith('/nt-developer/.mcp.json')) {
      return ok(JSON.stringify({ content: b64(JSON.stringify({ mcpServers: { 'google-workspace': { env: { A: '${GOOGLE_ID}', B: '${GOOGLE_SECRET}' } }, 'sample-db': {} } })) }))
    }
    return fail
  })
  on('tool.call', () => ({ result: '' }) as never)
  return gh
}

describe('checkup_gaps', () => {
  test('5カテゴリの差分を集め、環境変数は値を出さず未設定の名前だけを返す', async ($, on) => {
    gapsEngine(on, { GOOGLE_ID: 'secret-value' })
    const result = JSON.parse(String((await $.tool.call({ tool: 'mcp__nt-setup__checkup_gaps', cloneDir: '/code/' } as never)).result))
    expect(result).toEqual({
      repo: 'acme/nt-kit',
      authorMode: true,
      cloneDir: '/code',
      recentCommits: { days: 30, total: 2 },
      mcpAuth: [{ server: 'plugin:nt-developer:google-workspace', status: '✗ Failed to connect', unsetEnv: ['GOOGLE_SECRET'] }],
      mcpScopeDuplicate: [{ plugin: 'plugin:nt-developer:sample-db', duplicate: 'sample-db' }],
      localSkillCollision: [
        { skill: 'commit', local: '/home/u/.claude/skills/commit', plugin: 'nt-developer' },
        { skill: 'plan', local: '/code/app/.claude/skills/plan', plugin: 'nt-developer' },
      ],
      repoClone: [{ repo: 'acme/api', lastCommit: '2026-10-10' }],
      missingCommands: [{ command: 'ffmpeg', install: 'brew install ffmpeg', usedBy: 'nt-developer の browser_record（Orca の画面の録画と、再生用の並べ替え）' }],
      failures: [],
    })
    expect(JSON.stringify(result)).not.toContain('secret-value')
  })

  test('入っているコマンドは missingCommands に出さない', async ($, on) => {
    gapsEngine(on, {}, false, ['ffmpeg'])
    const result = JSON.parse(String((await $.tool.call({ tool: 'mcp__nt-setup__checkup_gaps', cloneDir: '/code' } as never)).result))
    expect(result.missingCommands).toEqual([])
  })

  test('git の user.email が無ければ、コミットは0件として返す', async ($, on) => {
    gapsEngine(on, {}, false, [], '')
    const result = JSON.parse(String((await $.tool.call({ tool: 'mcp__nt-setup__checkup_gaps', cloneDir: '/code' } as never)).result))
    expect(result.recentCommits).toEqual({ days: 30, total: 0 })
  })

  test('GitHub を読めなければ、差分が無いのと見分けられるよう failures に積む', async ($, on) => {
    gapsEngine(on, {}, true)
    const result = JSON.parse(String((await $.tool.call({ tool: 'mcp__nt-setup__checkup_gaps', cloneDir: '/code' } as never)).result))
    expect(result.failures).toContain('gh api repos/acme/nt-kit/contents/plugins: HTTP 401')
    expect(result.failures).toContain('gh api user/orgs: HTTP 401')
  })

  test('clone 先を省くと、~ 直下で git のリポジトリが最も多いフォルダにし、僅差なら候補を並べる', async ($, on) => {
    const tree: Record<string, string[]> = {
      '/h': ['code', 'work', 'Library', '.cache'],
      '/h/code': ['a', 'b', 'c', 'd', 'e'],
      '/h/work': ['f', 'g', 'h', 'i'],
      '/h/Library': ['x', 'y', 'z', 'w', 'v', 'u'],
    }
    mock.env(on, { HOME: '/h' })
    on('clock.now', () => ({ value: 0 }))
    on('fs.list', ($, e) => ({ value: (tree[e.path] ?? []).map(name => ({ name, kind: 'dir', size: 0, mtimeMs: 0, isLink: false })) }) as never)
    on('fs.exists', ($, e) => ({ value: e.path.endsWith('/.git') }))
    on('fs.read', ($, e) => ({ deny: `ENOENT: ${e.path}` }))
    on('process.run', () => fail)
    on('tool.call', () => ({ result: '' }) as never)
    const result = JSON.parse(String((await $.tool.call({ tool: 'mcp__nt-setup__checkup_gaps' } as never)).result))
    expect([result.cloneDir, result.cloneDirCandidates]).toEqual(['/h/code', [{ dir: '/h/code', repos: 5 }, { dir: '/h/work', repos: 4 }]])
  })

  test('claude mcp list の行を名前と状態に分ける', () => {
    expect(parseMcpList(MCP_LIST).map(s => s.name)).toEqual(['claude.ai Slack', 'plugin:nt-developer:google-workspace', 'plugin:nt-developer:sample-db', 'sample-db'])
  })
})
