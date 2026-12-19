import type { On, ProcessRunResult, ProcessSpawnChunk } from 'claude-code'

/** 窓口の author が、マージしてよいと答える作成者。 */
export const DELEGATED_AUTHOR = 'delegated-a'

/** 実時間で ms だけ待つ。mod の型には setTimeout が無いので globalThis から引く。 */
export function pause(ms: number): Promise<void> {
  const { setTimeout } = globalThis as unknown as { setTimeout: (fn: () => void, ms: number) => unknown }
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** process.run への答え。 */
export function ran(stdout = '', exitCode = 0, stderr = ''): { value: ProcessRunResult } {
  return { value: { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false } }
}

/** セッションの開始・コマンドとツールの登録・toast・窓口の author にエンジンの代わりに答え、出した toast の文を返す。 */
export function stubEngine(on: On): string[] {
  const toasts: string[] = []
  on('nkDeveloper.author', ($, e) => ({ value: { mergeable: e.login.toLowerCase() === DELEGATED_AUTHOR } }))
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 's1' }))
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('tool.register', ($, e) => ({ value: { tool: e.name } }))
  on('ui.toast', ($, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })

  return toasts
}

/** パスから本文への表で fs に答える。フォルダはファイルのパスから導く。書いた・消したファイルは files に反映する。 */
export function memoryFs(on: On, files: Map<string, string>): void {
  const children = (dir: string) => [...new Set([...files.keys()].filter(p => p.startsWith(`${dir}/`)).map(p => p.slice(dir.length + 1).split('/')[0] ?? ''))]
  const isDir = (path: string) => children(path).length > 0
  on('fs.read', ($, e) => {
    const text = files.get(e.path)
    return text === undefined ? { deny: `ENOENT: ${e.path}` } : { value: text }
  })
  on('fs.write', ($, e) => {
    files.set(e.path, e.text)
    return { value: undefined }
  })
  on('fs.exists', ($, e) => ({ value: files.has(e.path) || isDir(e.path) }))
  on('fs.list', ($, e) =>
    isDir(e.path) ? { value: children(e.path).map(name => ({ name, kind: files.has(`${e.path}/${name}`) ? 'file' : 'dir' })) as never } : { deny: `ENOENT: ${e.path}` },
  )
  on('fs.stat', ($, e) => {
    if (files.has(e.path)) return { value: { kind: 'file', size: (files.get(e.path) ?? '').length, mtimeMs: 0, isLink: false } }
    return isDir(e.path) ? { value: { kind: 'dir', size: 0, mtimeMs: 0, isLink: false } } : { deny: `ENOENT: ${e.path}` }
  })
}

/**
 * /repo のリポジトリとして claude.local.json・git・gh・orca に答える。
 *
 * 今のブランチは feature。refs は手元か origin にあるブランチ、bases・issues はブランチから branch.<名前>.base・branch.<名前>.issue への表、prIssue はブランチの開いている PR が閉じる Issue の番号、files は足すファイル、links はシンボリックリンクのパスから実体のパスへの表、orca・git・gh は受けたコマンドを積む。answer が答えを返したコマンドはそれを使う。
 */
export function stubRepo(on: On, opts: { config?: unknown; refs?: string[]; bases?: Record<string, string>; issues?: Record<string, string>; prIssue?: string; files?: Record<string, string>; links?: Record<string, string>; orca?: string[]; git?: string[]; gh?: string[]; answer?: (argv: readonly string[]) => { value: ProcessRunResult } | undefined }): void {
  stubEngine(on)
  on('session.cwd', () => ({ value: '/repo' }))
  on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
  on('clock.now', () => ({ value: 1 }))
  memoryFs(on, new Map([...(opts.config === undefined ? [] : ([['/repo/claude.local.json', JSON.stringify(opts.config)]] as const)), ...Object.entries(opts.files ?? {})]))
  on('process.run', ($, e) => {
    const answered = opts.answer?.(e.argv)
    if (answered !== undefined) return answered

    const argv = e.argv.join(' ')
    if (e.argv[0] === 'orca') {
      opts.orca?.push(argv)
      if (argv.startsWith('orca agent launch')) return ran('{"result":{"outcome":{"kind":"structured","handle":"chat-1"},"prompt":{"outcome":"journaled"}}}')
      return ran('{"result":{"worktree":{"path":"/w/x"}}}')
    }
    if (e.argv[0] === 'gh') {
      opts.gh?.push(argv)
      if (argv.includes('pr list --head')) return ran(`${opts.prIssue ?? ''}\n`)
      return argv.includes('api user') ? ran('me\n') : ran('null\n')
    }
    opts.git?.push(argv)
    const cwd = e.init?.cwd ?? ''
    const link = Object.entries(opts.links ?? {}).find(([from]) => e.argv[0] === 'pwd' && (cwd === from || cwd.startsWith(`${from}/`)))
    if (link !== undefined) return ran(`${link[1]}${cwd.slice(link[0].length)}\n`)
    if (argv.includes('--git-common-dir')) return ran('/repo/.git\n')
    if (argv.includes('--show-toplevel') || argv.includes('--git-dir')) return ran('/repo\n')
    if (argv.includes('refs/remotes/origin/HEAD')) return ran('origin/main\n')
    if (argv.includes('symbolic-ref')) return ran('feature\n')
    const base = / config --get branch\.(.+)\.base$/.exec(argv)?.[1]
    if (base !== undefined) return opts.bases?.[base] === undefined ? ran('', 1) : ran(`${opts.bases[base]}\n`)
    const issue = / config --get branch\.(.+)\.issue$/.exec(argv)?.[1]
    if (issue !== undefined) return opts.issues?.[issue] === undefined ? ran('', 1) : ran(`${opts.issues[issue]}\n`)
    if (argv.includes('remote get-url')) return ran('git@github.com:o/r.git\n')
    if (argv.includes('rev-list --count')) return ran('0\n')
    if (!argv.includes('show-ref')) return ran()
    const ref = e.argv.at(-1) ?? ''

    return (opts.refs ?? []).some(r => ref === `refs/heads/${r}` || ref === `refs/remotes/origin/${r}`) ? ran() : ran('', 1)
  })
}

/** テストの実行環境にはあるが、hook の型の lib には無い。 */
declare function setTimeout(callback: () => void, ms: number): unknown

/** done が真になるか、10ms 間隔で limit 回待つまで返らない。後ろで走る hook の処理を待つのに使う。 */
export async function until(done: () => boolean, limit = 200): Promise<void> {
  for (let i = 0; i < limit && !done(); i++) await new Promise<void>(resolve => setTimeout(resolve, 10))
}

/** mod が `$.state` に書いた値を、キーごとに最後に書いた値で返す。テストの `$` には state が無いので、書き込みを途中で拾う。 */
export function recordState(on: On): Map<string, unknown> {
  const written = new Map<string, unknown>()
  on('state.set', async ($, e, next) => {
    written.set(e.key, e.value)
    return next(e)
  })
  return written
}

/** artifact_preview の組み立てに答える。書いたファイルを返す表に残し、assets はファイル名だけのコメントを返し、確認用サーバーは spawn か、何も出さずに待つ代役で起動したことにする。 */
export function artifactFiles(on: On, files = new Map<string, string>(), spawn?: (argv: readonly string[]) => AsyncGenerator<ProcessSpawnChunk>): Map<string, string> {
  on('fs.read', ($, e) => {
    const asset = /\/hooks\/artifact-build\/assets\/([\w.]+)$/.exec(e.path)?.[1]
    if (asset !== undefined) return { value: `/* ${asset} */` }
    return files.has(e.path) ? { value: files.get(e.path) ?? '' } : { deny: `ENOENT: ${e.path}` }
  })
  on('fs.write', ($, e) => {
    files.set(e.path, e.text)
    return { value: undefined }
  })
  on('process.spawn', async function* ($: unknown, e: { argv: readonly string[] }) {
    if (spawn !== undefined) yield* spawn(e.argv)
    await new Promise(() => undefined)

    return { code: 0, signal: null }
  } as never)

  return files
}
