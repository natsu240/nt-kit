/** 計画の本文の節の位置（行番号）。本文は見出しの次の行から、終わりの行（isSectionEnd）・末尾の手前まで。末尾の空行は含めない。 */
export type PlanSection = { level: number; headingLine: number; start: number; end: number }

/** 節の終わりの行か。同じか上の階層の見出し・HTML コメントの始まりと終わり・単独の `<details>`・閉じていない `<details>` の中にある節（昔の畳んだ形）の `</details>`。 */
function isSectionEnd(line: string, level: number, folded: boolean): boolean {
  const m = /^(#{1,6})[ \t]/.exec(line)
  if (m && (m[1] ?? '').length <= level) return true
  if (/^<!--/.test(line) || /^-->/.test(line)) return true
  if (/^<details>[ \t]*$/.test(line)) return true
  return folded && /^<\/details>/.test(line)
}

/** 行の並びの終わりで閉じていない `<details>` の数。 */
function openDetails(lines: readonly string[]): number {
  let depth = 0
  for (const line of lines) {
    if (/^<details>/.test(line)) depth++
    else if (/^<\/details>/.test(line)) depth = Math.max(0, depth - 1)
  }
  return depth
}

/** 見出しの名前（`#` の数は問わない）が match に当たる最初の節。 */
export function findPlanSection(lines: readonly string[], match: (name: string) => boolean): PlanSection | undefined {
  let level = 0
  const at = lines.findIndex(l => {
    const m = /^(#{1,6})[ \t]+(.*?)[ \t]*$/.exec(l)
    if (m === null || !match(m[2] ?? '')) return false
    level = (m[1] ?? '').length
    return true
  })
  if (at === -1) return undefined
  const folded = openDetails(lines.slice(0, at)) > 0
  let end = lines.length
  for (let i = at + 1; i < lines.length; i++) {
    if (isSectionEnd(lines[i] ?? '', level, folded)) {
      end = i
      break
    }
  }
  while (end > at + 1 && (lines[end - 1] ?? '').trim() === '') end--
  return { level, headingLine: at, start: at + 1, end }
}

/** 見出しの名前が match に当たる最初の節の本文。節が無ければ undefined。 */
export function planSectionText(body: string, match: (name: string) => boolean): string | undefined {
  const lines = body.split('\n')
  const s = findPlanSection(lines, match)
  return s === undefined ? undefined : lines.slice(s.start, s.end).join('\n')
}

/** 計画の `画面キャプチャ:` の行の値。行が無ければ undefined。 */
export function planScreenCapture(body: string): '撮る' | '不要' | undefined {
  return /^画面キャプチャ: (撮る|不要)/m.exec(body)?.[1] as '撮る' | '不要' | undefined
}

/** 「触るファイル」の1件。path はディレクトリの段をつないだパス、note はパスの後ろの書き添え。 */
export type TouchedFile = { path: string; checked: boolean; note: string }

/** 行の先頭のパス。バッククォートで囲んでいればその中、無ければ最初の区切り（括弧・空白・中点）の手前。 */
function leadingPath(text: string): { path: string; note: string } {
  const quoted = /^`([^`]+)`(.*)$/.exec(text)
  if (quoted) return { path: quoted[1] ?? '', note: quoted[2] ?? '' }
  const path = text.split(/[（( 　・]/)[0] ?? ''
  return { path, note: text.slice(path.length) }
}

/**
 * 「触るファイル」の本文のチェックボックスの行を、上の段のディレクトリをつないだパスにする。
 *
 * ディレクトリの段はチェックボックスの無い `/` で終わる行で、字下げの深い行がその下に入る。Issue 用に `<details><summary><code>ディレクトリ</code>…` で畳んだ段は、`</details>` まで中の行をその下に入れる。
 */
export function touchedFiles(section: string): TouchedFile[] {
  const dirs: { indent: number; dir: string }[] = []
  const files: TouchedFile[] = []
  for (const line of section.split('\n')) {
    const summary = /^<details><summary><code>([^<]+)<\/code>/.exec(line)
    if (summary) {
      dirs.splice(0, dirs.length, { indent: -1, dir: summary[1] ?? '' })
      continue
    }
    if (/^<\/details>/.test(line)) {
      dirs.length = 0
      continue
    }
    const item = /^([ \t]*)- (\[[ x]\] )?(.*)$/.exec(line)
    if (item === null) continue
    const indent = (item[1] ?? '').length
    while (dirs.length > 0 && (dirs[dirs.length - 1]?.indent ?? 0) >= indent) dirs.pop()
    const { path, note } = leadingPath((item[3] ?? '').trim())
    if (item[2] === undefined) {
      if (path.endsWith('/')) dirs.push({ indent, dir: path })
      continue
    }
    files.push({ path: `${dirs.map(d => d.dir).join('')}${path}`, checked: item[2] === '[x] ', note })
  }
  return files
}

/** 計画の本文の「触るファイル」節の各件。節が無ければ空。 */
export function planTouchedFiles(body: string): TouchedFile[] {
  return touchedFiles(planSectionText(body, name => name === '触るファイル') ?? '')
}
