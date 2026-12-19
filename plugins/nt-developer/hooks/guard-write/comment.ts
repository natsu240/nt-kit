import type { EngineInterface } from 'claude-code'
import { git } from '../shell/process'
import { localConfig, mainRoot, nearestExistingDir } from '../shell/repo'

/** 拡張子ごとのコメント開始記号。Markdown は入れない（`#` 見出しが全部コメント行として拾われる）。 */
function commentHead(path: string): string | undefined {
  if (/\.vue$/.test(path)) return '(?://|/\\*|\\*|<!--)'
  if (/\.(php|ts|tsx|js|jsx|mjs|cjs|scss|css|java|go|rs|kt|swift)$/.test(path)) return '(?://|/\\*|\\*)'
  if (/\.(sh|bash|zsh|py|rb|yml|yaml)$/.test(path)) return '#'
  if (/\.sql$/.test(path)) return '(?:--|/\\*|\\*)'
  return undefined
}

export type CommentEdit = { filePath: string; newText: string; baseline: string | undefined }

/** `*` はフォルダの区切りもまたぐ。先頭の `**\/` はリポジトリ直下のファイルにも当てる。 */
function pathMatches(rel: string, pattern: string): boolean {
  const toRegExp = (p: string) => new RegExp(`^${p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*+/g, '.*')}$`)
  return toRegExp(pattern).test(rel) || (pattern.startsWith('**/') && toRegExp(pattern.slice(3)).test(rel))
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text)

/**
 * 新しく書くコメント行が、本体の `claude.local.json` の `commentGuard.extraPatterns` に当たれば拒否文を返す。
 *
 * 書き換える前からある行（Edit の old_string・Write の既存ファイル）は今回書いたものではないので見ない。
 */
export async function commentDenial($: EngineInterface, edit: CommentEdit): Promise<string | undefined> {
  const head = commentHead(edit.filePath)
  if (head === undefined || edit.newText === '') return undefined
  const dir = await nearestExistingDir($, edit.filePath)
  const guard = (await localConfig($, dir)).commentGuard ?? {}
  const extra = guard.extraPatterns ?? []
  if (extra.length === 0) return undefined
  const repoRoot = (await git($, dir, ['rev-parse', '--show-toplevel'])).stdout.trim()
  const rel = repoRoot !== '' && edit.filePath.startsWith(`${repoRoot}/`) ? edit.filePath.slice(repoRoot.length + 1) : edit.filePath
  if ((guard.excludePaths ?? []).some(p => pathMatches(rel, p))) return undefined

  const baselineLines = new Set((edit.baseline ?? '').split('\n'))
  const isComment = new RegExp(`^[ \\t]*${head}`)
  for (const line of edit.newText.split('\n')) {
    if (!isComment.test(line) || baselineLines.has(line)) continue
    const m = extra.map(p => new RegExp(p).exec(line)).find(hit => hit !== null && hit !== undefined)
    if (m === undefined) continue
    const config = `${(await mainRoot($, dir)) ?? '<リポジトリの本体>'}/claude.local.json`
    return `🚫 ${edit.filePath} のコメントが ${config} の commentGuard.extraPatterns に当たった（${m[0]}）。\n  該当行: ${clip(line, 160)}\n該当の記載をコメントから削ってから再試行しろ。そのファイルではその記載が正しい場合は、設定を書き換えず ${config} の commentGuard.excludePaths への追加をユーザーに提案しろ。`
  }

  return undefined
}
