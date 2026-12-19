import type { EngineInterface } from 'claude-code'
import { pause, run } from '../shell/process'
import { localConfig, worktreeRoot, type LoginForm } from '../shell/repo'
import { cdp, isChromeFolder } from './chrome'

export type LoginInput = {
  /** リポジトリのルート（docker compose のプロジェクトのフォルダ）。 */
  repo?: string
  /** PHP を動かす compose のサービス名。 */
  service?: string
  guard?: string
  /** ユーザー ID かメールアドレス。 */
  user?: string
  url?: string
  /** true なら claude.local.json の browser.login.form でログイン画面に入力して送信する。 */
  form?: boolean
  /** true なら claude.local.json の browser.login.command を実行し、出力の `name=value` の行を Cookie として入れる。 */
  command?: boolean
  /** browser_open が出した page。 */
  page?: string
  /** headless_chrome_start が出した Chrome のフォルダ。 */
  chrome?: string
}

/** ログインする先。Orca のタブか headless の Chrome。 */
type Target = { page: string } | { chrome: string }

async function goto($: EngineInterface, target: Target, url: string): Promise<void> {
  if ('chrome' in target) await cdp($, target.chrome, ['goto', url])
  else await run($, ['orca', 'goto', '--url', url, '--page', target.page, '--json'])
}

/** 式を評価した結果。JSON の文字列なら外側の引用符を外す。失敗したら undefined。 */
async function evaluate($: EngineInterface, target: Target, expression: string): Promise<string | undefined> {
  if ('chrome' in target) {
    const r = await cdp($, target.chrome, ['eval', expression])
    if (!r.ok) return undefined
    try {
      return String(JSON.parse(r.stdout))
    } catch {
      return undefined
    }
  }
  const r = await run($, ['orca', 'eval', '--expression', expression, '--page', target.page, '--json'])
  try {
    const value = (JSON.parse(r.stdout) as { result?: { result?: unknown } }).result?.result
    return value === undefined ? undefined : String(value).replace(/^"(.*)"$/, '$1')
  } catch {
    return undefined
  }
}

async function currentUrl($: EngineInterface, target: Target): Promise<string> {
  if ('chrome' in target) return (await evaluate($, target, 'location.href')) ?? ''
  const shown = await run($, ['orca', 'tab', 'show', '--page', target.page, '--json'])
  try {
    return (JSON.parse(shown.stdout || '{}') as { result?: { tab?: { url?: string } } }).result?.tab?.url ?? ''
  } catch {
    return ''
  }
}

function targetOf(input: LoginInput): Target | undefined {
  if (input.chrome) return { chrome: input.chrome }
  if (input.page) return { page: input.page }
  return undefined
}

function loggedIn(finalUrl: string, url: string): string {
  if (finalUrl.includes('login') && !url.includes('login')) return `ログイン画面へ戻された: ${finalUrl}`
  return `ログインした: ${finalUrl}`
}

type Cookie = { name: string; value: string }

/** Cookie を全部入れる。失敗時の出力に Cookie の値が含まれ得るので、出力は返さず失敗の文だけを返す。 */
async function setCookies($: EngineInterface, target: Target, url: string, cookies: readonly Cookie[], httpOnly: boolean): Promise<string | undefined> {
  const host = /^[a-z]+:\/\/([^/:]+)/.exec(url)?.[1] ?? ''
  const secure = url.startsWith('https://')
  for (const { name, value } of cookies) {
    if ('chrome' in target) {
      const set = await cdp($, target.chrome, ['cookie', name, host, ...(secure ? ['secure'] : []), ...(httpOnly ? ['httponly'] : [])], { NT_COOKIE_VALUE: value })
      if (!set.ok) return 'Cookie を入れられなかった（headless の Chrome への Cookie の設定が失敗）。'
      continue
    }
    const set = await run($, ['orca', 'cookie', 'set', '--name', name, '--value', value, '--domain', host, '--path', '/', ...(httpOnly ? ['--httpOnly'] : []), ...(secure ? ['--secure'] : []), '--page', target.page, '--json'])
    const ok = (() => {
      try {
        return (JSON.parse(set.stdout) as { result?: { set?: boolean } }).result?.set === true
      } catch {
        return false
      }
    })()
    if (!ok) return 'Cookie を入れられなかった（orca cookie set が失敗）。'
  }
  return undefined
}

async function setCookiesAndOpen($: EngineInterface, target: Target, url: string, cookies: readonly Cookie[], httpOnly: boolean): Promise<string> {
  const failure = await setCookies($, target, url, cookies, httpOnly)
  if (failure !== undefined) return failure
  await goto($, target, url)
  return loggedIn(await currentUrl($, target), url)
}

/**
 * Laravel のコンテナの中でログイン済みのセッションを作り、その Cookie を Orca のタブか headless の Chrome へ入れて URL を開く。
 *
 * Cookie の値は返さない（会話に出さない）。PHP はアプリのコンテナの中で動かすので、PHP のファイルのまま渡す。
 */
export async function laravelLogin($: EngineInterface, input: LoginInput): Promise<string> {
  const { repo, service, guard, user, url } = input
  const target = targetOf(input)
  if (!repo || !service || !guard || !user || !url || target === undefined) return 'repo・service・guard・user・url と、page か chrome を渡せ（Laravel 以外は form: true か command: true と、url と、page か chrome）'
  const php = await $.fs.read(`${$.plugin.root}/skills/browser-operation/scripts/laravel-session-login.php`)
  const session = await run(
    $,
    ['docker', 'compose', '--project-directory', repo, 'exec', '-T', '-e', `NT_LOGIN_GUARD=${guard}`, '-e', `NT_LOGIN_USER=${user}`, '-e', `NT_LOGIN_URL=${url}`, service, 'php'],
    { stdin: php, timeoutMs: 120_000 },
  )
  if (!session.ok) return `ログインのセッションを作れなかった: ${session.stderr.trim().split('\n').pop() ?? ''}`
  const lines = session.stdout.trimEnd().split('\n')
  if ('chrome' in target && !(await isChromeFolder($, target.chrome))) return `headless_chrome_start が作ったフォルダではない: ${target.chrome}`
  return setCookiesAndOpen($, target, url, [{ name: lines.at(-2) ?? '', value: lines.at(-1) ?? '' }], true)
}

/** `name=value` の形の行。Cookie の名前に使えない文字・空白を含む行（ビルドのログ等）は当てない。 */
const COOKIE_LINE = /^([!#$%&'*+\-.^_`|~0-9A-Za-z]+)=(\S*)$/

/**
 * 本体の claude.local.json の browser.login.command（argv の各要素の `{user}` を user で置き換える）をセッションのワークツリーの根で実行し、標準出力の `name=value` の行を全部 Cookie として入れてから URL を開く。
 *
 * 実行するフォルダを引数で受けると、Claude の置いたコードを Bash の権限確認なしにビルドして動かせるので受けない。画面の JS が XSRF-TOKEN を読むため httpOnly を付けない。Cookie の値もコマンドの出力も返さない。
 */
export async function commandLogin($: EngineInterface, input: LoginInput): Promise<string> {
  const { user, url } = input
  const target = targetOf(input)
  if (!user || !url || target === undefined) return 'command: true と user・url と、page か chrome を渡せ'
  if ('chrome' in target && !(await isChromeFolder($, target.chrome))) return `headless_chrome_start が作ったフォルダではない: ${target.chrome}`
  const cwd = await $.session.cwd()
  const command = (await localConfig($, cwd)).browser?.login?.command
  if (!Array.isArray(command) || command.length === 0) return '本体の claude.local.json の browser.login.command に、Cookie を `name=value` の行で出すコマンドの argv（`{user}` は user に置き換わる）が無い。ユーザーに聞いて書き込め'
  const result = await run($, command.map(arg => arg.replaceAll('{user}', user)), { cwd: (await worktreeRoot($, cwd)) ?? cwd, timeoutMs: 300_000 })
  if (!result.ok) return `ログインのコマンドが失敗した（終了コード ${result.exitCode}）。`
  const cookies = result.stdout.split('\n').flatMap(line => {
    const m = COOKIE_LINE.exec(line.trim())
    return m === null ? [] : [{ name: m[1] ?? '', value: m[2] ?? '' }]
  })
  if (cookies.length === 0) return 'ログインのコマンドの出力に `name=value` の行が無かった。'
  return setCookiesAndOpen($, target, url, cookies, false)
}

/** 方式を選んでログインする。form・command のどちらでもなければ Laravel 方式。 */
export async function login($: EngineInterface, input: LoginInput): Promise<string> {
  if (input.form === true) return formLogin($, input)
  if (input.command === true) return commandLogin($, input)
  return laravelLogin($, input)
}

/** 入力欄に値を入れて input・change を出し、送信ボタンを押す式。フレームワークが value の代入を拾わないので、ネイティブの setter で入れる。 */
function fillAndSubmit(fields: Record<string, string>, submit: string): string {
  return `((fields, submit) => {
    for (const [selector, value] of Object.entries(fields)) {
      const e = document.querySelector(selector)
      if (!e) return 'missing:' + selector
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e), 'value').set.call(e, value)
      e.dispatchEvent(new Event('input', { bubbles: true }))
      e.dispatchEvent(new Event('change', { bubbles: true }))
    }
    const button = document.querySelector(submit)
    if (!button) return 'missing:' + submit
    button.click()
    return 'submitted'
  })(${JSON.stringify(fields)}, ${JSON.stringify(submit)})`
}

/**
 * claude.local.json の browser.login.form のログイン画面に入力・送信してから URL を開く。
 *
 * 入力する値（パスワード等）は返さず、失敗時もコマンドの出力を返さない。
 */
export async function formLogin($: EngineInterface, input: LoginInput): Promise<string> {
  const target = targetOf(input)
  if (!input.url || target === undefined) return 'form: true と url と、page か chrome を渡せ'
  if ('chrome' in target && !(await isChromeFolder($, target.chrome))) return `headless_chrome_start が作ったフォルダではない: ${target.chrome}`
  const form: LoginForm = (await localConfig($, await $.session.cwd())).browser?.login?.form ?? {}
  if (!form.url || !form.fields || !form.submit) return '本体の claude.local.json の browser.login.form に url（ログイン画面）・fields（入力欄の CSS セレクタと値）・submit（送信ボタンの CSS セレクタ）が無い。ユーザーに聞いて書き込め'
  await goto($, target, form.url)
  const before = await currentUrl($, target)
  const result = await evaluate($, target, fillAndSubmit(form.fields, form.submit))
  if (result !== 'submitted') return result?.startsWith('missing:') ? `ログイン画面に要素が無い: ${result.slice('missing:'.length)}` : 'ログイン画面に入力できなかった。'
  for (let i = 0; i < 20; i++) {
    const now = await currentUrl($, target)
    if (now !== '' && now !== before) break
    await pause($, 0.5)
  }
  await goto($, target, input.url)
  const finalUrl = await currentUrl($, target)
  if (pathOf(finalUrl) === pathOf(form.url) && pathOf(input.url) !== pathOf(form.url)) return `ログイン画面へ戻された: ${finalUrl}`
  return `ログインした: ${finalUrl}`
}

/** URL のパス。末尾の / は落とす。 */
function pathOf(url: string): string {
  return (/^[a-z]+:\/\/[^/?#]*([^?#]*)/.exec(url)?.[1] ?? url).replace(/\/$/, '')
}
