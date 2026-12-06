type Context = 'bare' | 'single' | 'double' | 'cmdsub' | 'backtick'

const HEREDOC_WORD = /[A-Za-z0-9_.-]/

/**
 * コマンド文字列から、クォートの中身とヒアドキュメントの本文を落とす（クォート記号・`$(`・`<<区切り語` は残す）。
 *
 * @param keep true ならクォートの中身は残し、ヒアドキュメントの本文だけを落とす
 */
export function stripQuoted(command: string, keep = false): string {
  const stack: Context[] = ['bare']
  const pending: { word: string; dash: boolean }[] = []
  let out = ''
  let i = 0
  const n = command.length

  const readHeredocMarker = (start: number): number => {
    let j = start
    let dash = false
    if (command[j] === '-') {
      dash = true
      j++
    }
    while (j < n && (command[j] === ' ' || command[j] === '\t')) j++
    const q = command[j]
    let word = ''
    if (q === "'" || q === '"') {
      j++
      while (j < n && command[j] !== q) word += command[j++]
      j++
    } else {
      if (q === '\\') j++
      while (j < n && HEREDOC_WORD.test(command[j] ?? '')) word += command[j++]
    }
    out += '<<' + word
    if (word !== '') pending.push({ word, dash })
    return j
  }

  const skipHeredocBodies = (start: number): number => {
    let j = start
    for (const { word, dash } of pending) {
      while (j < n) {
        const e = command.indexOf('\n', j)
        let line = e === -1 ? command.slice(j) : command.slice(j, e)
        j = e === -1 ? n : e + 1
        if (dash) line = line.replace(/^\t+/, '')
        if (line === word) break
      }
    }
    pending.length = 0
    return j
  }

  while (i < n) {
    const c = command[i] ?? ''
    const nx = command[i + 1] ?? ''
    const st = stack[stack.length - 1]

    if (st === 'single') {
      if (c === "'") {
        stack.pop()
        out += c
      } else if (keep) out += c
      i++
      continue
    }

    if (st === 'double') {
      if (c === '\\') {
        if (keep) out += c + nx
        i += 2
        continue
      }
      if (c === '"') {
        stack.pop()
        out += c
        i++
        continue
      }
      if (c === '$' && nx === '(') {
        stack.push('cmdsub')
        out += '$('
        i += 2
        continue
      }
      if (c === '`') {
        stack.push('backtick')
        out += c
        i++
        continue
      }
      if (keep) out += c
      i++
      continue
    }

    // エスケープした1文字は区切り記号として働かないので `_` に、行末の `\` は行の継続なので空白にする。
    if (c === '\\') {
      out += keep ? c + nx : nx === '\n' ? ' ' : '_'
      i += 2
      continue
    }
    if (c === '\n' && pending.length > 0) {
      out += c
      i = skipHeredocBodies(i + 1)
      continue
    }
    if (c === '<' && nx === '<' && command[i + 2] === '<') {
      out += '<<<'
      i += 3
      continue
    }
    if (c === '<' && nx === '<') {
      i = readHeredocMarker(i + 2)
      continue
    }
    if (c === "'") {
      stack.push('single')
      out += c
      i++
      continue
    }
    if (c === '"') {
      stack.push('double')
      out += c
      i++
      continue
    }
    if (c === '$' && nx === '(') {
      stack.push('cmdsub')
      out += '$('
      i += 2
      continue
    }
    if (c === ')' && st === 'cmdsub') {
      stack.pop()
      out += c
      i++
      continue
    }
    if (c === '`') {
      if (st === 'backtick') stack.pop()
      else stack.push('backtick')
      out += c
      i++
      continue
    }
    out += c
    i++
  }
  return out
}

/** サブシェル `( … )`・コマンド置換 `$( … )` の中を落とす。中の `cd` 等は呼び出し元へ持ち越されない。 */
export function outsideSubshells(stripped: string): string {
  let depth = 0
  let out = ''
  for (const c of stripped) {
    if (c === '(') {
      depth++
      continue
    }
    if (c === ')' && depth > 0) {
      depth--
      continue
    }
    if (depth === 0) out += c
  }
  return out
}
