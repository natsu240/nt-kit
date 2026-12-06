import { sha256Hex } from './hash'

export type AddedLine = { file: string; line: number; text: string }

/** unified diff のうち、変更後の側で足した・変えた行。消したファイルの行は含めない。 */
export function addedLines(diff: string): AddedLine[] {
  const lines: AddedLine[] = []
  let file = ''
  let next = 0
  for (const raw of diff.split('\n')) {
    if (raw.startsWith('diff --git ')) {
      file = ''
      next = 0
      continue
    }

    if (next === 0 && raw.startsWith('+++ ')) {
      file = raw === '+++ /dev/null' ? '' : raw.slice(4).replace(/^b\//, '')
      continue
    }

    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw)
    if (hunk) {
      next = Number(hunk[1])
      continue
    }

    if (file === '' || next === 0) continue
    if (raw.startsWith('+')) lines.push({ file, line: next++, text: raw.slice(1) })
    else if (raw.startsWith(' ')) next++
  }

  return lines
}

export function normalizeLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/** ファイルと、空白の違いを無視した行の中身から作る鍵。行番号がずれても同じ行と見なす。 */
export async function lineKey(l: Pick<AddedLine, 'file' | 'text'>): Promise<string> {
  return (await sha256Hex(`${l.file}\n${normalizeLine(l.text)}`)).slice(0, 16)
}
