import { quotedCommandWords } from '../shell/command'
import { gitSubcommandWords, isReadonlyGit } from '../shell/git-readonly'
import { hasFileRedirect, isGhApiWrite, REDIRECT_NOOP } from '../shell/state-change'
import { stripQuoted } from '../shell/strip'

const READONLY_COMMANDS = new Set([
  'cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'rg', 'find', 'ls', 'wc', 'sort', 'uniq', 'cut', 'tr', 'nl', 'file', 'stat', 'du',
  'jq', 'diff', 'basename', 'dirname', 'realpath', 'readlink', 'pwd', 'echo', 'printf', 'true', 'false', 'test', '[', 'which',
  'column', 'comm', 'od', 'hexdump', 'strings', 'shasum', 'md5', 'date', 'sed', 'git', 'gh', 'cd', 'base64', 'awk',
])
const RESERVED = new Set(['if', 'then', 'else', 'elif', 'fi', 'while', 'until', 'do', 'done', 'time', '!', '{', '}', 'esac'])
const FIND_WRITE = /^-(delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/
const SED_WRITE_SCRIPT = /(^|[;{}\s/0-9$,!])[wWe](\s|$)/
const AWK_WRITE = /\b(system|getline)\b|\bprintf?\b[^;}]*[>|]/
const GH_READONLY = /^(pr|issue|run|release|repo|label|workflow) (view|list|diff|checks|status)$|^search /

/** git の大域オプションの設定の上書き（`-c core.fsmonitor=<コマンド>` 等で任意のコマンドが走る）と、読み取り以外のサブコマンドを止める。 */
function gitDenial(args: readonly string[]): string | undefined {
  const [sub = '', ...rest] = gitSubcommandWords(args)
  const globals = args.slice(0, args.length - rest.length - 1)
  if (globals.some(a => a === '-c' || a.startsWith('--config-env'))) return 'git -c'
  if (sub === 'grep' && rest.some(a => /^(-O|--open-files-in-pager)/.test(a))) return 'git grep -O'
  return isReadonlyGit(sub, rest) ? undefined : `git ${sub}`
}

/** gh は Issue・PR 等の参照と、書き込みでない gh api だけ通す。 */
function ghDenial(ws: readonly string[]): string | undefined {
  const args = ws.slice(1).filter((a, i, all) => !/^(-R|--repo)(=|$)/.test(a) && !/^(-R|--repo)$/.test(all[i - 1] ?? ''))
  if (args[0] === 'api') return isGhApiWrite(['gh', ...args]) ? 'gh api の書き込み' : undefined
  return GH_READONLY.test(args.slice(0, 2).join(' ')) ? undefined : `gh ${args.slice(0, 2).join(' ')}`
}

/** 1つのコマンドの語が読み取りに収まらなければ、止める理由の語を返す。 */
function writingCommand(ws: readonly string[]): string | undefined {
  const name = (ws[0] ?? '').split('/').at(-1) ?? ''
  const args = ws.slice(1)
  if (!READONLY_COMMANDS.has(name)) return name
  switch (name) {
    case 'find':
      return args.some(a => FIND_WRITE.test(a)) ? 'find の書き込み・実行' : undefined
    case 'sed':
      return !args.includes('-n') || args.some(a => /^(-i|--in-place)/.test(a) || SED_WRITE_SCRIPT.test(a)) ? 'sed は -n の読み取りだけ' : undefined
    case 'sort':
      return args.some(a => /^(-o|--output|--compress-program)/.test(a)) ? 'sort の出力ファイル・圧縮コマンド' : undefined
    case 'uniq':
      return args.filter(a => a === '-' || !a.startsWith('-')).length >= 2 ? 'uniq の出力ファイル' : undefined
    case 'file':
      return args.some(a => /^(-C|--compile)$/.test(a)) ? 'file -C' : undefined
    case 'base64':
      return args.some(a => /^(-o|--output)/.test(a)) ? 'base64 の出力ファイル' : undefined
    case 'awk':
      return args.some(a => AWK_WRITE.test(a)) ? 'awk の書き込み・コマンドの実行' : undefined
    case 'rg':
      return args.some(a => /^--pre(=|$)/.test(a)) ? 'rg --pre' : undefined
    case 'git':
      return gitDenial(args)
    case 'gh':
      return ghDenial([name, ...args])
    default:
      return undefined
  }
}

/** 予約語・for / case の行と、`/dev/null`・fd の複製へのリダイレクトを除いた、1つずつのコマンドの語。 */
function commandWords(command: string): string[][] {
  return quotedCommandWords(withoutSubstitutionEnds(stripQuoted(command, true).replace(REDIRECT_NOOP, ' ').replaceAll('`', ';')))
    .map(ws => ws.slice(ws.findIndex(w => !RESERVED.has(w))))
    .filter(ws => ws.length > 0 && !RESERVED.has(ws[0] ?? '') && ws[0] !== 'for' && ws[0] !== 'case')
}

/** クォートの外の `$(` を区切りに、対になる `)` を空白にする。`wc -l $(find .) README.md` の README.md をコマンドと取り違えないため。 */
function withoutSubstitutionEnds(text: string): string {
  let out = ''
  let quote: string | undefined
  let depth = 0
  for (let i = 0; i < text.length; i++) {
    const c = text[i] ?? ''
    if (quote !== undefined) {
      if (c === quote) quote = undefined
      out += c
    } else if (c === "'" || c === '"') {
      quote = c
      out += c
    } else if (c === '$' && text[i + 1] === '(') {
      depth++
      out += '; '
      i++
    } else if (c === ')' && depth > 0) {
      depth--
      out += ' '
    } else out += c
  }

  return out
}

/** 読み取りのコマンドと extra の外のコマンドがあれば、止めたものを返す。 */
function readonlyViolation(command: string, extra: ReadonlySet<string> = new Set()): string | undefined {
  if (hasFileRedirect(stripQuoted(command))) return 'ファイルへのリダイレクト'

  return commandWords(command)
    .map(ws => (extra.has((ws[0] ?? '').split('/').at(-1) ?? '') ? undefined : writingCommand(ws)))
    .find(w => w !== undefined)
}

export const BROWSER_OPERATOR = 'nt-developer:browser-operator'


/** nt-developer の agent の Bash の拒否文。無人でも書き込みをさせない。止めなければ undefined。 */
export function agentBashDenial(type: string | undefined, command: string): string | undefined {
  if (type === BROWSER_OPERATOR) {
    const found = readonlyViolation(command, new Set(['orca', 'mkdir']))
    return found === undefined ? undefined : `🚫 browser-operator の Bash は orca・mkdir と読み取りのコマンドだけ使える（止めたもの: ${found}）。リポジトリのファイルを編集するな。`
  }

  return undefined
}
