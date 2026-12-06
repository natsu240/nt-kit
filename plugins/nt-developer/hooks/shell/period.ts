import type { Fix } from './fixes'

export const BULLET = /^[ \t]*(?:[-*+•]|[0-9]+[.)])[ \t]+/
const CONTINUATION = /^[ \t]+\S/
const FENCE_OPEN = /^[ \t]{0,3}(`{3,}|~{3,})/
const TABLE_OPEN = /^[ \t]*<table\b/i
const TABLE_CLOSE = /<\/table>/i
const HIRAGANA_END = /[ぁ-ゖ]$/
// ひらがなで終わっても言い切りでなく、名詞・副助詞で止めたラベルになる語尾。
const NOUN_END = /(こと|もの|とき|ため|ところ|など|ほど|まで|だけ|ごと|たち|ぶん)$/
const CLOSING_PAREN = /（[^（）]*）$/
const URL_END = /https?:\/\/\S+$/

/** 各行がコードブロック（開き・閉じのフェンスの行を含む）の中か。閉じのフェンスは開きと同じ記号で同じ長さ以上のものだけを数える。 */
export function codeBlockLines(lines: readonly string[]): boolean[] {
  let fence: string | undefined
  return lines.map(line => {
    if (fence !== undefined) {
      if (new RegExp(`^[ \\t]{0,3}${fence[0] === '`' ? '`' : '~'}{${fence.length},}[ \\t]*$`).test(line)) fence = undefined
      return true
    }
    fence = FENCE_OPEN.exec(line)?.[1]
    return fence !== undefined
  })
}

/** 箇条書きの項目の本文が、ひらがなの言い切り（その直後の（…）で閉じるものを含む）で終わっていて句点が要るか。 */
function needsPeriod(item: string): boolean {
  if (URL_END.test(item)) return false
  const head = item.replace(CLOSING_PAREN, '').trimEnd()
  if (head === item && item.endsWith('）')) return false
  return HIRAGANA_END.test(head) && !NOUN_END.test(head)
}

/**
 * 箇条書きの項目のうち、言い切った文で終わる最後の行の末尾に句点を足す。行の数は変えない。
 *
 * コードブロック・行頭から始まる `<table>` の中、項目の続きの行がある行（続きの行のほうで判定する）は触らない。
 *
 * @param complete 末尾の行が行の途中で切れていないか。後ろへ文字が続く部分的な文字列なら false
 */
export function addPeriods(path: string, text: string, complete = true): { text: string; fixes: Fix[] } {
  const fixes: Fix[] = []
  const lines = text.split('\n')
  const inCode = codeBlockLines(lines)
  let inTable = false
  let inItem = false
  const out = lines.map((line, i) => {
    if (inCode[i]) {
      inItem = false
      return line
    }
    if (TABLE_OPEN.test(line)) inTable = true
    if (inTable) {
      if (TABLE_CLOSE.test(line)) inTable = false
      return line
    }
    inItem = BULLET.test(line) || (inItem && CONTINUATION.test(line))
    if (!inItem) return line
    const next = lines[i + 1]
    const continued = next !== undefined && !inCode[i + 1] && CONTINUATION.test(next) && !BULLET.test(next)
    const last = i === lines.length - 1
    if (continued || (last && !complete)) return line
    const body = line.trimEnd()
    if (!needsPeriod(body.replace(BULLET, ''))) return line
    const after = `${body}。`
    fixes.push({ path, what: '箇条書きの末尾に句点を足した', before: body.trim(), after: after.trim() })
    return after + line.slice(body.length)
  })
  return { text: out.join('\n'), fixes }
}
