import { COMPOUND_CMD_HEAD, SP } from '../shell/command'
import { stripQuoted } from '../shell/strip'

const AWS = new RegExp(`${COMPOUND_CMD_HEAD}aws${SP}`, 'm')
const AWS_NEEDS_PROFILE = new RegExp(`${COMPOUND_CMD_HEAD}aws(?!${SP}+(?:--version|help|configure)(?:${SP}|$))${SP}`, 'm')
const HAS_PROFILE = new RegExp(`(--profile[ \\t=]|AWS_PROFILE=)`)
const PROFILE_CHARS = '[A-Za-z0-9_.:@/-]+'
/** 変数は後ろに文字が続かないものだけ拾う。`${E}-prd` の `${E}` だけを解くと別の profile になる。 */
const PROFILE_NAME = new RegExp(`(?:--profile[ \\t]+|--profile=|AWS_PROFILE=|AWS_DEFAULT_PROFILE=)["']?(\\$\\{?[A-Za-z_][A-Za-z0-9_]*\\}?(?=["'\\s;&|)]|$)|${PROFILE_CHARS})`, 'g')
const LITERAL_PROFILE = new RegExp(`^(["']?)(${PROFILE_CHARS})\\1$`)
const READONLY_PREFIX = /^(describe|get|list|batch-get|lookup|filter|search|head)/
const READONLY_EXACT = new Set(['help', 'ls', 'tail', 'wait', 'start-query', 'stop-query', 'get-query-results', 'test-metric-filter', 'start-live-tail', 'stop-live-tail', 'generate-query', 'list-profiles', 'query', 'scan', 'presign', 'login', 'detect-stack-drift', 'detect-stack-resource-drift'])
// サービス名・操作名より前に置けるのはグローバルオプションだけなので、値を取るものはこの一覧で足りる。
const VALUE_FLAGS = new Set(['--profile', '--region', '--output', '--endpoint-url', '--query', '--color', '--ca-bundle', '--cli-read-timeout', '--cli-connect-timeout', '--cli-binary-format'])

function isReadonlyOperation(operation: string): boolean {
  const op = operation.toLowerCase()
  return READONLY_EXACT.has(op) || READONLY_PREFIX.test(op)
}

/** 区間の中の aws 呼び出しの「サービス 操作」を、本番を変えるものだけ返す。 */
function mutatingOperation(segment: string): string | undefined {
  if (!/(^|\s)([A-Za-z0-9_.-]*\/)*aws\s/.test(segment)) return undefined
  const tokens = segment.split(/\s+/).filter(t => t !== '')
  const start = tokens.findIndex(t => t === 'aws' || t.endsWith('/aws'))
  const positional: string[] = []
  for (let i = start + 1; i < tokens.length && positional.length < 3; i++) {
    const token = tokens[i] ?? ''
    if (!token.startsWith('-')) positional.push(token)
    else if (!token.includes('=') && VALUE_FLAGS.has(token)) i++
  }
  const [service = '', operation, firstArg = ''] = positional
  if (operation === undefined || isReadonlyOperation(operation)) return undefined
  // S3 から手元へのダウンロードは本番を変えない
  if (service === 's3' && operation === 'cp' && firstArg.startsWith('s3://')) return undefined
  return `${service} ${operation}`
}

/** クォートを落としたコマンドが aws を実行するか。 */
export function runsAws(stripped: string): boolean {
  return AWS.test(stripped)
}

/** コマンドが指定している profile 名。クォートで囲まれていることがあるので、元の文字列から取る。`$P` は同じコマンドで参照より前に代入した値に解き、解けなければ返さない。 */
export function awsProfiles(command: string): string[] {
  return [...command.matchAll(PROFILE_NAME)].flatMap(m => {
    const name = m[1] ?? ''
    if (!name.startsWith('$')) return [name]
    const value = assignedValue(command.slice(0, m.index), name.replace(/[${}]/g, ''))
    return value === undefined ? [] : [value]
  })
}

/** コマンドのうち、変数 name に最後に代入した値。その値が変数・コマンド置換を含む等で profile 名と決まらなければ undefined。 */
function assignedValue(command: string, name: string): string | undefined {
  const assignment = new RegExp(`(?:^|[\\s;&|(])${name}=([^\\s;&|)]*)`, 'g')
  const last = [...command.matchAll(assignment)].at(-1)?.[1]
  return last === undefined ? undefined : LITERAL_PROFILE.exec(last)?.[2]
}

/** profile 指定の無い・default を指定した・本番へ変更を加える aws の実行なら拒否文を返す。 */
export function awsProfileDenial(command: string): string | undefined {
  const stripped = stripQuoted(command)
  if (!AWS_NEEDS_PROFILE.test(stripped)) return undefined
  if (!HAS_PROFILE.test(stripped)) {
    return '🚫 aws コマンドに profile 指定がありません。`aws --profile <profile 名> ...` の形で実行してください。profile 名はリポジトリの本体の `claude.local.json` の `aws.profiles` に書いてあります。'
  }
  const profiles = awsProfiles(command)
  if (profiles.includes('default')) {
    return '🚫 `default` プロファイルには認証情報を置いていないため、この実行は必ず失敗します。環境に合った profile 名（リポジトリの本体の `claude.local.json` の `aws.profiles` 参照）を指定してください。'
  }
  const mutating = stripped.split(/[;|&()\n]/).map(mutatingOperation).filter(op => op !== undefined)
  const prod = profiles.find(p => /(prd|prod)/i.test(p))
  if (mutating.length === 0 || prod === undefined) return undefined
  return `🚫 本番プロファイル（${prod}）に対する変更系の aws コマンドです: ${mutating.join(' / ')}。本番は読み取り専用で使う運用にしています。変更が必要なら人が意図的に実行してください（読み取り系のコマンドはそのまま実行できます）。`
}
