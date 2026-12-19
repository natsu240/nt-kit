/** 行内の空白。grep の行単位の判定に合わせ、改行をまたがない。 */
export const SP = '[ \\t]'
/** 空白以外の1文字。 */
export const NSP = '[^ \\t\\n]'

const SEPARATOR = `(?:^|[;&|(]|\\$\\()${SP}*`
const ENV_AND_PATH = `(?:[A-Za-z_][A-Za-z0-9_]*=${NSP}*${SP}+)*(?:[A-Za-z0-9_.-]*/)*`

/**
 * コマンドとして実行され得る位置（行頭・`;` `&` `|` `(` の直後・コマンド置換の直後。先頭の環境変数代入とパスは飛ばす）。
 *
 * 空白の直後まで許すと、文中に現れただけの語（`grep -E "gh pr review"` の中身等）に当たる。
 */
export const CMD_HEAD = SEPARATOR + ENV_AND_PATH

/** `CMD_HEAD` に加え、ループ・条件分岐の予約語（`do aws` の `do` 等）の直後もコマンドの位置と見なす。 */
export const COMPOUND_CMD_HEAD = `${SEPARATOR}(?:(?:if|then|else|elif|while|until|do|time|!|\\{)${SP}+)*${ENV_AND_PATH}`

/** `git` とサブコマンドの間の大域オプション（`-C <dir>` 等）を飛ばす部分。`${CMD_HEAD}${GIT_SUB}push` の形で使う。 */
export const GIT_SUB = `git(?:${SP}+(?:-C|-c|--git-dir|--work-tree|--namespace)${SP}+${NSP}+|${SP}+--(?:no-pager|paginate|bare|no-replace-objects|literal-pathspecs|no-optional-locks|git-dir=${NSP}*|work-tree=${NSP}*)|${SP}+-[pP])*${SP}+`

/** `gh` とサブコマンドの間の `-R <repo>` / `--repo <repo>` / `--repo=<repo>` を飛ばす部分。`${CMD_HEAD}${GH_SUB}pr` の形で使う。 */
export const GH_SUB = `gh(?:${SP}+(?:-R|--repo)${SP}+${NSP}+|${SP}+--repo=${NSP}+)*${SP}+`

/** `CMD_HEAD` に続けた正規表現を、行頭が各行の頭に当たる形で作る。 */
export function atCommandHead(rest: string): RegExp {
  return new RegExp(CMD_HEAD + rest, 'm')
}

/** 空白で語に分ける。 */
export function words(segment: string): string[] {
  return segment.split(/\s+/).filter(w => w !== '')
}

/** クォートの外の空白で語に分け、クォート記号を外す。クォートの中の空白では分けない。 */
export function shellWords(text: string): string[] {
  const out: string[] = []
  let current: string | undefined
  let quote: string | undefined
  for (const c of text) {
    if (quote !== undefined) {
      if (c === quote) quote = undefined
      else current += c
    } else if (c === "'" || c === '"') {
      quote = c
      current ??= ''
    } else if (/\s/.test(c)) {
      if (current !== undefined) out.push(current)
      current = undefined
    } else current = (current ?? '') + c
  }
  if (current !== undefined) out.push(current)
  return out
}

/** 語のどれかが正規表現に当たるか。 */
export function hasFlag(re: RegExp, args: readonly string[]): boolean {
  return args.some(w => re.test(w))
}

/** `&&` `||` `;` `|` で区切った区間に分ける。 */
export function segments(stripped: string): string[] {
  return stripped.split(/&&|\|\||;|\||\n/)
}

/** コマンド置換・サブシェル・パイプ等も区切りにして、1つずつのコマンドの語に分ける（先頭の環境変数代入は落とす）。 */
export function simpleCommands(stripped: string): string[][] {
  return stripped
    .replaceAll('$(', ';')
    .split(/[;\n|&()`]/)
    .map(segment => {
      const ws = words(segment)
      while (ws.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(ws[0] ?? '')) ws.shift()
      return ws
    })
    .filter(ws => ws.length > 0)
}

/** クォートの外の区切り（`;` `|` `&` `(` `)` 改行）で1つずつのコマンドに分け、クォート記号を外した語にする（先頭の環境変数代入は落とす）。ヒアドキュメントの本文は先に落としておけ。 */
export function quotedSimpleCommands(text: string): string[][] {
  const out: string[] = []
  let current = ''
  let quote: string | undefined
  for (let i = 0; i < text.length; i++) {
    const c = text[i] ?? ''
    if (quote !== undefined) {
      if (c === quote) quote = undefined
      else current += c
      continue
    }
    if (c === "'" || c === '"') quote = c
    else if (';|&()\n'.includes(c)) {
      out.push(current)
      current = ''
    } else current += c
  }
  out.push(current)
  return out
    .map(segment => {
      const ws = words(segment)
      while (ws.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(ws[0] ?? '')) ws.shift()
      return ws
    })
    .filter(ws => ws.length > 0)
}

/** quotedSimpleCommands と同じ区切りで分け、クォートの中の空白では語を分けない。ヒアドキュメントの本文は先に落としておけ。 */
export function quotedCommandWords(text: string): string[][] {
  const out: string[] = []
  let current = ''
  let quote: string | undefined
  for (const c of text) {
    if (quote !== undefined) {
      if (c === quote) quote = undefined
      current += c
      continue
    }
    if (c === "'" || c === '"') quote = c
    if (';|&()\n'.includes(c)) {
      out.push(current)
      current = ''
    } else current += c
  }
  out.push(current)
  return out
    .map(segment => {
      const ws = shellWords(segment)
      while (ws.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(ws[0] ?? '')) ws.shift()
      return ws
    })
    .filter(ws => ws.length > 0)
}

const MERGE_VALUE_FLAGS = new Set(['-R', '--repo', '-t', '--subject', '-b', '--body', '-F', '--body-file', '-A', '--author-email', '--match-head-commit'])

/** クォートを落としたコマンドの最初の `gh pr merge` の PR 番号。番号を省いていれば undefined。 */
export function ghPrMergeNumber(stripped: string): number | undefined {
  const m = atCommandHead(`${GH_SUB}pr${SP}+merge((?:${SP}[^;&|)\\n]*)?)`).exec(stripped)
  return m ? mergeArgsNumber(m[1] ?? '') : undefined
}

/** `gh pr merge` に続く引数の PR 番号。 */
function mergeArgsNumber(segment: string): number | undefined {
  const args = words(segment)
  for (let i = 0; i < args.length; i++) {
    const w = args[i] ?? ''
    if (MERGE_VALUE_FLAGS.has(w)) {
      i++
      continue
    }
    if (w.startsWith('-')) continue
    return /^[0-9]+$/.test(w) ? Number(w) : undefined
  }
  return undefined
}

/** 単独の `gh pr merge <番号> [--merge] [--delete-branch|-d]` なら中身を返す。他のコマンド・他のオプション（`-R` を含む）が混ざれば undefined。 */
export function singleGhPrMerge(stripped: string): { pr: number; deleteBranch: boolean } | undefined {
  if (/[;&|()<>`$\n]/.test(stripped.trim())) return undefined
  const [gh, sub, verb, ...args] = words(stripped)
  if (gh !== 'gh' || sub !== 'pr' || verb !== 'merge') return undefined
  let pr: number | undefined
  let deleteBranch = false
  for (const w of args) {
    if (pr === undefined && /^[0-9]+$/.test(w)) pr = Number(w)
    else if (w === '--delete-branch' || w === '-d') deleteBranch = true
    else if (w !== '--merge') return undefined
  }
  return pr === undefined ? undefined : { pr, deleteBranch }
}

/** PR を指す対象。`pr` を省けばカレントブランチの PR、`repo` を省けば作業ディレクトリの origin を指す。 */
export type PrTarget = { pr?: number; repo?: string }

/** マージになる呼び出し。opaque は PR を特定できないマージ、graphqlFiles は中身を読まないとマージか分からない GraphQL の入力ファイル。 */
export type MergeCall = { kind: 'pr'; target: PrTarget } | { kind: 'opaque' } | { kind: 'graphqlFiles'; paths: string[] }

/** `CMD_HEAD` に続けた正規表現を、全件を拾う形で作る。 */
function allAtCommandHead(rest: string): RegExp {
  return new RegExp(CMD_HEAD + rest, 'gm')
}

const PR_MERGE_ALL = allAtCommandHead(`${GH_SUB}pr${SP}+merge((?:${SP}[^;&|)\\n]*)?)`)
const GH_API_ALL = allAtCommandHead(`${GH_SUB}api(${SP}[^;&|)\\n]*)`)
const CURL_ALL = allAtCommandHead(`curl(${SP}[^;&|)\\n]*)`)
const GH_API = atCommandHead(`${GH_SUB}api(${SP}|$)`)
const GH_GRAPHQL = atCommandHead(`${GH_SUB}api${SP}+graphql(${SP}|$)`)
const CURL = atCommandHead(`curl(${SP}|$)`)
const REST_MERGE = /(?:repos\/)?([A-Za-z0-9_.{}-]+)\/([A-Za-z0-9_.{}-]+)\/pulls\/([0-9]+)\/merge(?![A-Za-z])/
const API_WRITE = /(^|[ \t])((-X|--method)[ \t=]*['"]?(PUT|POST)|-f|-F|--field|--raw-field|--input)([ \t='"]|$)/i
const CURL_PUT = /(^|[ \t])(-X|--request)[ \t=]*['"]?PUT/i
const INPUT_FILE = /(?:--input[ \t=]+|=@|(?:-d|--data|--data-binary|--data-urlencode)[ \t=]+@)['"]?([^ \t'"]+)/g
export const GRAPHQL_MERGE = /mergePullRequest|enablePullRequestAutoMerge/

/** `--input <パス>`・`-F name=@<パス>`・curl の `-d @<パス>` で渡したファイル。 */
function inputFiles(args: string): string[] {
  return [...args.matchAll(INPUT_FILE)].map(m => m[1] ?? '').filter(p => p !== '')
}

/** `-R` / `--repo` で指した `owner/repo`。 */
function repoOption(segment: string): string | undefined {
  return /(?:^|[ \t])(?:--repo|-R)[ \t=]+['"]?([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/.exec(segment)?.[1]
}

/** API のパスの `owner/repo`。`{owner}` のような gh の差し込みなら undefined。 */
function pathRepo(owner: string, repo: string): string | undefined {
  return owner.includes('{') || repo.includes('{') ? undefined : `${owner}/${repo}`
}

function prTarget(pr: number | undefined, repo: string | undefined): PrTarget {
  return { ...(pr === undefined ? {} : { pr }), ...(repo === undefined ? {} : { repo }) }
}

/**
 * コマンドの中のマージになる呼び出しを全部返す。`gh pr merge`（`--disable-auto` を除く）・`gh api` の REST のマージは対象の PR を、GraphQL・curl のマージは opaque を返す。
 *
 * gh api と curl の引数はクォートの中にパスや本文を書くので、コマンドとして呼ばれていることだけをクォートを落とした文字列で確かめ、引数は元の文字列から読む。
 */
export function mergeCalls(command: string, stripped: string): MergeCall[] {
  const calls: MergeCall[] = []
  for (const m of stripped.matchAll(PR_MERGE_ALL)) {
    const args = m[1] ?? ''
    if (!/(^|[ \t])--disable-auto([ \t]|$)/.test(args)) calls.push({ kind: 'pr', target: prTarget(mergeArgsNumber(args), repoOption(m[0])) })
  }
  if (GH_GRAPHQL.test(stripped) && GRAPHQL_MERGE.test(command)) calls.push({ kind: 'opaque' })
  for (const m of GH_API.test(stripped) ? command.matchAll(GH_API_ALL) : []) {
    const args = m[1] ?? ''
    const rest = REST_MERGE.exec(args)
    if (rest && API_WRITE.test(args)) calls.push({ kind: 'pr', target: prTarget(Number(rest[3]), pathRepo(rest[1] ?? '', rest[2] ?? '')) })
    if (/^[ \t]+graphql([ \t]|$)/.test(args) && inputFiles(args).length > 0) calls.push({ kind: 'graphqlFiles', paths: inputFiles(args) })
  }
  if (!CURL.test(stripped)) return calls
  if (GRAPHQL_MERGE.test(command) || (REST_MERGE.test(command) && CURL_PUT.test(command))) calls.push({ kind: 'opaque' })
  for (const m of command.matchAll(CURL_ALL)) {
    const args = m[1] ?? ''
    if (/graphql/.test(args) && inputFiles(args).length > 0) calls.push({ kind: 'graphqlFiles', paths: inputFiles(args) })
  }
  return calls
}

const PR_POST_ALL = allAtCommandHead(`${GH_SUB}pr${SP}+(?:review|comment)((?:${SP}[^;&|)\\n]*)?)`)
const PR_REVIEW_ALL = allAtCommandHead(`${GH_SUB}pr${SP}+review((?:${SP}[^;&|)\\n]*)?)`)
const API_POST_ALL = /repos\/([A-Za-z0-9_.{}-]+)\/([A-Za-z0-9_.{}-]+)\/(?:pulls|issues)\/([0-9]+)\/(?:reviews|comments)/g

/** `gh pr review|comment` の一致から、番号と `-R` を読んで投稿先にする。番号が無ければカレントブランチの PR。 */
function cliTargets(stripped: string, pattern: RegExp): PrTarget[] {
  return [...stripped.matchAll(pattern)].map(m => {
    const number = /(?:^|[ \t])([0-9]+)(?=[ \t]|$)/.exec(m[1] ?? '')?.[1]
    return prTarget(number === undefined ? undefined : Number(number), repoOption(m[0]))
  })
}

/** PR へのレビュー・コメントの投稿先を全部返す。`gh pr review|comment` の番号と `-R`、`gh api` のパスから読む。 */
export function postTargets(command: string, stripped: string): PrTarget[] {
  const api = GH_API.test(stripped) ? [...command.matchAll(API_POST_ALL)].map(m => prTarget(Number(m[3]), pathRepo(m[1] ?? '', m[2] ?? ''))) : []
  return [...cliTargets(stripped, PR_POST_ALL), ...api]
}

const API_PR_POST = /(?:^|[ \t'"/])repos\/([A-Za-z0-9_.{}-]+)\/([A-Za-z0-9_.{}-]+)\/pulls\/([0-9]+)\/(reviews|comments)(?=[ \t'"?]|$)/
const API_GET = /(^|[ \t])(-X|--method)[ \t=]*['"]?GET/i

/** `gh api` で POST する `pulls/<番号>/reviews` と、`in_reply_to` の無い `pulls/<番号>/comments` の投稿先を全部返す。 */
export function apiReviewPosts(command: string, stripped: string): PrTarget[] {
  if (!GH_API.test(stripped)) return []

  return [...command.matchAll(GH_API_ALL)].flatMap(m => {
    const args = m[1] ?? ''
    const path = API_PR_POST.exec(args)
    if (!path || API_GET.test(args) || !API_WRITE.test(args)) return []
    if (path[4] === 'comments' && /in_reply_to/.test(args)) return []

    return [prTarget(Number(path[3]), pathRepo(path[1] ?? '', path[2] ?? ''))]
  })
}

/** `gh pr review` の投稿先を全部返す。 */
export function reviewTargets(stripped: string): PrTarget[] {
  return cliTargets(stripped, PR_REVIEW_ALL)
}

/** シェルの1語として、単一引用符で囲んで渡す。 */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}
