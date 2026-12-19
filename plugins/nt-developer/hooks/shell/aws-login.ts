import { update } from 'claude-code'
import type { EngineInterface } from 'claude-code'
import { awsProfileDenial, awsProfiles } from '../guard-bash/aws'
import { atCommandHead, NSP, quotedCommandWords, SP } from './command'
import { toast } from './chat-ui'
import { submitOrHold } from './deliver'
import { run } from './process'

const LOGINS = { plugin: 'nt-developer', key: 'awsLogins' } as const
const EXPIRED = /Token has expired|SSO session|session has expired|ExpiredToken/i
/** aws CLI の `Error when retrieving token from sso: Token has expired and refresh failed` と、トークンの期限内に SSO 側でセッションが切れたときの `The SSO session associated with this profile has expired or is otherwise invalid`。 */
const SSO_TOKEN_EXPIRED = /retrieving token from sso|SSO session associated with this profile/i
/** aws-sdk v2 の `SSOTokenProviderFailure: SSO Token refresh failed. Please log in using "aws sso login"`。 */
const SDK_SSO_EXPIRED = /SSOTokenProviderFailure|SSO Token refresh failed/
/** ログイン画面でユーザーが操作し終えるまで待つ上限。 */
const LOGIN_TIMEOUT_MS = 10 * 60_000
/** ログインが生きていれば数秒で返る。 */
const STS_TIMEOUT_MS = 20_000

/** `aws sso login` 等のサブコマンドではない、`aws` 直下の `login`。間に挟めるのはグローバルオプションだけだ。 */
const AWS_LOGIN = atCommandHead(`aws(?:${SP}+--${NSP}+(?:${SP}+[^- \\t\\n]${NSP}*)?)*${SP}+login(?:${SP}|$)`)
/** `aws sso login`。`sso` の前後に挟めるのはオプションだけだ。 */
const AWS_SSO_LOGIN = atCommandHead(`aws(?:${SP}+--${NSP}+(?:${SP}+[^- \\t\\n]${NSP}*)?)*${SP}+sso(?:${SP}+--${NSP}+(?:${SP}+[^- \\t\\n]${NSP}*)?)*${SP}+login(?:${SP}|$)`)

/** aws CLI 自身が出すエラーの行。ログの本文等と見分けるため、行頭の形で拾う。 */
const CLI_ERROR_LINE = /^(aws: \[ERROR\]:|Error when retrieving token|An error occurred \().*$/gm
/** aws-sdk が出す SSO 切れのエラーの行。ログの本文・grep の結果と見分けるため、行頭の形で拾う。 */
const SDK_ERROR_LINE = /^[ \t]*SSOTokenProviderFailure: .*$/gm

/** stdout のうち、aws CLI 自身が出したエラーの行。Bash は stderr を stdout へまとめて返すので、`2>&1` の有無に関わらず使う。 */
export function awsCliErrorLines(stdout: string): string {
  return (stdout.match(CLI_ERROR_LINE) ?? []).join('\n')
}

/** aws の出力が、セッション切れで失敗したことを示しているか。 */
export function isAwsSessionExpired(output: string): boolean {
  return EXPIRED.test(output)
}

/** aws の出力が、SSO のトークン切れで失敗したことを示しているか。 */
export function isAwsSsoTokenExpired(output: string): boolean {
  return SSO_TOKEN_EXPIRED.test(output)
}

/** stdout のうち、aws-sdk が出した SSO 切れのエラーの行。 */
export function awsSdkErrorLines(stdout: string): string {
  return (stdout.match(SDK_ERROR_LINE) ?? []).join('\n')
}

/** aws 以外のコマンド（`npx cdk` 等）の出力が、中の aws-sdk の SSO 切れで失敗したことを示しているか。 */
export function isAwsSdkSsoExpired(output: string): boolean {
  return SDK_SSO_EXPIRED.test(output)
}

/** profile か SSO セッションのどちらかで決まる login。 */
type Login = { profile?: string; session?: string; startedAt: number }
type LoginTarget = { profile?: string; session?: string; argv: string[] }

/** profile の `sso_session` の名前。持たない profile は undefined。 */
async function ssoSession($: EngineInterface, profile: string): Promise<string | undefined> {
  const r = await run($, ['aws', 'configure', 'get', 'sso_session', '--profile', profile], { timeoutMs: STS_TIMEOUT_MS })
  const session = r.stdout.trim()

  return r.ok && session !== '' ? session : undefined
}

/** aws の設定ファイル（`AWS_CONFIG_FILE`、無ければ `~/.aws/config`）にある SSO セッションの名前。 */
async function ssoSessionNames($: EngineInterface): Promise<string[]> {
  const path = (await $.env.get('AWS_CONFIG_FILE')) ?? `${(await $.env.get('HOME')) ?? ''}/.aws/config`
  const text = await $.fs.read(path).catch(() => '')

  return [...new Set([...text.matchAll(/^[ \t]*\[sso-session[ \t]+([^\]\s]+)[ \t]*\]/gm)].map(m => m[1] ?? ''))]
}

function loginLabel(login: { profile?: string; session?: string }): string {
  return login.profile !== undefined ? `profile ${login.profile}` : `SSO セッション ${login.session ?? ''}`
}

/**
 * profile の `aws login`（`sso_session` を持つ profile は `aws sso login`）を裏で起動し、終わったら次の入力でやり直しを届ける。Claude へ返す知らせの文を返す。
 *
 * 無人実行ではログイン画面を操作する人がいないので起動しない。
 */
export async function startAwsLogin($: EngineInterface, profile: string): Promise<string> {
  if (await $.env.get('NT_UNATTENDED')) return `AWS（profile ${profile}）のセッションが切れている。無人実行ではログインできないので、セッション切れとして報告して止まれ。`

  const session = await ssoSession($, profile)
  const argv = session === undefined ? ['aws', '--profile', profile, 'login'] : ['aws', '--profile', profile, 'sso', 'login']

  return launchLogin($, { profile, session, argv })
}

/** コマンドから profile を読めない SSO 切れで、Claude へ返す知らせの文を返す。SSO のログインはセッション単位なので、設定ファイルの SSO セッションが1つならその `aws sso login --sso-session` を裏で起動し、無ければ undefined を返す。 */
export async function startSsoSessionLogin($: EngineInterface): Promise<string | undefined> {
  const sessions = await ssoSessionNames($)
  const [session] = sessions
  if (session === undefined) return undefined
  if (await $.env.get('NT_UNATTENDED')) return 'AWS の SSO セッションが切れている。無人実行ではログインできないので、セッション切れとして報告して止まれ。'
  if (sessions.length > 1) {
    return `AWS の SSO セッションが切れているが、コマンドから profile を読めず、SSO セッション（${sessions.join('・')}）のどれか決められない。ユーザーにログインを頼まず、失敗したコマンドで使った profile の \`aws sso login --profile <profile 名>\` を自分で Bash で流せ（ブラウザにログイン画面が開き、承認されると終わる）。`
  }

  return launchLogin($, { session, argv: ['aws', 'sso', 'login', '--sso-session', session] })
}

/** Orca の bot の run か。bot は `~/.orca/bots/<bot>/` で動き、run が終わるとセッションごと裏の処理も止まる。 */
async function isOrcaBotRun($: EngineInterface): Promise<boolean> {
  const home = await $.env.get('HOME')
  if (home === undefined || home === '') return false

  return (await $.session.cwd()).startsWith(`${home}/.orca/bots/`)
}

/** login を裏で起動して記録し、終わったら記録を消して次の入力で知らせる。同じ profile か同じ SSO セッションの login が動いている間は二重に起動しない。Orca の bot の run では起動しない。 */
async function launchLogin($: EngineInterface, target: LoginTarget): Promise<string> {
  const { profile, session, argv } = target
  const label = loginLabel(target)
  const command = argv.join(' ')

  if (await isOrcaBotRun($)) {
    return `AWS（${label}）のセッションが切れている。Orca の bot の run は終わると裏のログインも止まるので、ログインは起動していない。ユーザーに自分のターミナルで \`${command}\` を流してもらうよう、セッション切れとして報告して止まれ。自分で \`aws login\`・\`aws sso login\` を起動するな。`
  }

  const now = await $.clock.now()
  const running = await runningLogins($, now)
  if (running.some(l => (profile !== undefined && l.profile === profile) || (session !== undefined && l.session === session))) return `AWS（${label}）のログインは既に裏で動いている。終わったら次の入力で知らせるので、待て。`

  await update($, LOGINS, () => [...running, { profile, session, startedAt: now }])
  $.clock.after(0, async () => {
    const r = await run($, argv, { timeoutMs: LOGIN_TIMEOUT_MS })
    await update($, LOGINS, (list = []) => list.filter(l => l.profile !== profile || l.session !== session))
    const text = r.ok ? `AWS（${label}）のログインが終わった。セッション切れで失敗した操作をやり直せ。` : `AWS（${label}）のログインが失敗した。ユーザーにそのまま報告しろ:\n${r.stderr}`
    await submitOrHold($, text)
  })

  void toast($, `AWS（${label}）のセッションが切れたので、Chrome にログイン画面を開いた。ログインしてください`)

  return `AWS（${label}）のセッションが切れていたので、\`${command}\` を裏で起動した（Chrome にログイン画面が開く）。ユーザーにログインを頼み、終わったら次の入力で知らせるので、待て。自分で \`aws login\`・\`aws sso login\` を起動するな。`
}

/** 動いている hook の login。プラグインの更新で裏の処理が打ち切られると記録だけが残るので、待つ上限を過ぎた記録は落とす。 */
async function runningLogins($: EngineInterface, now: number): Promise<Login[]> {
  return ((await $.state.get(LOGINS)).value ?? []).filter(l => now - l.startedAt < LOGIN_TIMEOUT_MS)
}

/** Bash で打つ `aws login` のうち `--remote` 付きのもの、または `aws login`・`aws sso login` のうち hook の login が動いている profile・`sso_session` へのものなら拒否文を返す。 */
export async function awsLoginDenial($: EngineInterface, command: string): Promise<string | undefined> {
  // `"--remote"` もシェルを通れば `--remote` になるので、クォートを外した語で見る。
  const logins = quotedCommandWords(command).filter(ws => /(^|\/)aws$/.test(ws[0] ?? '') && AWS_LOGIN.test(ws.join(' ')))
  if (logins.some(ws => ws.includes('--remote'))) return '🚫 `aws login --remote` は認証コードの入力を待つが、Bash には入力する口が無く EOF で必ず失敗する。`--remote` を付けるな。'
  const ssoLogins = quotedCommandWords(command).filter(ws => /(^|\/)aws$/.test(ws[0] ?? '') && AWS_SSO_LOGIN.test(ws.join(' ')))
  if (logins.length === 0 && ssoLogins.length === 0) return undefined

  const running = await runningLogins($, await $.clock.now())
  const profiles = awsProfiles(command)
  const login = running.find(l => l.profile !== undefined && profiles.includes(l.profile)) ?? (await sameSessionLogin($, running, profiles))
  if (login === undefined) return undefined

  return `🚫 hook が起動した ${loginLabel(login)} のログイン（\`aws login\` か \`aws sso login\`）が裏で動いている。二重に起動するな。ログイン画面が開かない・真っ白なら、\`orca computer\` で Chrome のそのタブを再読み込みし、それでも出なければそのまま報告して止まれ。`
}

/** 動いている login のうち、コマンドの profile と同じ `sso_session` のもの。 */
async function sameSessionLogin($: EngineInterface, running: Login[], profiles: string[]): Promise<Login | undefined> {
  if (!running.some(l => l.session !== undefined)) return undefined
  for (const profile of profiles) {
    const session = await ssoSession($, profile)
    const login = running.find(l => session !== undefined && l.session === session)
    if (login !== undefined) return login
  }
  return undefined
}

/** aws が時間切れ・中断で終わったとき、profile のログインが生きているかを確かめ、Claude へ返す知らせの文を返す。切れていれば `aws login`（`sso_session` を持つ profile は `aws sso login`）を裏で起動する。 */
export async function checkAwsLogin($: EngineInterface, profile: string): Promise<string> {
  const argv = ['aws', '--profile', profile, 'sts', 'get-caller-identity']
  const denial = awsProfileDenial(argv.join(' '))
  if (denial !== undefined) return denial
  const r = await run($, argv, { timeoutMs: STS_TIMEOUT_MS })
  if (r.ok) return `aws が時間切れ・中断で終わったが、AWS（profile ${profile}）のログインは生きている（\`sts get-caller-identity\` が通った）。ログイン切れではないので、ユーザーにログインを頼むな。`
  if (isAwsSessionExpired(r.stderr)) return startAwsLogin($, profile)
  return `aws が時間切れ・中断で終わり、\`aws --profile ${profile} sts get-caller-identity\` も失敗した。ログイン切れとは限らないので、ユーザーにログインを頼まず、この結果を添えてそのまま報告しろ。ログインし直すのは hook が起動するログインだけで、\`aws login\`・\`aws sso login\` を案内するな:\n${r.stderr}`
}
