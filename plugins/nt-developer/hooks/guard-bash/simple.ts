import { atCommandHead, CMD_HEAD, SP } from '../shell/command'
import { outsideSubshells, stripQuoted } from '../shell/strip'

const DELETE = atCommandHead('(rm|rmdir|unlink|shred)(\\s|$)')
const DELETE_WORD = /^(rm|rmdir|unlink|shred)$/
const CHAIN = new Set(['&&', '||', ';', '|', '\\;'])
const SAFE_VARIABLE = /^(\$HOME\/|\$\{HOME\}\/|\$TMPDIR\/|\$\{TMPDIR\}\/|\$\{HOME:-|\$\{TMPDIR:-)/

function unquote(word: string): string {
  return word.replace(/^'|'$/g, '').replace(/^"|"$/g, '')
}

/** rm 等に渡すパスを変数の展開だけで組んでいたら拒否文を返す（Claude Code 本体の安全確認が bypassPermissions でも確認を出す形）。 */
export function variableDeletePathDenial(command: string): string | undefined {
  if (!DELETE.test(stripQuoted(command))) return undefined
  // クォートの中の変数を見るので、引数はクォートを落とす前のコマンドから集める。
  let inDelete = false
  for (const word of command.split(/\s+/).filter(w => w !== '')) {
    if (CHAIN.has(word)) {
      inDelete = false
      continue
    }
    if (DELETE_WORD.test(unquote(word.slice(word.lastIndexOf('/') + 1)))) {
      inDelete = true
      continue
    }
    if (!inDelete || word.startsWith('-')) continue
    const path = unquote(word)
    if (SAFE_VARIABLE.test(path) || !path.startsWith('$')) continue
    return `🚫 削除対象のパス（${path}）を変数の展開だけで組んでいる。Claude Code 本体の安全確認が確認プロンプトを出す（hook でも permission rule でもないため bypassPermissions でも消せない）。消す対象を絶対パスでそのまま書け。パスが長くても書け。`
  }
  return undefined
}

// -c より前の `--noprofile`・`-O extglob` 等のオプションとその値も飛ばす。
const SHELL_C = `(sudo${SP}+)?(bash|sh|zsh|ksh|dash)(${SP}+[^ \\t\\n'"]+)*?${SP}+-[A-Za-z]*c[A-Za-z]*${SP}+`
const INLINE_SHELL_HEAD = atCommandHead(`${SHELL_C}['"]`)
const INLINE_SHELL = new RegExp(`${CMD_HEAD}${SHELL_C}('([^']*)'|"((?:[^"\\\\]|\\\\.)*)")`, 'gm')

/** shell -c の本文で rm 等を実行していたら拒否文を返す（Claude Code 本体の安全確認が bypassPermissions でも確認を出す形）。 */
export function inlineShellDeleteDenial(command: string, stripped: string): string | undefined {
  if (!INLINE_SHELL_HEAD.test(stripped)) return undefined
  for (const m of stripQuoted(command, true).matchAll(INLINE_SHELL)) {
    const body = m[5] ?? m[6] ?? ''
    if (!DELETE.test(stripQuoted(body))) continue
    return '🚫 shell -c（bash -c 等）の本文で rm 等の削除を実行するな。Claude Code 本体の安全確認が中身を検査できずに確認プロンプトを出す（hook でも permission rule でもないため bypassPermissions でも消せない）。shell -c で包まず、削除は対象を絶対パスで書いた単独のコマンドとして実行しろ。'
  }
  return undefined
}

/** 他の作業の完了を sleep + ポーリングで待つ背景実行なら拒否文を返す。 */
export function backgroundPollingDenial(command: string, runInBackground: boolean | undefined): string | undefined {
  if (runInBackground !== true) return undefined
  if (!/\bsleep\b/.test(command) || !/journal\.jsonl|\bpgrep\b|tasks\/\S*\.output/.test(command)) return undefined
  return [
    '🚫 バックグラウンド作業の完了を sleep + ポーリングで待とうとするな。',
    '   完了は harness が自動通知するので、通知を待つか他の作業を進めろ。Monitor ツールでストリームを見る方法もある。',
    '   ユーザーの手作業の完了確認も同様に、ポーリングでなく声をかけて確認しろ。',
  ].join('\n')
}

const CD = /(^|[;&|{])[ \t]*cd([ \t]|;|$)/m

/** 呼び出し元へ持ち越される cd なら拒否文を返す。 */
export function cdDenial(command: string): string | undefined {
  if (!CD.test(outsideSubshells(stripQuoted(command)))) return undefined
  return '🚫 Bash で cd を使うな。移動したディレクトリは次のコマンド以降もそのまま残る。対象パスを絶対パスで書き直せ（git なら `git -C <パス>`、その他は `ls /abs/path` のようにコマンドの引数で指定しろ）。'
}
