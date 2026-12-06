import type { EngineInterface } from 'claude-code'
import { Cache, CacheMap } from './cache'

export type RepoInfo = { root?: string; branch?: string; appUrl?: string }
export type GithubItem = { number?: number; title?: string; url?: string; state?: string }

const LATEST_VERSION_KEY = 'statusline.latestVersion'
const LATEST_VERSION_TTL_MS = 3_600_000
const LATEST_VERSION_RETRY_MS = 300_000

const repoCache = new CacheMap<RepoInfo>(5_000)
const issueCache = new CacheMap<GithubItem>(60_000)
const prCache = new CacheMap<GithubItem>(60_000)
let latestLoading = false

/** パスの最後の `/` より後ろ。 */
export const basename = (path: string) => path.slice(path.lastIndexOf('/') + 1)

/** コマンドを走らせ、終了コード0なら標準出力を返す。走らせられない・失敗したら undefined。 */
export async function run($: EngineInterface, argv: string[], cwd: string, timeoutMs = 10_000): Promise<string | undefined> {
  try {
    const r = await $.process.run(argv, { cwd, timeoutMs })
    return r.exitCode === 0 ? r.stdout : undefined
  } catch {
    return undefined
  }
}

/** リポジトリの根・ブランチ・`.env` から作る手元の URL を5秒ごとに取り直す。 */
export function repoInfo($: EngineInterface, cwd: string, now: number): Promise<RepoInfo | undefined> {
  return repoCache.of(cwd).get(now, async () => {
    const root = (await run($, ['git', 'rev-parse', '--show-toplevel'], cwd))?.trim() || undefined
    if (!root) return {}
    const branch = (await run($, ['git', 'branch', '--show-current'], cwd))?.trim() || undefined
    return { root, branch, appUrl: await findAppUrl($, root) }
  })
}

/** 根の `.env`、1つ下のフォルダの `.env` を名前順に見て、最初の `APP_URL` を返す。どれにも無ければ最初の `VITE_PORT` から作る。 */
async function findAppUrl($: EngineInterface, root: string): Promise<string | undefined> {
  const entries = await $.fs.list(root).catch(() => [])
  const dirs = entries.filter(e => !e.name.startsWith('.') && e.kind !== 'file').map(e => e.name).sort()
  const texts: string[] = []
  for (const path of [`${root}/.env`, ...dirs.map(d => `${root}/${d}/.env`)]) {
    const text = await $.fs.read(path).catch(() => undefined)
    if (text !== undefined) texts.push(text)
  }
  return firstLocalUrl(texts)
}

/** `.env` の本文の並びから、どれかにある `APP_URL` を優先し、無ければ `VITE_PORT` から作った URL を返す。 */
export function firstLocalUrl(texts: string[]): string | undefined {
  for (const text of texts) {
    const url = parseAppUrl(text)
    if (url) return url
  }
  for (const text of texts) {
    const url = parseViteUrl(text)
    if (url) return url
  }
  return undefined
}

/** `.env` の本文から `APP_URL` の値を取り出す。前後のクォートと行末の CR を落とす。 */
export function parseAppUrl(text: string): string | undefined {
  return envValue(text, 'APP_URL') || undefined
}

/** `.env` の本文の数字だけの `VITE_PORT` から、同じ本文に `APP_HOST` があれば `https://<APP_HOST>:<番号>`、無ければ `http://localhost:<番号>` を作る。 */
export function parseViteUrl(text: string): string | undefined {
  const port = envValue(text, 'VITE_PORT')
  if (!port || !/^[0-9]+$/.test(port)) return undefined
  const host = envValue(text, 'APP_HOST')
  if (host) return `https://${host}:${port}`
  return `http://localhost:${port}`
}

function envValue(text: string, key: string): string | undefined {
  const line = text.split('\n').find(l => l.startsWith(`${key}=`))
  if (line === undefined) return undefined
  return line
    .slice(key.length + 1)
    .replace(/\r$/, '')
    .replace(/"$/, '')
    .replace(/^"/, '')
    .replace(/'$/, '')
    .replace(/^'/, '')
}

async function ghView($: EngineInterface, argv: string[], cwd: string): Promise<GithubItem> {
  const out = await run($, argv, cwd, 30_000)
  if (out === undefined) return {}
  try {
    return JSON.parse(out) as GithubItem
  } catch {
    return {}
  }
}

/** 開いている Issue を返す。60秒ごとに裏で取り直し、取れなければ消す。 */
export function openIssue($: EngineInterface, root: string, issueNumber: string, now: number): GithubItem | undefined {
  const item = issueCache
    .of(`${root}\n${issueNumber}`)
    .peek(now, () => ghView($, ['gh', 'issue', 'view', issueNumber, '--json', 'title,url,state'], root))
  return item?.state === 'OPEN' ? item : undefined
}

/** 開いている PR を返す。番号が無ければ今のブランチの PR を探す。60秒ごとに裏で取り直し、取れなければ消す。 */
export function openPr($: EngineInterface, root: string, branch: string, prNumber: string | undefined, now: number): GithubItem | undefined {
  const argv = ['gh', 'pr', 'view', ...(prNumber ? [prNumber] : []), '--json', 'number,url,title,state']
  const item = prCache.of(`${root}\n${branch}`).peek(now, () => ghView($, argv, root))
  return item?.state === 'OPEN' ? item : undefined
}

/** npm の Claude Code の最新版。全セッションで共有し、取れたら1時間後、取れなければ5分後に裏で取り直す。 */
export async function latestVersion($: EngineInterface, cwd: string, now: number): Promise<string | undefined> {
  const saved = (await $.store.get(LATEST_VERSION_KEY)) as { version?: string; nextCheckAt?: number } | undefined
  if (!latestLoading && now >= (saved?.nextCheckAt ?? 0)) {
    latestLoading = true
    void run($, ['npm', 'view', '@anthropic-ai/claude-code', 'version'], cwd, 60_000)
      .then(out => {
        const version = out?.trim()
        const nextCheckAt = now + (version ? LATEST_VERSION_TTL_MS : LATEST_VERSION_RETRY_MS)
        return $.store.set(LATEST_VERSION_KEY, { version: version || saved?.version, nextCheckAt })
      })
      .finally(() => {
        latestLoading = false
      })
  }
  return saved?.version
}
