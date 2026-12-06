import { quotedCommandWords } from './command'
import { gitSubcommandWords } from './git-readonly'

/** 値を次の語に取る git commit のオプション。 */
const VALUE_FLAGS = new Set(['-m', '--message', '-F', '--file', '-C', '--reuse-message', '-c', '--reedit-message', '--author', '--date', '--fixup', '--squash', '-t', '--template', '--cleanup', '--trailer'])
/** 短いオプションのうち、ステージに無い変更をコミットに入れるもの（-a・-i・-o）と、値を取るもの。 */
const UNSTAGED_SHORT = /[aio]/
const VALUE_SHORT = /[mFCct]/

function unstagedArgs(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? ''
    if (a === '--') return i < args.length - 1
    if (/^--(all|include|only)$/.test(a)) return true
    if (VALUE_FLAGS.has(a)) {
      i++
      continue
    }

    if (a.startsWith('--')) continue
    if (!a.startsWith('-')) return true
    for (const [j, c] of [...a.slice(1)].entries()) {
      if (UNSTAGED_SHORT.test(c)) return true
      if (!VALUE_SHORT.test(c)) continue
      if (j === a.length - 2) i++
      break
    }
  }

  return false
}

/** git commit が、ステージした分のほかの変更もコミットに入れるか（同じコマンドの前の git add・-a・--include・--only・パスの指定）。 */
export function commitsUnstaged(command: string): boolean {
  let added = false
  for (const ws of quotedCommandWords(command)) {
    if (ws[0] !== 'git') continue
    const [sub, ...args] = gitSubcommandWords(ws.slice(1))
    if (sub === 'add') added = true
    if (sub === 'commit' && (added || unstagedArgs(args))) return true
  }

  return false
}
