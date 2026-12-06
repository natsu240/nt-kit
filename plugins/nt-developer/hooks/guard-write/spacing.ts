const TARGET = /\.(php|ts|tsx|js|jsx|mjs|cjs|go|rs|java|kt|swift|vue)$/
const LIMIT = 10
const LABELS = { block: 'ブロックが閉じた直後に次の文が続く', return: 'return の前に空行が無い' } as const
// 前の行から続く行の先頭。閉じ記号・メソッドチェーン・前のブロックに付く節。
const CONTINUES = /^(?:[})\],.]|\?\.|\?->|->|(?:else|elseif|catch|finally|while|case|default)\b)/

/** 書き込みの1組。ファイル全体を書くときは old_string に元の本文を入れる。 */
export type Replacement = { old_string: string; new_string: string; replace_all?: boolean }

/** line は知らせる行番号、first は空行が入るはずの2行の上の行の位置、pair はその2行。 */
type Boundary = { kind: keyof typeof LABELS; line: number; first: number; pair: string }

const indentOf = (line: string) => /^[ \t]*/.exec(line)?.[0] ?? ''
const isComment = (line: string) => /^(?:\/\/|\/\*|\*)/.test(line.trim())
const pairKey = (first: string, second: string) => `${first.trim()}\n${second.trim()}`

/** 空行が無い境目を見る拡張子か。 */
export function isSpacingTarget(path: string): boolean {
  return TARGET.test(path)
}

/** 判定に使う行。.vue は `<script>` の外の行を空行にする。 */
function codeLines(path: string, text: string): string[] {
  const lines = text.split('\n')
  if (!path.endsWith('.vue')) return lines
  let inScript = false

  return lines.map(line => {
    if (/^\s*<\/script>/.test(line)) inScript = false
    const code = inScript ? line : ''
    if (/^\s*<script\b/.test(line)) inScript = true

    return code
  })
}

/** Rust の match・Kotlin の when の分岐の行か。 */
function isArm(path: string, line: string): boolean {
  if (path.endsWith('.rs')) return line.includes('=>')

  return path.endsWith('.kt') && line.includes('->')
}

function blockBoundaries(path: string, lines: readonly string[]): Boundary[] {
  return lines.flatMap((line, i): Boundary[] => {
    const next = lines[i + 1] ?? ''
    if (line.trim() !== '}' || next.trim() === '' || indentOf(next) !== indentOf(line)) return []
    if (CONTINUES.test(next.trim()) || isArm(path, next)) return []

    return [{ kind: 'block', line: i + 2, first: i, pair: pairKey(line, next) }]
  })
}

/** from 行目から上の、同じブロックにある indent の深さの文の数。 */
function statementsAbove(lines: readonly string[], from: number, indent: string): number {
  let count = 0
  for (let i = from; i >= 0; i--) {
    const line = lines[i] ?? ''
    if (line.trim() === '') continue
    if (indentOf(line).length < indent.length) break
    if (indentOf(line) === indent && !isComment(line) && !CONTINUES.test(line.trim())) count++
  }

  return count
}

function returnBoundaries(lines: readonly string[]): Boundary[] {
  return lines.flatMap((line, i): Boundary[] => {
    if (!/^return\b/.test(line.trim())) return []
    let above = i - 1
    while (above >= 0 && isComment(lines[above] ?? '')) above--
    const prev = lines[above] ?? ''
    if (prev.trim() === '' || prev.trim() === '}' || statementsAbove(lines, above, indentOf(line)) < 2) return []

    return [{ kind: 'return', line: i + 1, first: above, pair: pairKey(prev, lines[above + 1] ?? '') }]
  })
}

/** doc の中で edit が置き換える位置。replace_all でなければ最初の1箇所。 */
function positions(doc: string, edit: Replacement): number[] {
  const found: number[] = []
  for (let at = doc.indexOf(edit.old_string); at !== -1; at = doc.indexOf(edit.old_string, at + edit.old_string.length)) {
    found.push(at)
    if (!edit.replace_all || edit.old_string === '') break
  }

  return found
}

/** before に edits を順に当てた本文と、その行ごとの「今回書いた行か」。 */
function applyEdits(before: string, edits: readonly Replacement[]): { after: string; written: boolean[] } {
  let after = before
  const written = before.split('\n').map(() => false)
  for (const edit of edits) {
    for (const at of positions(after, edit).reverse()) {
      const firstLine = after.slice(0, at).split('\n').length - 1
      written.splice(firstLine, edit.old_string.split('\n').length, ...edit.new_string.split('\n').map(() => true))
      after = after.slice(0, at) + edit.new_string + after.slice(at + edit.old_string.length)
    }
  }

  return { after, written }
}

/** 本文の中で続いている2行の組と、その数。 */
function pairCounts(texts: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const text of texts) {
    const lines = text.split('\n')
    for (const [i, line] of lines.slice(1).entries()) {
      const key = pairKey(lines[i] ?? '', line)
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
  }

  return counts
}

/** 今回書いた行にある境目のうち、置き換える前の本文にあった数を超えるぶん。 */
function newBoundaries(path: string, before: string, edits: readonly Replacement[]): Boundary[] {
  const { after, written } = applyEdits(before, edits)
  const lines = codeLines(path, after)
  const known = pairCounts(edits.map(e => e.old_string))
  const found: Boundary[] = []
  for (const b of [...blockBoundaries(path, lines), ...returnBoundaries(lines)].sort((x, y) => x.line - y.line)) {
    if (!written[b.first] || !written[b.first + 1]) continue
    const left = known.get(b.pair) ?? 0
    if (left === 0) found.push(b)
    else known.set(b.pair, left - 1)
  }

  return found
}

/** before（書き込む前のファイル全体）に edits を当てて今回書いた行に、空行が無い境目があればその知らせ。無ければ undefined。 */
export function spacingNotice(path: string, before: string, edits: readonly Replacement[]): string | undefined {
  if (!isSpacingTarget(path)) return undefined
  const found = newBoundaries(path, before, edits)
  if (found.length === 0) return undefined
  const rest = found.length - LIMIT

  return [
    `${path.split('/').pop() ?? path} に、空行が無い境目が ${found.length} 箇所ある。ブロックが閉じた後と return の前は空行で区切れ（code-style）。一続きの処理で、区切らないほうが読みやすいと判断した箇所はそのままでよい。`,
    ...found.slice(0, LIMIT).map(b => `- ${b.line}行目: ${LABELS[b.kind]}`),
    ...(rest > 0 ? [`ほか ${rest} 箇所`] : []),
  ].join('\n')
}
