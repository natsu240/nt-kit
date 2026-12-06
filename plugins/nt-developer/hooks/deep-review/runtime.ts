import type { EngineInterface } from 'claude-code'
import { runAgent, type AgentAnswer } from './agents'
import { parseJsonLoose, type ClassifiedFinding } from './findings'
import { mediaRule, settleMedia, type Media } from './media'
import { ensureBaseWorktree } from './inputs'
import { quotedSimpleCommands } from '../shell/command'
import { git, run } from '../shell/process'
import { stripQuoted } from '../shell/strip'

export type AppState = { enabled: boolean; startedByUs: boolean; reason: string }
export type BaseApp = { path: string } | { skipped: string }
export type RuntimeCheck = { id: string; result: 'reproduced' | 'not_reproduced' | 'unverified'; procedure: string; observation: string; commands?: string[]; media?: Media[] }
export type AppProbe = { text: string; reachable: boolean }
type ToolUse = { tool: string; input: Record<string, unknown> }
type ComposeContainer = { Service?: string; Publishers?: { URL?: string; TargetPort?: number; PublishedPort?: number }[] }
export type ExplorerFinding = { file: string; line: number; description: string; procedure: string; observation_before: string; observation_after: string; blocks_approval?: unknown; media: Media[] }

/** 実行しても確かめたことにならない、ファイルを読む・文字を整えるだけのコマンド。 */
const FILE_READERS = new Set(['cat', 'head', 'tail', 'sed', 'awk', 'grep', 'egrep', 'rg', 'find', 'ls', 'wc', 'sort', 'uniq', 'cut', 'tr', 'echo', 'printf', 'jq', 'stat', 'file', 'nl', 'diff', 'tree', 'git', 'cd', 'pwd', 'realpath', 'dirname', 'basename', 'test', 'true'])
const BROWSER_OPENED = /__browser_(open|login)$/
const WRITE_RULE = '保存・更新・削除は、このレビューで手元に立ち上げたアプリのデータにだけ行え。dev・本番の URL ではするな。'
/** 後ろに続くコマンドを実行するだけのコマンドと、値を取るオプション。 */
const PASS_THROUGH: Record<string, Set<string>> = {
  env: new Set(['-u', '--unset', '-C', '--chdir']),
  timeout: new Set(['-k', '--kill-after', '-s', '--signal']),
  xargs: new Set(['-I', '-n', '-P', '-L', '-d', '-s', '-E', '-a']),
  nice: new Set(['-n']),
  nohup: new Set(),
  sudo: new Set(['-u', '-g']),
  time: new Set(),
  command: new Set(),
  exec: new Set(),
}
const SHELLS = new Set(['bash', 'sh', 'zsh'])
const DOCKER_VALUE_FLAGS = new Set(['-f', '--file', '-p', '--project-name', '--project-directory', '--env-file', '--profile', '-w', '--workdir', '-u', '--user', '-e', '--env', '--index', '-v', '--volume', '--name', '--entrypoint', '-l', '--label'])

async function composeRunningOwner($: EngineInterface, root: string): Promise<string | undefined> {
  const ids = (await run($, ['docker', 'compose', '--project-directory', root, 'ps', '--status', 'running', '-q'])).stdout.trim()
  if (!ids) return undefined
  const owner = await run($, ['docker', 'inspect', '-f', '{{index .Config.Labels "com.docker.compose.project.working_dir"}}', ...ids.split('\n')])
  return owner.stdout.split('\n').find(Boolean) ?? ''
}

async function realPath($: EngineInterface, path: string): Promise<string> {
  return (await $.fs.stat(path, { resolve: true }).catch(() => undefined))?.realPath ?? path
}

/** 画面操作の規約と compose の設定があるリポジトリだけ、アプリを起動する（起動中ならそれを使う）。 */
export async function startApp($: EngineInterface, root: string, browserRules: string): Promise<AppState> {
  if (!browserRules) return { enabled: false, startedByUs: false, reason: '画面操作の URL とログインの決まりが無い' }
  if (!(await run($, ['docker', 'compose', '--project-directory', root, 'config', '--services'])).ok) {
    return { enabled: false, startedByUs: false, reason: 'docker compose の設定が無い' }
  }
  const owner = await composeRunningOwner($, root)
  if (owner !== undefined) {
    if ((await realPath($, owner)) === (await realPath($, root))) return { enabled: true, startedByUs: false, reason: '' }
    return { enabled: false, startedByUs: false, reason: `起動中のアプリが別のフォルダ（${owner || '不明'}）のコードで動いている` }
  }
  const up = await run($, ['docker', 'compose', '--project-directory', root, 'up', '-d', '--wait', '--wait-timeout', '300'], { timeoutMs: 600_000 })
  if (!up.ok) return { enabled: false, startedByUs: true, reason: `docker compose up が失敗した: ${(up.stderr || up.stdout).slice(-800)}` }
  return { enabled: true, startedByUs: true, reason: '' }
}

/** git 管理下の .env の見本（`.env.example` 等）から、実際に置く .env のパスを返す。見本でなければ undefined。 */
export function envFileFor(path: string): string | undefined {
  return /(^|\/)\.env[^/]*\.example$/.test(path) ? path.replace(/\.example$/, '') : undefined
}

/** `docker compose ps --format json` の出力（1行1件か配列）から、サービス名とホストに公開した URL を返す。 */
export function composeUrls(psJson: string): { services: string[]; ports: number[]; urls: string[] } {
  const trimmed = psJson.trim()
  if (!trimmed) return { services: [], ports: [], urls: [] }
  let containers: ComposeContainer[]
  try {
    containers = trimmed.startsWith('[') ? JSON.parse(trimmed) : trimmed.split('\n').map(line => JSON.parse(line))
  } catch {
    return { services: [], ports: [], urls: [] }
  }
  const published = containers.flatMap(c => (c.Publishers ?? []).filter(pub => (pub.PublishedPort ?? 0) > 0))
  return {
    services: containers.map(c => c.Service ?? '').filter(Boolean),
    ports: published.map(pub => pub.PublishedPort ?? 0),
    urls: published.map(pub => `${pub.TargetPort === 443 ? 'https' : 'http'}://127.0.0.1:${pub.PublishedPort}`),
  }
}

/** URL が手元のホストか、この compose が公開したポートを指しているか。 */
export function isLocalAppUrl(url: string, publishedPorts: number[]): boolean {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') return true
  return parsed.port !== '' && publishedPorts.includes(Number(parsed.port))
}

/** .env の有無・動いているサービス・URL に届くかを確かめ、担当に渡す文にする。 */
export async function probeApp($: EngineInterface, root: string): Promise<AppProbe> {
  const lines: string[] = []
  const compose = composeUrls((await run($, ['docker', 'compose', '--project-directory', root, 'ps', '--status', 'running', '--format', 'json'])).stdout)
  const urls: string[] = []
  const envFiles = (await git($, root, ['ls-files'])).stdout.split('\n').map(envFileFor).filter((f): f is string => f !== undefined)
  for (const file of envFiles) {
    const path = `${root}/${file}`
    const exists = await $.fs.exists(path)
    lines.push(`- ${file}: ${exists ? 'ある' : '無い'}`)
    const appUrl = exists && /(^|\/)\.env$/.test(file) ? (await $.fs.read(path)).match(/^APP_URL=["']?([^"'\s]+)/m)?.[1] : undefined
    if (appUrl && isLocalAppUrl(appUrl, compose.ports)) urls.push(appUrl)
  }
  lines.push(`- 動いているサービス: ${compose.services.join(', ') || '無い'}`)
  let reachable = false
  for (const url of new Set([...urls, ...compose.urls])) {
    const code = (await run($, ['curl', '-sk', '-o', '/dev/null', '-w', '%{http_code}', '--max-time', '10', url], { timeoutMs: 30_000 })).stdout.trim()
    const ok = /^[1-5]\d\d$/.test(code)
    reachable ||= ok
    lines.push(`- ${url}: ${ok ? `届いた（HTTP ${code}）` : '届かない'}`)
  }
  return { text: lines.join('\n'), reachable }
}

function appStateBlock(probe: AppProbe, heading = 'アプリの状態'): string {
  return `## ${heading}（mod が確かめた事実。確かめ直すな・起動できるかを自分で判断するな）\n\n${probe.text}`
}

function commandName(word: string | undefined): string {
  return (word ?? '').split('/').pop() ?? ''
}

function skipOptions(words: string[], valueFlags: Set<string>): string[] {
  let i = 0
  while (i < words.length && /^-|^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i] ?? '')) i += valueFlags.has(words[i] ?? '') ? 2 : 1
  return words.slice(i)
}

/** 別のコマンドを包んで実行するコマンド（docker compose exec・bash -c・xargs 等）を外し、実際に動くコマンドの語を返す。 */
export function innerCommand(words: string[]): string[] {
  const head = commandName(words[0])
  const passValueFlags = PASS_THROUGH[head]
  if (passValueFlags) {
    const rest = skipOptions(words.slice(1), passValueFlags)
    return innerCommand(head === 'timeout' ? rest.slice(1) : rest)
  }
  if (SHELLS.has(head)) {
    const script = words.indexOf('-c')
    return script < 0 ? words : innerCommand(words.slice(script + 1))
  }
  if (head !== 'docker') return words
  const args = words[1] === 'compose' ? skipOptions(words.slice(2), DOCKER_VALUE_FLAGS) : words.slice(1)
  if (args[0] !== 'exec' && args[0] !== 'run') return words
  return innerCommand(skipOptions(args.slice(1), DOCKER_VALUE_FLAGS).slice(1))
}

/** コマンドがファイルを読むだけでなく、何かを動かしているか。 */
export function runsSomething(command: string): boolean {
  return quotedSimpleCommands(stripQuoted(command, true)).some(words => {
    const inner = innerCommand(words)
    return inner.length > 0 && !FILE_READERS.has(commandName(inner[0]))
  })
}

function withoutTrace(check: RuntimeCheck, reason: string): RuntimeCheck {
  if (check.result === 'unverified') return check
  return { ...check, result: 'unverified', observation: `${reason}ため unverified に直した（担当の判定: ${check.result}）／${check.observation}` }
}

/** 答えの commands のうち、担当が実際に Bash で実行し、何かを動かしたものが無い判定を unverified に直す。 */
export function settleRequestChecks(checks: RuntimeCheck[], uses: ToolUse[]): RuntimeCheck[] {
  const executed = uses.filter(u => u.tool === 'Bash' && typeof u.input.command === 'string').map(u => String(u.input.command).trim())
  return checks.map(c => ((c.commands ?? []).some(cmd => executed.includes(cmd.trim()) && runsSomething(cmd)) ? c : withoutTrace(c, 'テスト・リクエストを実行した跡が無い')))
}

export function openedBrowser(uses: ToolUse[]): boolean {
  return uses.some(u => BROWSER_OPENED.test(u.tool))
}

/** 画面を開いていない答えの判定を unverified に直す。 */
export function settleBrowserChecks(checks: RuntimeCheck[], uses: ToolUse[]): RuntimeCheck[] {
  return openedBrowser(uses) ? checks : checks.map(c => withoutTrace(c, '画面を開いた跡が無い'))
}

async function toolUsesOf($: EngineInterface, answer: AgentAnswer): Promise<ToolUse[]> {
  if (!answer.agentId) return []
  const messages = await $.session.messages({ agentId: answer.agentId })
  return Array.isArray(messages) ? messages.flatMap(m => m.toolUses ?? []) : []
}

/** 変更前（base ブランチ）のワークツリーとアプリを用意する。変更前のフォルダは本体のチェックアウトのこともあるので、立ち上げたアプリは止めない。 */
export async function prepareBaseApp($: EngineInterface, root: string, target: string, baseBranch: string): Promise<BaseApp> {
  const parsed = await ensureBaseWorktree($, root, target, baseBranch)
  if (!parsed.ok) return { skipped: `変更前のアプリを用意できなかった: ${parsed.error}` }
  if (parsed.skipped) return { skipped: parsed.reason }
  const up = await run($, ['docker', 'compose', '--project-directory', parsed.path, 'up', '-d', '--wait', '--wait-timeout', '300'], { timeoutMs: 600_000 })
  if (!up.ok) return { skipped: `変更前のアプリの docker compose up が失敗した: ${(up.stderr || up.stdout).slice(-400)}` }
  return { path: parsed.path }
}

function findingsBlock(findings: ClassifiedFinding[]): string {
  return findings.map(f => `- id: ${f.id}\n  場所: ${f.file}:${f.line}\n  内容: ${f.description}\n  根拠: ${f.evidence}`).join('\n')
}

function parseChecks(answer: AgentAnswer): RuntimeCheck[] {
  const value = parseJsonLoose(answer.answer) as { checks?: RuntimeCheck[] } | undefined
  return Array.isArray(value?.checks) ? value.checks.filter(c => typeof c.id === 'string').map(c => ({ ...c, commands: Array.isArray(c.commands) ? c.commands.filter(x => typeof x === 'string') : [] })) : []
}

/** 画面で確かめた判定の media を、保存先に実在するものだけに絞る。 */
async function withMedia($: EngineInterface, checks: RuntimeCheck[], dir: string): Promise<RuntimeCheck[]> {
  const out: RuntimeCheck[] = []
  for (const check of checks) out.push({ ...check, media: await settleMedia($, check.media, dir) })
  return out
}

/** 動かせば白黒がつく指摘（誤動作・仕様・セキュリティ）を、テスト・リクエスト・画面操作で確かめる。 */
export async function runChecks(
  $: EngineInterface,
  runtimeAgent: string,
  browserAgent: string | undefined,
  root: string,
  diffPath: string,
  browserRules: string,
  probe: AppProbe,
  findings: ClassifiedFinding[],
  mediaDir: string,
  signal?: AbortSignal,
): Promise<{ checks: RuntimeCheck[]; answers: AgentAnswer[]; note: string }> {
  const targets = findings.filter(f => ['bug', 'spec', 'security'].includes(f.category) && f.decision !== 'reject')
  if (targets.length === 0) return { checks: [], answers: [], note: '' }
  const base = `作業フォルダ: ${root}\n差分: ${diffPath}\n\n${appStateBlock(probe)}\n\n## 確かめる指摘\n\n${findingsBlock(targets)}`
  const byRequest = await runAgent($, runtimeAgent, `${base}\n\n${WRITE_RULE}テストか HTTP リクエストで確かめろ。`, 'deep-review: 実行確認', signal)
  const requestChecks = settleRequestChecks(parseChecks(byRequest), await toolUsesOf($, byRequest))
  const needBrowser = targets.filter(f => requestChecks.find(c => c.id === f.id)?.result === 'unverified' || !requestChecks.some(c => c.id === f.id))
  if (needBrowser.length === 0 || !browserRules || !browserAgent) return { checks: requestChecks, answers: [byRequest], note: '' }
  if (!probe.reachable) return { checks: requestChecks, answers: [byRequest], note: `画面での確認: 実施せず（アプリの URL に届かない）` }
  const byBrowser = await runAgent(
    $,
    browserAgent,
    `お前は指摘を画面で確かめる担当だ。${WRITE_RULE}タブは browser_open に worktree: ${root} を渡して開け。終わったら開いたタブを閉じろ。\n\n## 画面操作の決まり\n\n${browserRules}\n\n作業フォルダ: ${root}\n差分: ${diffPath}\n\n${appStateBlock(probe)}\n\n## 確かめる指摘\n\n${findingsBlock(needBrowser)}\n\n${mediaRule(mediaDir, '確かめた指摘ごとに、判定の根拠になった画面を browser_screenshot で撮れ。')}\n\n画面を開かずにコードを読んだだけで reproduced / not_reproduced にするな。最後の答えは {"checks": [{"id": "", "result": "reproduced|not_reproduced|unverified", "procedure": "", "observation": "", "media": [{"path": "", "label": ""}]}]} の JSON 1つだけにしろ。`,
    'deep-review: 画面で確認',
    signal,
  )
  const browserChecks = await withMedia($, settleBrowserChecks(parseChecks(byBrowser), await toolUsesOf($, byBrowser)), mediaDir)
  const merged = [...requestChecks.filter(c => !browserChecks.some(b => b.id === c.id)), ...browserChecks]
  return { checks: merged, answers: [byRequest, byBrowser], note: '' }
}

/** 変更前後のアプリで同じ操作を試し、差を探す。 */
export async function explore(
  $: EngineInterface,
  browserAgent: string,
  root: string,
  basePath: string,
  diffPath: string,
  contextPaths: string[],
  qualityAxesPath: string,
  browserRules: string,
  probe: AppProbe,
  mediaDir: string,
  signal?: AbortSignal,
): Promise<{ operations: string[]; findings: ExplorerFinding[]; blocked: string; answer: AgentAnswer }> {
  const prompt = `お前は画面を動かして、変更前と変更後の挙動の差を探す担当だ。差分と資料を読み、この変更が変える画面・操作を洗い出し、変更前と変更後のアプリで同じ操作を試せ。

- 変更後: ${root}
- 変更前: ${basePath}
- 差分: ${diffPath}
${contextPaths.map(p => `- 資料: ${p}`).join('\n')}

## 画面操作の決まり

${browserRules}

${appStateBlock(probe, '変更後のアプリの状態')}

## 試す操作

- 変更された画面・操作の通常の流れと、順序を入れ替えた流れ
- 変更で非同期になった・処理が変わった操作の連打（二重のリクエスト・登録が起きないか）
- エラー表示・入力欄の状態が変更前後で食い違わないか

## 守ること

- リポジトリのファイルを書き換えるな。コンテナの起動・停止、migrate・seed をするな
- ${WRITE_RULE}
- タブは変更前の URL を開くものも、browser_open に worktree: ${root} を渡して開け
- 変更前と変更後のアプリを取り違えるな。終わったら開いたタブを閉じろ

${mediaRule(mediaDir, 'findings に入れる食い違いごとに、変更前と変更後の同じ画面を同じサイズで browser_screenshot で撮れ。')}

最後の答えは次の JSON 1つだけにしろ。operations には試した操作を「前/後: 操作」の形で全部書け。findings には変更前後で食い違い、資料が意図した変更として説明していないものだけを入れろ。${qualityAxesPath} の「PR の approve を止めるか」で止めずに聞くものだけ \`"blocks_approval": false\` を足せ。変更前と変更後の両方で同じ操作を試せなかったときは、blocked にその理由を書け。

{"operations": [""], "findings": [{"file": "", "line": 0, "description": "", "procedure": "", "observation_before": "", "observation_after": "", "blocks_approval": true, "media": [{"path": "", "label": ""}]}], "blocked": ""}`
  const answer = await runAgent($, browserAgent, prompt, 'deep-review: 画面の探索', signal)
  const value = parseJsonLoose(answer.answer) as { operations?: string[]; findings?: ExplorerFinding[]; blocked?: string } | undefined
  if (!openedBrowser(await toolUsesOf($, answer))) return { operations: [], findings: [], blocked: `画面を開いた跡が無い${answer.reason ? `（${answer.reason}）` : ''}`, answer }
  const findings: ExplorerFinding[] = []
  for (const f of Array.isArray(value?.findings) ? value.findings : []) findings.push({ ...f, media: await settleMedia($, f.media, mediaDir) })
  return {
    operations: Array.isArray(value?.operations) ? value.operations : [],
    findings,
    blocked: typeof value?.blocked === 'string' ? value.blocked.trim() : '',
    answer,
  }
}
