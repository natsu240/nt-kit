import type { EngineInterface } from 'claude-code'
import { CMD_HEAD, GH_SUB, GIT_SUB, quotedSimpleCommands, simpleCommands } from './command'
import { gitSubcommandWords, isReadonlyGit } from './git-readonly'
import { isIgnored, resolvePath } from './repo'
import { stripQuoted } from './strip'

const EDGE = `(^|[ \\t\\n;&|(\`"'])`
const END = `([ \\t\\n;&|)\`"']|$)`

// 読み取りだけの調べ物（find・grep・jq・cat 等）は含めない。git の stash・clean・tag・apply・config は引数で決まるので gitWriteByArgs が見る。
const STATE_CHANGE = new RegExp(
  [
    `${EDGE}([A-Za-z0-9_.-]*/)*(rm|rmdir|mv|cp|mkdir|touch|tee|ln|chmod|chown|truncate|rsync)${END}`,
    `(sed|perl)[ \\t]+-i`,
    `${GIT_SUB}(add|commit|push|rm|mv|reset|restore|checkout|switch|merge|rebase|cherry-pick|revert|init|clone)([ \\t\\n;&|)]|$)`,
    `${GIT_SUB}branch[ \\t]+(-[dDmM]\\b|--delete\\b|--move\\b|[^- \\t])`,
    `${GH_SUB}(pr|issue|release|repo|api)[ \\t]+(create|edit|merge|review|delete|comment|close|reopen|ready|update)`,
    `(npm|pnpm|yarn|bun|pip3?|brew|apt|apt-get|gem|cargo|poetry|uv|uvx|composer)[ \\t]+(install|i|add|remove|rm|uninstall|un|update|up|upgrade|require)([ \\t\\n;&|)]|$)`,
    `go[ \\t]+(install|get)`,
    `claude[ \\t]+(mcp|plugin)[ \\t]+(add|remove|install|update)`,
    `${EDGE}(kill|pkill|killall|launchctl|crontab)([ \\t\\n;&|)"']|$)`,
    `defaults[ \\t]+write`,
    `artisan[ \\t]+(migrate(?!:status)|db:seed)`,
  ].join('|'),
  'm',
)

// 本文ごと実行するヒアドキュメント。本文は判定から落とすので、この形そのものを状態変更とみなす。
const HEREDOC_EXECUTED = new RegExp(`${CMD_HEAD}(sudo[ \\t]+)?(bash|sh|zsh|ksh|dash|fish|python[0-9.]*|node|deno|ruby|perl|php|osascript|ssh)([ \\t][^;&|\\n]*)?<<[^<]`, 'm')

const QUOTED_BODY_EXECUTED =
  /(^|[ \t\n;&|(`])(sudo|doas|env|nohup|timeout|time|watch|xargs|ssh|eval|source|bash|sh|zsh|ksh|dash|fish|python[0-9.]*|perl|ruby|node|deno|bun|php|osascript|awk|sed|make|npm|pnpm|yarn|docker|kubectl|claude)([ \t]|$)|[ \t]-exec(dir)?[ \t]/m

// /dev/null への書き捨てとファイル記述子の複製はファイルを作らない。
export const REDIRECT_NOOP = /([0-9]*>>?[ \t]*&[0-9-]+|&?[0-9]*>>?[ \t]*\/dev\/null)/g

// クライアントはコマンドとして呼ばれる位置の語だけを拾う。パスの一部（database/mysql/）は拾わない。
export const DB_CLIENT = /(^|[ \t\n;&|(])(\/[^ \t\n]*\/)?(mysql|mariadb|psql|mysqldump|sqlite3)([ \t]|$)|artisan[ \t]+db([ \t]|$)/m
export const TEST_DB = /(--database[= ]|-D[ \t]*)test_db([ \t]|$)|(mysql|mariadb|psql)[^;&|]*[ \t]test_db([ \t]|$)/m
const WRITE_SQL = /(?<!SHOW[ \t]+)\b(INSERT|UPDATE|DELETE|ALTER|CREATE|REPLACE|GRANT|REVOKE|RENAME)[ \t\n]/i

/** データベースのクライアントで書き込みの SQL を流すか（test_db 宛ては除く）。ws はクォート記号を外した1つのコマンドの語で、SQL の本文を含む。 */
function isDbWrite(ws: readonly string[]): boolean {
  const joined = ws.join(' ')
  return DB_CLIENT.test(joined) && !TEST_DB.test(joined) && WRITE_SQL.test(joined)
}

const WRAPPER = /^(sudo|doas|env|nohup|time|command|exec|npx|bunx)$/
const WRAPPER_VALUE_OPTION = /^-(u|g|p|C|S|-package)$/

/** 先頭の sudo・env・npx 等とそのオプション・環境変数の代入を飛ばした、実際に動くコマンドの語。先頭の語はパスを落とす。 */
function unwrapped(raw: readonly string[]): string[] {
  const basename = (w: string) => w.replace(/^.*\//, '')
  let i = 0
  while (WRAPPER.test(basename(raw[i] ?? ''))) {
    i++
    while (i < raw.length && (/^-/.test(raw[i] ?? '') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(raw[i] ?? ''))) i += WRAPPER_VALUE_OPTION.test(raw[i] ?? '') ? 2 : 1
  }
  return [basename(raw[i] ?? ''), ...raw.slice(i + 1)]
}

const AWS_WRITE_OP = /^(create-|delete-|put-|update-|deploy|invoke|start-|stop-|terminate-)/
const AWS_S3_WRITE = /^(cp|mv|rm|sync|mb|rb)$/
const AWS_NO_VALUE = /^--(debug|no-verify-ssl|no-paginate|no-sign-request|no-cli-pager|dryrun|recursive)$/

/** aws の大域オプションとその値を飛ばした、サービスと操作の語。 */
function awsPositionals(args: readonly string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    const w = args[i] ?? ''
    if (!w.startsWith('-')) out.push(w)
    else if (!w.includes('=') && !AWS_NO_VALUE.test(w)) i++
  }
  return out
}

/** デプロイ・クラウドの変更系のコマンドか。 */
function isDeploy(ws: readonly string[]): boolean {
  const [head = '', sub = ''] = ws
  if (head === 'cdk') return /^(deploy|destroy)$/.test(sub)
  if (head === 'sam') return /^(deploy|delete)$/.test(sub)
  if (head === 'serverless' || head === 'sls') return /^(deploy|remove)$/.test(sub)
  if (head === 'terraform' || head === 'tofu') return /^(apply|destroy)$/.test(sub)
  if (head === 'vercel') return sub === '' || sub === 'deploy' || sub.startsWith('-')
  if (head === 'firebase') return sub === 'deploy'
  if (head === 'gh') return sub === 'workflow' && ws[2] === 'run'
  if (head !== 'aws') return false
  const [service = '', op = ''] = awsPositionals(ws.slice(1))
  return service === 's3' ? AWS_S3_WRITE.test(op) : AWS_WRITE_OP.test(op)
}

const LOCAL_URL = /^(https?:\/\/)?(localhost|127\.0\.0\.1|\[::1\])([:/]|$)/
const HTTP_WRITE_METHOD = /^(POST|PUT|PATCH|DELETE)$/i
const CURL_BODY = /^(-d|--data.*|-F|--form.*|--json|-T|--upload-file)$|^-d./
const WGET_BODY = /^--(post-data|post-file|body-data|body-file)(=|$)|^--method=(POST|PUT|PATCH|DELETE)$/i

/** HTTP クライアントで外へ書き込みのリクエストを送るか（localhost 宛てだけなら送らないとみなす）。 */
function isHttpWrite(ws: readonly string[]): boolean {
  const [head = '', ...args] = ws
  if (!/^(curl|wget|xh|xhs|http|https)$/.test(head)) return false
  const urls = args.filter(a => /^https?:\/\//.test(a) || LOCAL_URL.test(a))
  if (urls.length > 0 && urls.every(u => LOCAL_URL.test(u))) return false
  if (head === 'curl') {
    return args.some((a, i) => CURL_BODY.test(a) || (/^(-X|--request)$/.test(a) && HTTP_WRITE_METHOD.test(args[i + 1] ?? '')) || /^-X(POST|PUT|PATCH|DELETE)$/i.test(a))
  }
  if (head === 'wget') return args.some(a => WGET_BODY.test(a))
  return HTTP_WRITE_METHOD.test(args.find(a => !a.startsWith('-')) ?? '') || args.some(a => /^[^-/:][^=:]*:?=/.test(a))
}

const GH_API_BODY = /^(-f|-F|--field|--raw-field|--input)$/

/** gh api で書き込みのリクエストを送るか。GraphQL は mutation のときだけ。 */
export function isGhApiWrite(ws: readonly string[]): boolean {
  if (ws[0] !== 'gh' || ws[1] !== 'api') return false
  const args = ws.slice(2)
  const method = args.find((a, i) => /^(-X|--method)$/.test(args[i - 1] ?? ''))
  if (method !== undefined) return HTTP_WRITE_METHOD.test(method)
  if (args.find(a => !a.startsWith('-')) === 'graphql') return args.some(a => /^query=\s*mutation\b/.test(a) || /^mutation\b/.test(a))
  return args.some(a => GH_API_BODY.test(a))
}

/** パッケージマネージャ・gh の設定を書き換えるか。 */
function isConfigWrite(ws: readonly string[]): boolean {
  const [head = '', sub = '', op = ''] = ws
  if (/^(npm|pnpm|yarn)$/.test(head)) return sub === 'config' && /^(set|delete|rm)$/.test(op)
  return head === 'gh' && sub === 'config' && op === 'set'
}

/** デプロイ・データベースへの書き込み・外への HTTP の書き込み・設定の書き換えを含むか。 */
function isExternalWrite(command: string): boolean {
  return quotedSimpleCommands(stripQuoted(command, true)).some(raw => {
    const ws = unwrapped(raw)
    return isDbWrite(ws) || isDeploy(ws) || isHttpWrite(ws) || isGhApiWrite(ws) || isConfigWrite(ws)
  })
}

/** 状態を変える操作を含むか。クォートの中身は、中身を実行する形（`bash -c` 等）のときだけ判定に載せる。 */
export function isStateChangeCommand(command: string): boolean {
  if (command === '') return false
  const stripped = stripQuoted(command)
  if (STATE_CHANGE.test(stripped) || HEREDOC_EXECUTED.test(stripped) || gitWriteByArgs(stripped) || isExternalWrite(command)) return true
  if (QUOTED_BODY_EXECUTED.test(stripped) && STATE_CHANGE.test(stripQuoted(command, true))) return true
  return hasFileRedirect(stripped)
}

/** クォートの中身を落としたコマンドに、ファイルへ書き出すリダイレクトがあるか。 */
export function hasFileRedirect(stripped: string): boolean {
  return stripped.replace(REDIRECT_NOOP, '').includes('>')
}

/** 引数で書き込みになる git の stash・clean・tag・apply・config を含むか。 */
function gitWriteByArgs(stripped: string): boolean {
  return simpleCommands(stripped).some(ws => {
    if ((ws[0] ?? '').replace(/^.*\//, '') !== 'git') return false
    const rest = gitSubcommandWords(ws.slice(1))
    const sub = rest[0] ?? ''
    return ['stash', 'clean', 'tag', 'apply', 'config'].includes(sub) && !isReadonlyGit(sub, rest.slice(1))
  })
}

const READ_ONLY_ARGS = /^(cat|grep|egrep|fgrep|rg|head|tail|jq|wc|sort|uniq|diff|cmp|ls|find|stat|file|echo|printf|cut|tr|base64|shasum|md5|xxd|od|test|\[|less|realpath|readlink|dirname|basename|du)$/

/** 書き込み先になり得る語。リダイレクト先と、読み取り専用コマンド以外の引数を拾い、cp 等は最後の引数だけを拾う。 */
export function writeTargetTokens(text: string): string[] {
  const out: string[] = []
  const flat = text.replace(/[0-9]*[<>]&[0-9-]+/g, '').replaceAll('&>', '>')
  for (const segment of flat.split(/[\n|&;()]/)) {
    const toks = segment.split(/\s+/).filter(t => t !== '')
    const positional: string[] = []
    let next: 'target' | 'input' | undefined
    let head: string | undefined
    for (const tok of toks) {
      if (next === 'target') {
        next = undefined
        out.push(tok)
        continue
      }
      if (/^[0-9]?>>?$/.test(tok)) {
        next = 'target'
        continue
      }
      if (/^[0-9]?<$/.test(tok)) {
        next = 'input'
        continue
      }
      if (/>./.test(tok)) {
        out.push(tok.slice(tok.lastIndexOf('>') + 1))
        continue
      }
      if (/^<./.test(tok)) continue
      if (next === 'input') {
        next = undefined
        continue
      }
      if (head === undefined) {
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) out.push(tok)
        else head = tok.replace(/^.*\//, '')
        continue
      }
      positional.push(tok)
    }
    if (head === undefined || READ_ONLY_ARGS.test(head)) continue
    if (['cp', 'rsync', 'ln', 'install', 'scp'].includes(head)) {
      const last = [...positional].reverse().find(p => !p.startsWith('-'))
      if (last !== undefined) out.push(last)
    } else out.push(...positional)
  }
  return out
}

/** `NAME=<値>` を後ろの `$NAME`・`${NAME}` へ展開する。 */
function expandAssignedValues(text: string): string {
  let out = text
  for (const m of text.matchAll(/(?:^|[ \t\n;&|(])([A-Za-z_][A-Za-z0-9_]*)=([^ \t\n;&|)]+)/g)) {
    const [, name = '', value = ''] = m
    out = out.replaceAll(`\${${name}}`, value).replaceAll(`$${name}`, value)
  }
  return out
}

/** 書き込み先として除外してよいパス（一時領域・内部状態・計画書のキャプチャ置き場・gitignore 対象）か。 */
async function isExemptPath($: EngineInterface, token: string, cwd: string): Promise<boolean> {
  if (/^(\/tmp\/|\/private\/tmp\/|\/dev\/null$)/.test(token)) return true
  if (/^(\$TMPDIR\/|\$\{TMPDIR\}\/|\$\{TMPDIR:-|\$HOME\/\.claude\/state\/|\$\{HOME\}\/\.claude\/state\/)/.test(token)) return true
  const home = (await $.env.get('HOME')) ?? ''
  const tmpdir = ((await $.env.get('TMPDIR')) ?? '').replace(/\/$/, '')
  if (tmpdir !== '' && token.startsWith(`${tmpdir}/`)) return true
  if (home !== '' && token.startsWith(`${home}/.claude/state/`)) return true
  if (cwd === '' || token.includes('..')) return false
  return isIgnored($, resolvePath(token, cwd))
}

/** 書き込み先が除外してよいパスだけのコマンドか。パスはクォートを外し変数を展開してから拾う。 */
export async function isExemptPathOnlyCommand($: EngineInterface, command: string, cwd: string): Promise<boolean> {
  const expanded = expandAssignedValues(stripQuoted(command, true).replace(/["']/g, ''))
  let found = false
  for (const raw of writeTargetTokens(expanded)) {
    const token = raw.includes('=') ? raw.slice(raw.indexOf('=') + 1) : raw
    if (!token.includes('/')) continue
    found = true
    if (!(await isExemptPath($, token, cwd))) return false
  }
  return found
}

/** 一時フォルダの下のパスか。 */
export async function isScratchPath($: EngineInterface, path: string): Promise<boolean> {
  if (/^(\/tmp\/|\/private\/tmp\/)/.test(path)) return true
  const tmpdir = ((await $.env.get('TMPDIR')) ?? '').replace(/\/$/, '')
  return tmpdir !== '' && path.startsWith(`${tmpdir}/`)
}

/** 計画・ワークツリーの検査の対象になる Bash か（状態を変え、除外先だけへの書き込みでない。外への書き込みは書き込み先によらず対象）。 */
export async function isBashInScope($: EngineInterface, command: string, cwd: string): Promise<boolean> {
  if (!isStateChangeCommand(command)) return false
  return isExternalWrite(command) || !(await isExemptPathOnlyCommand($, command, cwd))
}
