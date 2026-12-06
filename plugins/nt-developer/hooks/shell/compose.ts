import type { EngineInterface } from 'claude-code'
import { quotedSimpleCommands } from './command'
import { git, realPath, run } from './process'

/**
 * `docker compose config --format json` で解決した compose の設定のうち、読む項目。
 */
export type ComposeConfig = {
  name?: string
  services?: Record<string, { container_name?: string; image?: string; build?: unknown; ports?: { published?: string | number; protocol?: string }[] }>
}

/**
 * compose の解決済みの設定。読めなければ undefined。
 */
export async function composeConfig($: EngineInterface, dir: string): Promise<ComposeConfig | undefined> {
  const r = await run($, ['docker', 'compose', '--project-directory', dir, 'config', '--format', 'json'], { timeoutMs: 120_000 })
  if (!r.ok) return undefined
  try {
    return JSON.parse(r.stdout) as ComposeConfig
  } catch {
    return undefined
  }
}

/**
 * compose のプロジェクト名が本体と別か。同じならコンテナ・ボリュームを本体と共有しているので止められない・消せない。名前が取れなければ false。
 */
export function hasOwnProject(config: ComposeConfig | undefined, mainConfig: ComposeConfig | undefined): boolean {
  const name = config?.name ?? ''
  const mainName = mainConfig?.name ?? ''
  return name !== '' && mainName !== '' && name !== mainName
}

/**
 * フォルダが属するリポジトリの本体のチェックアウトのパス。解決できなければ空文字。
 */
export async function mainCheckout($: EngineInterface, dir: string): Promise<string> {
  const common = (await git($, dir, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).stdout.trim()
  return common === '' ? '' : common.slice(0, common.lastIndexOf('/'))
}

/**
 * 消すワークツリーの compose のプロジェクト名。本体のチェックアウトと、本体と別のプロジェクト名と確かめられないものは空文字。
 */
export async function worktreeProject($: EngineInterface, path: string): Promise<string> {
  const main = await mainCheckout($, path)
  if (main === '' || (await realPath($, path)) === (await realPath($, main))) return ''
  const config = await composeConfig($, path)
  return hasOwnProject(config, await composeConfig($, main)) ? (config?.name ?? '') : ''
}

/**
 * compose のプロジェクトを down する。名前が空なら何もしない。
 */
export async function downProject($: EngineInterface, name: string): Promise<void> {
  if (name !== '') await run($, ['docker', 'compose', '-p', name, 'down'], { timeoutMs: 300_000 })
}

/**
 * `--flag 値` と `--flag=値` のどちらの形でも値を返す。
 */
function optionValue(words: string[], flag: string): string | undefined {
  for (let i = 0; i < words.length; i++) {
    const word = words[i] ?? ''
    if (word === flag) return words[i + 1]
    if (word.startsWith(`${flag}=`)) return word.slice(flag.length + 1)
  }
  return undefined
}

/**
 * コマンドが消すワークツリーの絶対パス。`orca worktree rm --worktree path:<絶対パス>` と `git worktree remove <絶対パス>` だけを読む。
 */
export function removedWorktrees(command: string): string[] {
  const paths: string[] = []
  for (const words of quotedSimpleCommands(command)) {
    const head = (words[0] ?? '').split('/').pop()
    if (head === 'orca' && words[1] === 'worktree' && words[2] === 'rm') {
      const target = optionValue(words.slice(3), '--worktree') ?? ''
      if (target.startsWith('path:/')) paths.push(target.slice('path:'.length))
      continue
    }
    if (head !== 'git') continue
    const at = words.indexOf('worktree')
    if (at < 0 || words[at + 1] !== 'remove') continue
    const path = words.slice(at + 2).find(word => !word.startsWith('-'))
    if (path?.startsWith('/')) paths.push(path)
  }
  return paths
}
