import { stripQuoted } from './strip'

const NAME = '[A-Za-z_][A-Za-z0-9_]*'
const LITERAL = new RegExp(`(?:^|[\\s;&|(])(${NAME})=(?:"([^"\\\\$\`]*)"|'([^']*)'|([^\\s;&|()<>'"\`$\\\\]*))(?=[ \\t]*(?:[;&|)\\n]|$))`, 'g')
const ANY = new RegExp(`(?:^|[\\s;&|(])(${NAME})\\+?=`, 'g')
const LOOP_OR_READ = new RegExp(`(?:^|[\\s;&|(])(?:for[ \\t]+(${NAME})[ \\t]+in|read(?:[ \\t]+-[A-Za-z]+)*((?:[ \\t]+${NAME})+))`, 'g')

/**
 * コマンドの中で、展開を含まない1つの値だけを代入した変数と、その値（クォートを外した中身）。
 *
 * ヒアドキュメントの本文は見ない。違う値・展開を含む値を代入した変数と、for・read で値を入れる変数は、値が1つに決まらないので入れない。
 */
export function literalAssignments(command: string): Map<string, string> {
  const text = stripQuoted(command, true)
  const values = new Map<string, Set<string>>()
  const counts = new Map<string, number>()
  for (const m of text.matchAll(ANY)) counts.set(m[1] ?? '', (counts.get(m[1] ?? '') ?? 0) + 1)
  for (const m of text.matchAll(LITERAL)) {
    const name = m[1] ?? ''
    values.set(name, (values.get(name) ?? new Set()).add(m[2] ?? m[3] ?? m[4] ?? ''))
    counts.set(name, (counts.get(name) ?? 0) - 1)
  }
  const unsure = new Set([...counts].filter(([, rest]) => rest > 0).map(([name]) => name))
  for (const m of text.matchAll(LOOP_OR_READ)) for (const name of `${m[1] ?? ''} ${m[2] ?? ''}`.trim().split(/\s+/)) unsure.add(name)

  const out = new Map<string, string>()
  for (const [name, set] of values) if (set.size === 1 && !unsure.has(name)) out.set(name, [...set][0] ?? '')

  return out
}

/** text の `$NAME`・`${NAME}` のうち、vars で値の決まる変数を値に置き換える。 */
export function expandLiteralVars(text: string, vars: ReadonlyMap<string, string>): string {
  return text.replace(new RegExp(`\\$(?:\\{(${NAME})\\}|(${NAME}))`, 'g'), (ref, braced: string | undefined, bare: string | undefined) => vars.get(braced ?? bare ?? '') ?? ref)
}
