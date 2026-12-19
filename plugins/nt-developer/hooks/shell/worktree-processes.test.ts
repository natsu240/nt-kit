import { describe, expect, test } from 'claude-code/testing'
import { strayPids } from './worktree-processes'

/** SNAPSHOT_SCRIPT の出力を作る。自分（PID 900）は 800（会話）の子、800 は 700（ログインシェル）の子。 */
function snapshot(procs: string[], cwds: Record<number, string> = {}): string {
  const base = ['  700     1   700   501 -zsh', '  800   700   800   501 claude', '  900   800   800   501 sh -c echo', '  901   900   800   501 ps -axww']
  const lsof = Object.entries(cwds).map(([pid, cwd]) => `p${pid}\nfcwd\nn${cwd}`)

  return ['900', '501', '---', ...base, ...procs, '---', ...lsof].join('\n')
}

const targets = ['/tmp/wt', '/private/tmp/wt']

describe('ワークツリーの中で取り残されたプロセスの選び出し', () => {
  test('作業フォルダがワークツリーの中にあるもの・引数にワークツリーのパスを含むものを選ぶ', () => {
    const procs = ['  100     1   100   501 node /tmp/wt/frontend/node_modules/.bin/vite --mode mock', '  101     1   101   501 npm run dev:local', '  102     1   102   501 cat /tmp/wt']
    expect(strayPids(snapshot(procs, { 101: '/private/tmp/wt/frontend' }), targets)).toEqual([100, 101, 102])
  })

  test('実体のパスの作業フォルダでも選ぶ', () => {
    expect(strayPids(snapshot(['  100     1   100   501 node server.js'], { 100: '/private/tmp/wt' }), targets)).toEqual([100])
  })

  test('名前の先頭が同じ別のフォルダは選ばない', () => {
    const procs = ['  100     1   100   501 node /tmp/wt2/server.js', '  101     1   101   501 node server.js']
    expect(strayPids(snapshot(procs, { 101: '/tmp/wt-other' }), targets)).toEqual([])
  })

  test('呼び出し元の会話とその祖先・その子孫は選ばない', () => {
    const procs = ['  100   800   100   501 node mcp-server.js', '  101   100   100   501 vite', '  102   800   800   501 node bash-tool.js']
    expect(strayPids(snapshot(procs, { 700: '/tmp/wt', 800: '/tmp/wt', 900: '/tmp/wt', 901: '/tmp/wt', 100: '/tmp/wt', 101: '/tmp/wt', 102: '/tmp/wt' }), targets)).toEqual([])
  })

  test('祖先に引き取られた親の抜けたプロセスとその子孫は選ぶ', () => {
    const procs = ['  100   800   555   501 sh -c while :; do mkdir -p .vite; done', '  101   100   555   501 sleep 0.02', '  102   800   900   501 node server.js']
    expect(strayPids(snapshot(procs, { 100: '/tmp/wt', 101: '/tmp/wt', 102: '/tmp/wt' }), targets)).toEqual([100, 101, 102])
  })

  test('Orca の端末・エージェントの会話の下のプロセスは選ばない', () => {
    const procs = [
      '  200     1   200   501 /Users/u/Library/Application Support/orca/daemon-host/macos/terminal-host-1/app.noindex/Orca Agents.app/Contents/MacOS/Orca Agents',
      '  201   200   201   501 /bin/zsh',
      '  202   201   202   501 npm run dev',
      '  300     1   300   501 /Applications/Orca.app/Contents/MacOS/Orca',
      '  301   300   301   501 vite',
    ]
    expect(strayPids(snapshot(procs, { 201: '/tmp/wt', 202: '/tmp/wt', 301: '/tmp/wt' }), targets)).toEqual([])
  })

  test('ほかの利用者のプロセスは選ばない', () => {
    expect(strayPids(snapshot(['  100     1   100     0 /usr/sbin/indexer /tmp/wt']), targets)).toEqual([])
  })
})
