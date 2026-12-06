import type { Fix } from '../shell/fixes'

const PARTICLE = '[ \\t]?(?=(?:で|の|を|に|へ|から|まで|と|は|が))'
// 行頭の見出し・箇条書きの印の直後にある「手順1」等は、その項目自身のラベルなので参照とみなさない。
const LABEL_HEAD = /^[ \t]*(#{1,6}[ \t]+|[-*+][ \t]+(\[[ xX]\][ \t]+)?|[0-9]+\.[ \t]+)(\*\*)?$/
// コードブロック・インラインコードの中は例として書いたものなので、先に丸ごと当てて飛ばす。
const REF = new RegExp(`(\`\`\`[\\s\\S]*?(?:\`\`\`|$(?![\\s\\S]))|\`[^\`\\n]*\`)|(?:手順|ステップ|Step)[ \\t]?([0-9]+)${PARTICLE}|([0-9]+)番目の(?:手順|ステップ|節|項目|見出し)`, 'g')

/** 文書の中で n 番目を指せる見出し・番号付き項目の名前。1つに決まらなければ undefined。 */
function targetName(doc: string, n: string): string | undefined {
  const lines = doc.split('\n')
  const headings = lines
    .map(l => new RegExp(`^#{1,6}[ \\t]+(?:(?:手順|ステップ|Step)[ \\t]?${n}(?![0-9])|${n}[.)．])[ \\t]*[:：.]?[ \\t]*(.*)$`).exec(l)?.[1])
    .filter((name): name is string => name !== undefined)
  const items = lines.map(l => new RegExp(`^[ \\t]*${n}\\.[ \\t]+(.+)$`).exec(l)?.[1]).filter((name): name is string => name !== undefined)
  const found = headings.length > 0 ? headings : items
  if (found.length !== 1) return undefined
  const text = found[0] ?? ''
  const name = (/^\*\*(.+?)\*\*/.exec(text)?.[1] ?? text.split(/[。：:]/)[0] ?? '').trim()
  return name === '' ? undefined : name
}

/**
 * 「手順6」「3番目の節」のように順番の数字で他の箇所を指す書き方を、doc の中の見出し・番号付き項目の名前に置き換える。
 *
 * @param text 書き込む本文
 * @param doc 書き込んだ後のファイル全体。指す先を探す
 */
export function rewriteNumberRefs(text: string, doc: string): { text: string; fixes: Fix[]; unresolved: string[] } {
  const fixes: Fix[] = []
  const unresolved: string[] = []
  const out = text.replace(REF, (ref, code: string | undefined, step: string | undefined, nth: string | undefined, offset: number) => {
    if (code !== undefined) return ref
    const lineHead = text.slice(text.lastIndexOf('\n', offset - 1) + 1, offset)
    if (LABEL_HEAD.test(lineHead)) return ref
    const name = targetName(doc, step ?? nth ?? '')
    if (name === undefined) {
      unresolved.push(ref.trim())
      return ref
    }
    fixes.push({ path: 'content', what: '番号での参照を見出し・項目の名前にした', before: ref.trim(), after: `「${name}」` })
    return `「${name}」`
  })
  return { text: out, fixes, unresolved }
}

export function numberRefDenial(unresolved: readonly string[]): string {
  return `🚫 順番の数字で他の箇所を指している（${[...new Set(unresolved)].join('・')}）。指す先の見出し・番号付き項目が1つに決まらず、名前に置き換えられなかった。番号でなく、見出しの名前か内容そのもので指せ。`
}
