import { update } from 'claude-code'
import type { EngineInterface } from 'claude-code'
import { git } from '../shell/process'
import { localConfig, mainRoot, nearestExistingDir } from '../shell/repo'
import { rulesSkills } from '../shell/rules-skills'

const COMMENT_APPROVALS = { plugin: 'nt-developer', key: 'commentApprovals' } as const

/** 拡張子ごとのコメント開始記号。Markdown は入れない（`#` 見出しが全部コメント行として拾われる）。 */
function commentHead(path: string): string | undefined {
  if (/\.vue$/.test(path)) return '(?://|/\\*|\\*|<!--)'
  if (/\.(php|ts|tsx|js|jsx|mjs|cjs|scss|css|java|go|rs|kt|swift)$/.test(path)) return '(?://|/\\*|\\*)'
  if (/\.(sh|bash|zsh|py|rb|yml|yaml)$/.test(path)) return '#'
  if (/\.sql$/.test(path)) return '(?:--|/\\*|\\*)'
  return undefined
}

// チケット番号らしき形に紛れ込む、規格名・技術用語の接頭辞。
const KNOWN_PREFIXES = /^(SHA|ISO|IEC|RFC|AES|RSA|UTF|GMT|UTC|RGB|RGBA|HSL|HTTP|HTTPS|TLS|SSL|MD|CVE|ANSI|ECMA|WCAG|IPV|UUID|BASE|PSR|JIS|IEEE|PEP|ES|JSR|EIP|BCP|ITU)$/
const SPEC_URL = /(figma\.com|notion\.so|notion\.site|linear\.app|atlassian\.net|docs\.google\.com\/spreadsheets|github\.com\/[^ \t]+\/(issues|pull)\/)/
const QA = /QA[ \t]*#?[0-9]+/
const DB_VALUE = /(\bvarchar\b|\bmax:[0-9]+)/i
// 過去の状態を断定する形だけを載せる。「〜だった」「以前の」は技術根拠・日付の説明でも使う。
const HISTORY = /(以前は|かつては|当初は|旧実装|旧仕様|旧:|旧：|将来課題)/
const DESIGN_SOURCE = /(Figma ?通り|Figma ?仕様|Figma ?計測値|画像基準|node-id)/
const RULE = /^[-=*#_~][-=*#_~]/
const TOOL_DIRECTIVE = /^@?(shellcheck|eslint|stylelint|prettier|ts-|phpstan|psalm|phpcs|noinspection|noqa|pylint|rubocop|nolint|type:|param|return|var|template(-covariant)?|throws)/
// 折り返しの長さは文字数でなくバイト数で数える（日本語1文字は3バイト）。
const WRAP_MIN_BYTES = 60

const byteLength = (text: string) => new TextEncoder().encode(text).length

export type CommentEdit = { filePath: string; newText: string; baseline: string | undefined }

/** `*` はフォルダの区切りもまたぐ。先頭の `**\/` はリポジトリ直下のファイルにも当てる。 */
function pathMatches(rel: string, pattern: string): boolean {
  const toRegExp = (p: string) => new RegExp(`^${p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*+/g, '.*')}$`)
  return toRegExp(pattern).test(rel) || (pattern.startsWith('**/') && toRegExp(pattern.slice(3)).test(rel))
}

function isSkippableWrap(body: string): boolean {
  return /^[ \t]*$/.test(body) || /^[ \t]/.test(body) || /^[-*+][ \t]/.test(body) || /^[0-9]+[.)][ \t]/.test(body) || RULE.test(body) || body === '/' || TOOL_DIRECTIVE.test(body)
}

/** 1文を途中で折り返したコメント行（折り返した側の行）。 */
function wrappedLine(text: string, head: string): string | undefined {
  const isComment = new RegExp(`^[ \\t]*${head}`)
  const strip = new RegExp(`^[ \\t]*${head}[ \\t]?`)
  let prev = ''
  let prevLine = ''
  for (const line of text.split('\n')) {
    if (!isComment.test(line)) {
      prev = ''
      continue
    }
    const body = line.replace(strip, '')
    if (prev !== '' && byteLength(prev) >= WRAP_MIN_BYTES && !isSkippableWrap(prev) && !isSkippableWrap(body) && !/(。|：|！|？|[:.!?])[ \t]*$/.test(prev)) return prevLine
    prev = body
    prevLine = line
  }
  return undefined
}

/** 連続するコメント本体のまとまり。罫線の区切り・罫線に挟まれた見出し・ツールが読む指示行・空行でまとまりを切る。 */
function commentBlocks(text: string, head: string): string[][] {
  const isComment = new RegExp(`^[ \\t]*${head}`)
  const strip = new RegExp(`^[ \\t]*${head}[ \\t]*`)
  const lines = text.split('\n')
  const isRuleLine = (line: string | undefined) => line !== undefined && isComment.test(line) && RULE.test(line.replace(strip, ''))
  const blocks: string[][] = []
  let block: string[] = []
  const flush = () => {
    if (block.length > 0) blocks.push(block)
    block = []
  }
  lines.forEach((line, i) => {
    if (!isComment.test(line)) return flush()
    const body = line.replace(strip, '')
    if (/^[ \t]*$/.test(body) || /^[*/][ \t]*$/.test(body) || body.startsWith('!') || RULE.test(body) || TOOL_DIRECTIVE.test(body)) return flush()
    if (i > 0 && i < lines.length - 1 && isRuleLine(lines[i - 1]) && isRuleLine(lines[i + 1])) return flush()
    block.push(body)
  })
  flush()
  return blocks
}

const EXTRA_KIND = 'このプロジェクトで追加した検出パターン'

function extraHit(line: string, extra: readonly string[]): { kind: string; token: string } | undefined {
  for (const p of extra) {
    const m = new RegExp(p).exec(line)
    if (m) return { kind: EXTRA_KIND, token: m[0] }
  }
  return undefined
}

function referenceHit(line: string, extra: readonly string[]): { kind: string; token: string } | undefined {
  for (const m of line.matchAll(/\b[A-Z]{2,6}-[0-9]{2,}\b/g)) {
    if (!KNOWN_PREFIXES.test(m[0].split('-')[0] ?? '')) return { kind: 'チケット番号らしき文字列', token: m[0] }
  }
  const checks: [string, RegExp][] = [
    ['仕様ツールの URL', SPEC_URL],
    ['QA 番号', QA],
    ['データベース定義・バリデーション値の転記', DB_VALUE],
    ['過去の経緯・背景の記述', HISTORY],
    ['デザインツールを値の根拠にした記述', DESIGN_SOURCE],
  ]
  for (const [kind, pattern] of checks) {
    const m = pattern.exec(line)
    if (m) return { kind, token: m[0] }
  }
  return extraHit(line, extra)
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text)

/**
 * 新しく書くコメントに、1文の途中での折り返し・出典やチケット番号・2行以上続くコメントがあれば拒否文を返す。リポジトリに rules skill があれば、コメントの規則はそちらに任せ、`commentGuard.extraPatterns` だけを見る。
 *
 * 書き換える前からある行（Edit の old_string・Write の既存ファイル）は今回書いたものではないので見ない。2行以上のコメントは、同じファイルの同じコメントの2回目は通す（実装契約・技術根拠と判断したか、ユーザーが承認したものを再実行する前提）。
 */
export async function commentDenial($: EngineInterface, edit: CommentEdit): Promise<string | undefined> {
  const head = commentHead(edit.filePath)
  if (head === undefined || edit.newText === '') return undefined
  const dir = await nearestExistingDir($, edit.filePath)
  const repoRoot = (await git($, dir, ['rev-parse', '--show-toplevel'])).stdout.trim()
  const delegated = repoRoot !== '' && (await rulesSkills($, repoRoot)).length > 0
  const rel = repoRoot !== '' && edit.filePath.startsWith(`${repoRoot}/`) ? edit.filePath.slice(repoRoot.length + 1) : edit.filePath
  const guard = (await localConfig($, dir)).commentGuard ?? {}
  if ((guard.excludePaths ?? []).some(p => pathMatches(rel, p))) return undefined
  const extra = guard.extraPatterns ?? []
  if (delegated && extra.length === 0) return undefined

  const baselineLines = new Set((edit.baseline ?? '').split('\n'))
  const wrapped = delegated ? undefined : wrappedLine(edit.newText, head)
  if (wrapped !== undefined && !baselineLines.has(wrapped)) {
    const line = clip(wrapped.replace(new RegExp(`^[ \\t]*${head}[ \\t]?`), ''), 120)
    return `🚫 ${edit.filePath} のコメントで1文を途中で折り返しています。\n  該当行: ${line}\n改行は文の切れ目でだけ入れろ。1行の見た目の長さより文の意味的なまとまりを優先しろ。1文が長くなっても句点以外の位置で折り返すな。句点で終わる位置まで1行にまとめてから再試行してください。`
  }

  const isComment = new RegExp(`^[ \\t]*${head}`)
  for (const line of edit.newText.split('\n')) {
    if (!isComment.test(line) || baselineLines.has(line)) continue
    const hit = delegated ? extraHit(line, extra) : referenceHit(line, extra)
    if (hit === undefined) continue
    const config = `${(await mainRoot($, dir)) ?? '<リポジトリの本体>'}/claude.local.json`
    const rule = hit.kind === EXTRA_KIND ? `${config} の commentGuard.extraPatterns で止めている記載です。` : 'コメントに出典・経緯・チケット番号・他ファイル参照を書くな。'
    return `🚫 ${edit.filePath} のコメントに出典・相互参照が入っています（${hit.kind}: ${hit.token}）。\n  該当行: ${clip(line, 160)}\n${rule}該当の記載をコメントから削ってから再試行してください（経緯・出典は実装計画や PR の説明に書きます）。\nそのファイルではその記載が正しい場合は、自分で判断して設定を書き換えず、${config} の commentGuard.excludePaths への追加をユーザーに提案してください。`
  }

  if (delegated || edit.baseline === undefined) return undefined
  const known = new Set(commentBlocks(edit.baseline, head).map(b => b.join('\n')))
  const offending = commentBlocks(edit.newText, head).find(b => b.length >= 2 && !known.has(b.join('\n')))
  if (offending === undefined) return undefined
  const key = `${edit.filePath}\n${offending.join('\n')}`
  const { value: approvals = [] } = await $.state.get(COMMENT_APPROVALS)
  if (approvals.includes(key)) return undefined
  await update($, COMMENT_APPROVALS, (list = []) => [...list, key])
  return `🚫 ${edit.filePath} に ${offending.length} 行続くコメントを書こうとしています。\n  該当: ${clip(offending.join(' ⏎ '), 160)}\n2行目以降を1行ずつ「これはコードの外側にある事実か（ツール・言語・環境の仕様、このファイルに現れない別プロセスの存在）」と問い直し、答えられない行を消して1行に収めてから再試行してください。\nただしコードから読み取れない実装契約・技術根拠は消す対象ではありません。「消したら次に触る人が同じバグを踏むか」で判定してください。\n実装契約・技術根拠と言い切れる行だけなら、その編集をそのまま再実行してよい。同じコメントの2度目は通す。\n言い切れない行を残したいときは、その行をユーザーに提示して要否を仰ぎ、承認が得られてから再実行しろ。無人実行では削って1行に収めろ。`
}
