import { quotedSimpleCommands } from '../shell/command'
import { gitSubcommandWords, isReadonlyGit } from '../shell/git-readonly'
import { hasFileRedirect, isGhApiWrite, REDIRECT_NOOP } from '../shell/state-change'
import { stripQuoted } from '../shell/strip'

export const EXPLORER = 'nt-developer:explorer'
export const FULL_SEARCH = 'mcp__nt-developer__full_search'

const SHOWN_LINES = 200

const PERL_ESCAPE = /\\[dDsSwWbB]|\(\?/

/** 全件検索のパタンが拡張正規表現で別の意味になる書き方なら、直し方を返す。 */
export function patternDenial(pattern: string): string | undefined {
  if (pattern === '') return 'pattern を渡せ'
  if (!PERL_ESCAPE.test(pattern)) return undefined
  return `pattern は拡張正規表現（ERE）で読む。\\d・\\s・\\w・\\b・(?...) は ERE では別の意味になり、当たるはずの行を取りこぼす。[0-9]・[[:space:]]・[[:alnum:]_] 等に書き換えて呼び直せ。`
}

const READONLY_COMMANDS = new Set([
  'cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'rg', 'find', 'ls', 'wc', 'sort', 'uniq', 'cut', 'tr', 'nl', 'file', 'stat', 'du',
  'jq', 'diff', 'basename', 'dirname', 'realpath', 'readlink', 'pwd', 'echo', 'printf', 'true', 'false', 'test', '[', 'which',
  'column', 'comm', 'od', 'hexdump', 'strings', 'shasum', 'md5', 'date', 'sed', 'git', 'gh',
])
const RESERVED = new Set(['if', 'then', 'else', 'elif', 'fi', 'while', 'until', 'do', 'done', 'time', '!', '{', '}', 'esac'])
const FIND_WRITE = /^-(delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/
const SED_WRITE_SCRIPT = /(^|[;{}\s/0-9$,!])[wWe](\s|$)/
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
  return quotedSimpleCommands(stripQuoted(command, true).replace(REDIRECT_NOOP, ' ').replaceAll('`', ';'))
    .filter(ws => ws[0] !== 'for' && ws[0] !== 'case')
    .map(ws => ws.slice(ws.findIndex(w => !RESERVED.has(w))))
    .filter(ws => ws.length > 0 && !RESERVED.has(ws[0] ?? ''))
}

/** 読み取りのコマンドと extra の外のコマンドがあれば、止めたものを返す。 */
function readonlyViolation(command: string, extra: ReadonlySet<string> = new Set()): string | undefined {
  if (hasFileRedirect(stripQuoted(command))) return 'ファイルへのリダイレクト'

  return commandWords(command)
    .map(ws => (extra.has((ws[0] ?? '').split('/').at(-1) ?? '') ? undefined : writingCommand(ws)))
    .find(w => w !== undefined)
}

/** explorer の Bash が読み取りのコマンドだけでなければ、止める理由を返す。 */
export function explorerBashDenial(command: string): string | undefined {
  const found = readonlyViolation(command)
  if (found === undefined) return undefined
  return `🚫 explorer の Bash は読み取りのコマンドだけ使える（止めたもの: ${found}）。ファイルは Read、検索は Grep / Glob / ${FULL_SEARCH} で読め。git は log・show・blame 等、gh は view・list・diff と GET の gh api だけ使え。`
}

export const DESIGN_REVIEWER = 'nt-developer:design-reviewer'
export const BROWSER_OPERATOR = 'nt-developer:browser-operator'
export const OTEL_ANALYST = 'nt-developer:otel-analyst'

const CONVERSATION_LOGS = /\.claude\/projects\b/
const ES_WRITE = /-X[ \t]*['"]?(DELETE|PUT)\b|--request[ \t=]+['"]?(DELETE|PUT)\b|_delete_by_query|_update_by_query|_rollover|_forcemerge/

/** explorer 以外の nt-developer の agent の Bash の拒否文。止めなければ undefined。 */
export function agentBashDenial(type: string | undefined, command: string): string | undefined {
  if (type === DESIGN_REVIEWER) {
    const found = readonlyViolation(command)
    return found === undefined ? undefined : `🚫 design-reviewer の Bash は読み取りのコマンドだけ使える（止めたもの: ${found}）。リポジトリのファイル・Issue・PR を作るな・書き換えるな。`
  }

  if (type === BROWSER_OPERATOR) {
    const found = readonlyViolation(command, new Set(['orca', 'mkdir']))
    return found === undefined ? undefined : `🚫 browser-operator の Bash は orca・mkdir と読み取りのコマンドだけ使える（止めたもの: ${found}）。リポジトリのファイルを編集するな。`
  }

  if (type !== OTEL_ANALYST) return undefined
  if (CONVERSATION_LOGS.test(command)) return '🚫 会話ログ本体（~/.claude/projects）を Bash で読むな。mcp__nt-developer__otel_search・mcp__nt-developer__session_read を使え。'

  return ES_WRITE.test(command) ? '🚫 OTel のログを消す・書き換える操作（DELETE・PUT・_delete_by_query・_update_by_query・ロールオーバー等）はするな。読み取りと集計だけをしろ。' : undefined
}

const SEARCH_ENGINE = /^https?:\/\/(www\.)?(google\.[a-z.]+\/search|bing\.com\/search|duckduckgo\.com\/(html\/)?\?|search\.yahoo\.(co\.jp|com)\/search|yandex\.[a-z]+\/search|search\.brave\.com\/search)/i

/** 検索エンジンの結果ページの URL なら拒否文を返す。 */
export function searchEngineDenial(url: string): string | undefined {
  return SEARCH_ENGINE.test(url.trim()) ? '🚫 検索エンジンのページを開いて検索の代わりにするな。候補の URL は WebSearch で探し、本文は WebFetch か browser_open で読め。' : undefined
}

/** 全件検索の結果を、探した範囲・件数・ヒット行の順に並べる。 */
export function formatSearch(root: string, pattern: string, fileCount: number, paths: readonly string[], grepOut: string): string {
  const lines = grepOut.split('\n').filter(l => l !== '')
  const hitFiles = new Set(lines.map(l => l.slice(0, l.indexOf(':'))))
  const shown = [...paths.map(p => `path: ${p}`), ...lines]
  return [
    `探した範囲: ${root} の追跡・未追跡の全 ${fileCount} ファイル（.gitignore の対象は除く）の中身とパス。大文字小文字は区別しない`,
    `パタン: ${pattern}`,
    `パスのヒット: ${paths.length} 件 / 中身のヒット: ${lines.length} 行（${hitFiles.size} ファイル）`,
    ...shown.slice(0, SHOWN_LINES),
    ...(shown.length > SHOWN_LINES ? [`…ほか ${shown.length - SHOWN_LINES} 行は省いた。パタンを足して絞って呼び直せ`] : []),
  ].join('\n')
}
