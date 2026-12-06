import { hasFlag } from './command'

const ALWAYS_READONLY = new Set([
  'status', 'log', 'show', 'diff', 'rev-parse', 'rev-list', 'ls-files', 'ls-tree', 'ls-remote', 'cat-file', 'blame', 'describe',
  'shortlog', 'merge-base', 'name-rev', 'for-each-ref', 'show-ref', 'grep', 'check-ignore', 'check-attr', 'var', 'help', 'version',
  'count-objects', 'diff-tree', 'diff-index', 'diff-files', 'whatchanged', 'range-diff', 'cherry', 'show-branch', 'verify-commit',
  'verify-tag', 'fsck', '--version', '--help',
])

const VALUE_GLOBAL_FLAGS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace'])
const BARE_GLOBAL_FLAG = /^(--no-pager|--paginate|-p|-P|--bare|--no-optional-locks|--no-replace-objects|--literal-pathspecs|--git-dir=.*|--work-tree=.*)$/

/** `git` の次の語から、大域オプションを飛ばしたサブコマンド以降の語を返す。 */
export function gitSubcommandWords(args: readonly string[]): string[] {
  let i = 0
  while (i < args.length) {
    const w = args[i] ?? ''
    if (VALUE_GLOBAL_FLAGS.has(w)) i += 2
    else if (BARE_GLOBAL_FLAG.test(w)) i++
    else break
  }
  return args.slice(i)
}

/** サブコマンドと引数（大域オプションは除いたもの）が読み取り専用か。 */
export function isReadonlyGit(sub: string, args: readonly string[]): boolean {
  // log / diff 等の --output=<file> は結果をファイルへ書く
  if (hasFlag(/^--output(=|$)/, args)) return false
  if (ALWAYS_READONLY.has(sub)) return true
  const first = args[0] ?? ''
  switch (sub) {
    case 'symbolic-ref':
      return args.length <= 2 && !hasFlag(/^(-d|--delete|-m)$/, args)
    case 'branch':
      return (
        !hasFlag(/^(-[dDmMcCfu]|--delete|--move|--copy|--force|--set-upstream-to.*|--unset-upstream|--edit-description|-[a-zA-Z]*[dDmMcC][a-zA-Z]*)$/, args) &&
        (!hasFlag(/^[^-]/, args) || hasFlag(/^(-l|--list|--contains|--merged|--no-merged|--points-at)$/, args))
      )
    case 'tag':
      return (
        (args.length === 0 || hasFlag(/^(-l|--list|-n[0-9]*|--contains|--points-at|--merged|--no-merged|--sort.*)$/, args)) &&
        !hasFlag(/^(-[adfsu]|--annotate|--sign|--delete|--force)$/, args)
      )
    case 'remote':
      return args.length === 0 || first === '-v' || first === 'show' || first === 'get-url'
    case 'config': {
      if (hasFlag(/^(--unset|--unset-all|--add|--replace-all|--rename-section|--remove-section|--edit|-e)$/, args)) return false
      if (hasFlag(/^(--get|--get-all|--get-regexp|--list|-l|--show-origin|--show-scope|--get-urlmatch)$/, args)) return true
      return args.filter(w => !w.startsWith('-')).length === 1
    }
    case 'stash':
      return first === 'list' || first === 'show'
    case 'worktree':
      return first === 'list'
    case 'reflog':
      return args.length === 0 || first === 'show' || first.startsWith('-')
    case 'apply':
      return hasFlag(/^(--check|--stat|--numstat|--summary)$/, args) && !hasFlag(/^(--index|--cached|--apply)$/, args)
    case 'clean':
      return hasFlag(/^(-n|--dry-run|-[a-zA-Z]*n[a-zA-Z]*)$/, args)
    case 'notes':
      return args.length === 0 || first === 'list' || first === 'show'
    default:
      return false
  }
}
