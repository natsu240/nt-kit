/** 読む人が開けない私的な資料のリンク。Slack の DM はチャンネル ID が D で始まる。 */
const PRIVATE_LINK = /https?:\/\/(?:[A-Za-z0-9.-]*slack\.com\/(?:archives|client\/[A-Z0-9]+)\/D[A-Z0-9]{6,}|mail\.google\.com\/(?:mail|chat)\/|chat\.google\.com\/)[^\s)>\]]*/g

/** 小見出しで分けさせる、1つの節の箇条書きの項目数。 */
export const SUBHEADING_THRESHOLD = 5

/** 本文に含まれる Slack の DM・Gmail・Google Chat のリンク。 */
export function privateLinks(text: string): string[] {
  return [...new Set([...text.matchAll(PRIVATE_LINK)].map(m => m[0]))]
}

/** `## ` の節のうち、`### ` が無いまま箇条書きが閾値以上ある節の見出しと項目数。コードブロックの中は数えない。 */
export function sectionsNeedingSubheadings(text: string): { heading: string; bullets: number }[] {
  const sections: { heading: string; bullets: number; sub: boolean }[] = []
  let fenced = false
  for (const line of text.split('\n')) {
    if (/^\s*```/.test(line)) fenced = !fenced
    const current = sections.at(-1)
    if (fenced) continue
    if (/^## /.test(line)) sections.push({ heading: line.trim(), bullets: 0, sub: false })
    else if (current === undefined) continue
    else if (/^### /.test(line)) current.sub = true
    else if (/^(?:[-*]|[0-9]+\.) /.test(line)) current.bullets++
  }
  return sections.filter(s => !s.sub && s.bullets >= SUBHEADING_THRESHOLD).map(({ heading, bullets }) => ({ heading, bullets }))
}
