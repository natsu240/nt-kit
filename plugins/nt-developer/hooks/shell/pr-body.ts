import { codeBlockLines } from './period'

/** 読む人が開けない私的な資料のリンク。Slack の DM はチャンネル ID が D で始まる。 */
const PRIVATE_LINK = /https?:\/\/(?:[A-Za-z0-9.-]*slack\.com\/(?:archives|client\/[A-Z0-9]+)\/D[A-Z0-9]{6,}|mail\.google\.com\/(?:mail|chat)\/|chat\.google\.com\/)[^\s)>\]]*/g

/** 本文に含まれる Slack の DM・Gmail・Google Chat のリンク。 */
export function privateLinks(text: string): string[] {
  return [...new Set([...text.matchAll(PRIVATE_LINK)].map(m => m[0]))]
}

/** 自分の PR の本文に、Ready にするときとマージするときに要る節。skills/pr/references/body.md の「常に書く」節と揃えろ。 */
export const REQUIRED_PR_SECTIONS = ['変更概要', '変更理由', '動作確認内容', '影響範囲'] as const

/** skills/pr/references/body.md で「対象チケット」より後に並ぶ節。対象チケット節を足すときはこの最初の節の前に入れる。 */
export const SECTIONS_AFTER_TICKETS = ['マージ後にやること', '仕様の根拠', '懸念点', '今回やらなかったこと', '環境変数・設定の変更', '画面のキャプチャ'] as const

/** skills/pr/references/body.md で条件に当たるときだけ書く節。当たらなければ見出しごと消させる。 */
const CONDITIONAL_PR_SECTIONS = ['設計の判断', '対象チケット', ...SECTIONS_AFTER_TICKETS] as const

/** 本文の `## ` 見出しごとの中身の行。コードブロックの中の見出しは数えない。 */
function sections(text: string): { name: string; lines: string[] }[] {
  const lines = text.split('\n')
  const inCode = codeBlockLines(lines)
  const found: { name: string; lines: string[] }[] = []
  lines.forEach((line, i) => {
    if (!inCode[i] && /^## /.test(line)) found.push({ name: line.slice(3).trim(), lines: [] })
    else found.at(-1)?.lines.push(line)
  })

  return found
}

/** 条件付きの節のうち、中身が「なし…」だけのものの名前。 */
function emptyConditionalSections(body: string): string[] {
  return sections(body)
    .filter(s => (CONDITIONAL_PR_SECTIONS as readonly string[]).includes(s.name))
    .filter(s => {
      const filled = s.lines.map(l => l.trim()).filter(l => l !== '')
      return filled.length > 0 && filled.every(l => /^(?:[-*][ \t]+)?なし/.test(l))
    })
    .map(s => s.name)
}

/** 本文の節の不足と、`なし` だけの条件付きの節を直させる文。問題が無ければ undefined。 */
export function prSectionsProblem(body: string): string | undefined {
  const missing = missingPrSections(body)
  const empty = emptyConditionalSections(body)
  const notes = [
    ...(missing.length > 0 ? [`${missing.map(m => `「## ${m}」`).join('・')} の節が無い。書くことが無くても見出しを残して「なし（<理由>）」と書け。`] : []),
    ...(empty.length > 0 ? [`${empty.map(m => `「## ${m}」`).join('・')} の節が「なし」だけだ。条件に当たらない節は見出しごと消せ。`] : []),
  ]

  return notes.length > 0 ? `${notes.join('')}（書式は pr skill の references/body.md）` : undefined
}

/** 本文に無い、要る節の名前。 */
export function missingPrSections(body: string): string[] {
  const names = sections(body).map(s => s.name)
  return REQUIRED_PR_SECTIONS.filter(s => !names.includes(s))
}

/** 本文の「マージ後にやること」節の、未チェックの `- [ ]` の数。 */
export function openAfterMergeItems(body: string): number {
  const section = sections(body).find(s => s.name === 'マージ後にやること')
  return section?.lines.filter(l => /^[ \t]*[-*][ \t]+\[ \]/.test(l)).length ?? 0
}

/** 画面のキャプチャの表の1行。画像はパスか、gh が上げたあとの URL。 */
export type CaptureRow = { what: string; before: string; after: string }

const CAPTURE_HEADING = /^##[ \t]+画面のキャプチャ[ \t]*$/
const CAPTURE_SUMMARY = /^<details><summary>実装前後のキャプチャ（([0-9]+) 件）<\/summary>$/
const CAPTURE_HEADER = '| 番号 | 何を確認したか | 実装前 | 実装後 |'
const CAPTURE_DIVIDER = '|---|---|---|---|'
const CAPTURE_ROW = /^\| [0-9]+ \| .+ \| !\[[^\]\n]*\]\([^\s)]+\) \| !\[[^\]\n]*\]\([^\s)]+\) \|$/

/** 表のセルに入れる文。改行は空白に、`|` は `\|` にする。 */
const cell = (text: string) => text.replace(/\s*\n\s*/g, ' ').replaceAll('|', '\\|').trim()

/** 「## 画面のキャプチャ」節の全文。実装前後の画像の表を details で畳む。 */
export function captureSection(rows: readonly CaptureRow[]): string {
  return [
    '## 画面のキャプチャ',
    '',
    `<details><summary>実装前後のキャプチャ（${rows.length} 件）</summary>`,
    '',
    CAPTURE_HEADER,
    CAPTURE_DIVIDER,
    ...rows.map((r, i) => `| ${i + 1} | ${cell(r.what)} | ![実装前 ${i + 1}](${r.before}) | ![実装後 ${i + 1}](${r.after}) |`),
    '',
    '</details>',
  ].join('\n')
}

/** 「## 画面のキャプチャ」節の、見出しの行と次の `## ` 見出しの行（無ければ末尾）の位置。コードブロックの中は数えない。節が無ければ undefined。 */
function captureRange(lines: readonly string[]): { start: number; end: number } | undefined {
  const inCode = codeBlockLines(lines)
  const start = lines.findIndex((l, i) => !inCode[i] && CAPTURE_HEADING.test(l))
  if (start === -1) return undefined
  const next = lines.findIndex((l, i) => i > start && !inCode[i] && /^##[ \t]/.test(l))

  return { start, end: next === -1 ? lines.length : next }
}

/** 本文の「## 画面のキャプチャ」節を section に差し替える。節が無ければ、body.md の並びで最後の節なので末尾に足す。 */
export function withCaptureSection(body: string, section: string): string {
  const lines = body.split('\n')
  const range = captureRange(lines)
  if (range === undefined) return `${body.trimEnd()}\n\n${section}\n`
  const rest = lines.slice(range.end)

  return [...lines.slice(0, range.start), ...section.split('\n'), ...(rest.length > 0 ? ['', ...rest] : [''])].join('\n')
}

/** 本文に、captureSection が組んだ形でない「## 画面のキャプチャ」節があるか。`</details>` より後ろは見ない（コマンドに埋めた本文の閉じの引用符などが続くため）。 */
export function handWrittenCaptureSection(body: string): boolean {
  const lines = body.split('\n')
  const range = captureRange(lines)
  if (range === undefined) return false
  const content = lines.slice(range.start + 1, range.end).map(l => l.trimEnd())
  const close = content.findIndex(l => l.startsWith('</details>'))
  const filled = content.slice(0, close === -1 ? content.length : close).filter(l => l !== '')
  const [summary = '', header, divider, ...rows] = filled
  const count = Number(CAPTURE_SUMMARY.exec(summary)?.[1] ?? -1)

  return close === -1 || header !== CAPTURE_HEADER || divider !== CAPTURE_DIVIDER || rows.length !== count || !rows.every(r => CAPTURE_ROW.test(r))
}
