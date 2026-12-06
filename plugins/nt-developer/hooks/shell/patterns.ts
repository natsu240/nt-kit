import type { EngineInterface } from 'claude-code'
import { atCommandHead, GH_SUB, GIT_SUB, quotedCommandWords, shellWords, SP } from './command'
import { resolvePath } from './repo'

// ブランチを新しく作る形だけを拾う。`git switch main`・`git checkout <ファイル>` は日常的に打つので拾わない。
const SWITCH_CREATE = atCommandHead(`${GIT_SUB}switch${SP}+(-[A-Za-z0-9]*[cC]|--create|--force-create)(${SP}|$)`)
const CHECKOUT_CREATE = atCommandHead(`${GIT_SUB}checkout${SP}+([^|;&\\n]*${SP})?-[A-Za-z0-9]*[bB](${SP}|$)`)

/** クォートを落としたコマンドが、ブランチを新しく作る形か。 */
export function isBranchCreateCommand(stripped: string): boolean {
  return SWITCH_CREATE.test(stripped) || CHECKOUT_CREATE.test(stripped)
}

const PR_POST = new RegExp(`${GH_SUB}pr${SP}+(review|comment)(${SP}|$)`, 'm')
const PR_API_POST = new RegExp(`${GH_SUB}api[^|;&\\n]*(pulls/[0-9]+/reviews|issues/[0-9]+/comments|pulls/[0-9]+/comments|(pulls|issues)/comments/[0-9]+)`)

/** PR へのレビュー・コメントを投稿するコマンドか。 */
export function isGhPrPostCommand(command: string): boolean {
  return PR_POST.test(command) || PR_API_POST.test(command)
}

const GH_BODY_POST = atCommandHead(`${GH_SUB}(?:(?:pr|issue)${SP}+(?:create|edit|comment|review)|api${SP}[^|;&\\n]*(?:comments|reviews)(?:/[0-9]+)?(?:/replies)?)(${SP}|$)`)

/** クォートを落としたコマンドが、PR・Issue の本文かコメントを書くコマンドか。 */
export function isGhBodyPostCommand(stripped: string): boolean {
  return GH_BODY_POST.test(stripped)
}

/** PR・Issue の本文かコメントを書く gh のコマンドだけから、`--body-file` / `-F` で渡しているファイルのパス。 */
export function ghBodyFilePaths(command: string): string[] {
  return quotedCommandWords(command)
    .filter(ws => isGhBodyPostCommand(ws.join(' ')))
    .flatMap(ws => bodyFileArgs(ws))
    .filter(p => p !== '-')
}

/** `--body-file` / `-F` で渡しているファイルのパス。`gh api` の `-F <名前>=@<パス>` / `--field` はパスだけを取る。 */
export function bodyFilePaths(command: string): string[] {
  return bodyFileArgs(shellWords(command))
}

function bodyFileArgs(ws: readonly string[]): string[] {
  const paths: string[] = []
  let take = false
  for (const w of ws) {
    if (take) {
      take = false
      const field = /^[^=]*=@(.+)$/.exec(w)
      if (field?.[1] !== undefined) paths.push(field[1])
      else if (w !== '') paths.push(w)
      continue
    }
    if (w.startsWith('--body-file=')) paths.push(w.slice('--body-file='.length))
    else if (w === '--body-file' || w === '-F' || w === '--field') take = true
  }
  return paths
}

/** コマンドと、`--body-file` / `-F` で渡しているファイルの中身を改行でつないだ文字列。本文を見る検査はこれに当てる。 */
export async function commandWithBodyFiles($: EngineInterface, command: string, cwd: string): Promise<string> {
  const texts = await Promise.all(bodyFilePaths(command).map(p => $.fs.read(resolvePath(p, cwd)).catch(() => undefined)))
  return [command, ...texts.filter((t): t is string => t !== undefined)].join('\n')
}
