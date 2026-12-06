import type { EngineInterface } from 'claude-code'
import { simpleCommands } from './command'
import { gitSubcommandWords, isReadonlyGit } from './git-readonly'
import { isDirectory, resolvePath } from './repo'
import { stripQuoted } from './strip'

/**
 * コマンドが実際に作業する場所。最初の書き込み系 git の実行場所、無ければ最初の `cd` / `git -C` の先、それも無ければ cwd。
 *
 * `$.session.cwd()` は今から走るコマンドの中の `cd` を反映しないので、コマンド文字列から読む。クォートで囲んだパスは拾えず cwd に倒れる。
 */
export async function effectiveCwd($: EngineInterface, command: string, cwd: string): Promise<string> {
  let first: string | undefined
  let cdDir: string | undefined
  const existing = async (path: string) => {
    const resolved = resolvePath(path, cdDir ?? cwd)
    return (await isDirectory($, resolved)) ? resolved : undefined
  }
  for (const ws of simpleCommands(stripQuoted(command))) {
    const name = (ws[0] ?? '').replace(/^.*\//, '')
    if (name === 'cd') {
      const dir = ws[1] === undefined ? undefined : await existing(ws[1])
      if (dir === undefined) continue
      cdDir = dir
      first ??= dir
      continue
    }
    if (name !== 'git') continue
    const gitDir = ws[1] === '-C' && ws[2] !== undefined ? await existing(ws[2]) : undefined
    if (gitDir !== undefined) first ??= gitDir
    const rest = gitSubcommandWords(ws.slice(1))
    if (rest.length === 0 || isReadonlyGit(rest[0] ?? '', rest.slice(1))) continue
    return gitDir ?? cdDir ?? cwd
  }
  return first ?? cwd
}
