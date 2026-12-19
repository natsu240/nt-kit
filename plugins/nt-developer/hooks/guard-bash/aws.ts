import { expandLiteralVars, literalAssignments } from '../shell/assignments'
import { COMPOUND_CMD_HEAD, SP } from '../shell/command'
import { stripQuoted } from '../shell/strip'

const AWS = new RegExp(`${COMPOUND_CMD_HEAD}aws${SP}`, 'm')
const AWS_NEEDS_PROFILE = new RegExp(`${COMPOUND_CMD_HEAD}aws(?!${SP}+(?:--version|help|configure)(?:${SP}|$))(?![^;&|\\n]*${SP}help(?=[ \\t;&|)]|$))${SP}`, 'm')
const HAS_PROFILE = new RegExp(`(--profile[ \\t=]|AWS_PROFILE=)`)
const PROFILE_CHARS = '[A-Za-z0-9_.:@/-]+'
/** 変数は後ろに文字が続かないものだけ拾う。`${E}-prd` の `${E}` だけを解くと別の profile になる。 */
const PROFILE_NAME = new RegExp(`(?:--profile[ \\t]+|--profile=|AWS_PROFILE=|AWS_DEFAULT_PROFILE=)["']?(\\$\\{?[A-Za-z_][A-Za-z0-9_]*\\}?(?=["'\\s;&|)]|$)|${PROFILE_CHARS})`, 'g')
const LITERAL_PROFILE = new RegExp(`^(["']?)(${PROFILE_CHARS})\\1$`)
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

/** profile 指定の無い・default を指定した aws の実行なら拒否文を返す。 */
export function awsProfileDenial(raw: string): string | undefined {
  // `P="--profile x"; aws $P ...` の形があるので、同じコマンドで値の決まる変数を値にしてから見る。
  const command = expandLiteralVars(raw, literalAssignments(raw))
  const stripped = stripQuoted(command)
  if (!AWS_NEEDS_PROFILE.test(stripped)) return undefined
  if (!HAS_PROFILE.test(stripped)) {
    return '🚫 aws コマンドに profile 指定がありません。`aws --profile <profile 名> ...` の形で実行してください。profile 名はリポジトリの本体の `claude.local.json` の `aws.profiles` に書いてあります。'
  }
  const profiles = awsProfiles(command)
  if (profiles.includes('default')) {
    return '🚫 `default` プロファイルには認証情報を置いていないため、この実行は必ず失敗します。環境に合った profile 名（リポジトリの本体の `claude.local.json` の `aws.profiles` 参照）を指定してください。'
  }
  return undefined
}
