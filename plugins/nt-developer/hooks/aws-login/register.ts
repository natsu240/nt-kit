import type { EngineInterface, Register, ToolCallResult } from 'claude-code'
import { awsProfiles, runsAws } from '../guard-bash/aws'
import { awsCliErrorLines, awsLoginDenial, awsSdkErrorLines, checkAwsLogin, isAwsSdkSsoExpired, isAwsSessionExpired, isAwsSsoTokenExpired, startAwsLogin, startSsoSessionLogin } from '../shell/aws-login'
import { stripQuoted } from '../shell/strip'

/** `timedOutAfterMs` は Bash の待ち上限を過ぎて裏に回されたときだけ付く。 */
type BashResult = { stdout?: string; stderr?: string; interrupted?: boolean; timedOutAfterMs?: number }

/** aws の Bash がセッション切れで失敗したら、その profile のログインを裏で起動して知らせる。aws 以外（`npx cdk`・ssh の ProxyCommand 等）も、中の aws-sdk か aws CLI が SSO 切れで失敗したら同じく起動する。SSO 切れでコマンドから profile を読めなければ、設定ファイルの SSO セッションでログインする。時間切れ・中断で終わったら、コマンドの profile ごとにログインを確かめて知らせる。`aws login --remote` と、hook の login が動いている profile・`sso_session` への `aws login`・`aws sso login` は止める。 */
export const register: Register = on => {
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const denial = await awsLoginDenial($, e.command)

    return denial === undefined ? next(e) : { deny: denial }
  }).catch(($, e, next) => next(e))

  on('tool.run', { tool: 'Bash' }, async ($, e, next) => withLoginNotice($, e.command, await next(e)))
}

/** aws の Bash がセッション切れで失敗していれば、ログインを起動した知らせか、時間切れ・中断ならログインを確かめた知らせを結果に足す。 */
async function withLoginNotice($: EngineInterface, command: string, result: ToolCallResult): Promise<ToolCallResult> {
  const stripped = stripQuoted(command)
  if (result.deny !== undefined || /[ \t]login([ \t]|$)/m.test(stripped)) return result
  if (!runsAws(stripped)) return withNestedSsoLogin($, command, result)
  const { stdout = '', stderr = '', interrupted, timedOutAfterMs } = (result.result as BashResult | undefined) ?? {}
  // 時間切れ・中断は出力が空で、セッション切れかどうかも、どの aws で止まったかも出力から判定できない。
  if (interrupted === true || timedOutAfterMs !== undefined) {
    const checks: string[] = []
    for (const profile of new Set(awsProfiles(command))) checks.push(await checkAwsLogin($, profile))

    return checks.length === 0 ? result : { ...result, context: [...(result.context ?? []), ...checks] }
  }
  // 成功した出力にはログの本文等が入るので、失敗した結果か stderr・stdout の aws CLI 自身のエラー行だけを見る。失敗した結果は stdout・stderr を持つ形とは限らない。Bash は stderr を stdout へまとめて返すので、2>&1 が無くても stdout を見る。
  const output = result.isError === true ? JSON.stringify(result.result ?? '') : `${stderr}\n${awsCliErrorLines(stdout)}`
  if (!isAwsSessionExpired(output)) return result

  return withLogin($, command, result, isAwsSsoTokenExpired(output))
}

/** aws 以外のコマンドの出力が、中の aws-sdk か aws CLI（ssh の ProxyCommand 等）の SSO 切れなら、ログインを裏で起動し、その知らせを結果に足す。 */
async function withNestedSsoLogin($: EngineInterface, command: string, result: ToolCallResult): Promise<ToolCallResult> {
  if (result.deny !== undefined) return result

  const { stdout = '', stderr = '' } = (result.result as BashResult | undefined) ?? {}
  const output = result.isError === true ? JSON.stringify(result.result ?? '') : `${stderr}\n${awsSdkErrorLines(stdout)}\n${awsCliErrorLines(stdout)}`
  if (!isAwsSdkSsoExpired(output) && !isAwsSsoTokenExpired(output)) return result

  // 成功した結果の SSO 切れの行は、前に失敗した cdk のログを読み返しただけのこともあるので、profile を読めないときは起動しない。
  return withLogin($, command, result, result.isError === true)
}

/** コマンドの profile のログインを起動し、その知らせを結果に足す。profile を読めないときは、sso が真なら SSO セッションでログインする。 */
async function withLogin($: EngineInterface, command: string, result: ToolCallResult, sso: boolean): Promise<ToolCallResult> {
  if (result.deny !== undefined) return result

  const notice = await startLogin($, command, sso)
  if (notice === undefined) return result

  return { ...result, context: [...(result.context ?? []), notice] } as ToolCallResult
}

async function startLogin($: EngineInterface, command: string, sso: boolean): Promise<string | undefined> {
  const profile = awsProfiles(command)[0]
  if (profile !== undefined) return startAwsLogin($, profile)
  if (!sso) return undefined

  return startSsoSessionLogin($)
}
