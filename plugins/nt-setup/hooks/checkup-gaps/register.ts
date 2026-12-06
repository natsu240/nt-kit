import type { EngineInterface, Register } from 'claude-code'
import { run } from '../shell/process'

const TOOL = 'mcp__nt-setup__checkup_gaps'
const RECENT_DAYS = 90
const COMMIT_DAYS = 30

/**
 * nt-kit が実行するのに macOS に標準で入っていないコマンドと、その入れ方・使い道。
 */
const REQUIRED_COMMANDS = [{ command: 'ffmpeg', install: 'brew install ffmpeg', usedBy: 'nt-developer の browser_record（Orca の画面の録画と、再生用の並べ替え）' }] as const

/**
 * 取得に失敗した材料の説明。結果に添えて、差分が無いのと取れなかったのを見分けられるようにする。
 */
type Failures = string[]

/**
 * 読み取り専用の `gh api` の JSON。失敗したら failures に積んで undefined を返す。
 */
async function ghApi<T>($: EngineInterface, path: string, failures: Failures): Promise<T | undefined> {
  const r = await run($, ['gh', 'api', path])
  try {
    if (r.ok) return JSON.parse(r.stdout) as T
  } catch {
    // 下で失敗として積む
  }
  failures.push(`gh api ${path}: ${r.stderr.trim().split('\n').pop() ?? '読めなかった'}`)
  return undefined
}

type Entry = { name: string; type: string }

/**
 * nt-kit を入れた GitHub のリポジトリ（owner/name）。マーケットプレイスの一覧に無ければ failures に積んで空文字を返す。
 */
export async function marketplaceRepo($: EngineInterface, home: string, failures: Failures): Promise<string> {
  try {
    const known = JSON.parse(await $.fs.read(`${home}/.claude/plugins/known_marketplaces.json`)) as Record<string, { source?: { repo?: string } }>
    const repo = known['nt-kit']?.source?.repo
    if (repo !== undefined) return repo
  } catch {
    // 下で失敗として積む
  }
  failures.push('~/.claude/plugins/known_marketplaces.json から nt-kit の GitHub のリポジトリを読めなかった')
  return ''
}

/**
 * nt-kit のフォルダの中のフォルダ名。
 */
async function listDir($: EngineInterface, repo: string, path: string, failures: Failures): Promise<string[]> {
  if (repo === '') return []
  const entries = await ghApi<Entry[]>($, `repos/${repo}/contents/${path}`, failures)
  return Array.isArray(entries) ? entries.filter(e => e.type === 'dir').map(e => e.name) : []
}

/**
 * .mcp.json の本文から、サーバーごとに env で参照している環境変数名を読む。
 */
function serverEnvNames(text: string): Record<string, string[]> {
  const json = JSON.parse(text) as { mcpServers?: Record<string, { env?: Record<string, string> }> }
  return Object.fromEntries(
    Object.entries(json.mcpServers ?? {}).map(([server, spec]) => [server, Object.values(spec.env ?? {}).flatMap(v => [...v.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)].map(m => m[1] ?? ''))]),
  )
}

/**
 * nt-kit の各プラグインの skill 名と、.mcp.json のサーバーごとの環境変数名。.mcp.json の無いプラグインは失敗に数えない。
 */
async function pluginFacts($: EngineInterface, repo: string, failures: Failures): Promise<{ plugin: string; skills: string[]; servers: Record<string, string[]> }[]> {
  const facts = []
  for (const plugin of await listDir($, repo, 'plugins', failures)) {
    const file = await ghApi<{ content?: string }>($, `repos/${repo}/contents/plugins/${plugin}/.mcp.json`, [])
    let servers: Record<string, string[]> = {}
    if (file?.content !== undefined) {
      try {
        servers = serverEnvNames(atob(file.content.replaceAll('\n', '')))
      } catch {
        failures.push(`plugins/${plugin}/.mcp.json を読めなかった`)
      }
    }
    facts.push({ plugin, skills: await listDir($, repo, `plugins/${plugin}/skills`, failures), servers })
  }
  return facts
}

/**
 * `claude mcp list` の1行を名前と状態に分ける。
 */
export function parseMcpList(stdout: string): { name: string; status: string }[] {
  return stdout.split('\n').flatMap(line => {
    const m = /^(.+?): .* - (.+)$/.exec(line.trim())
    return m === null ? [] : [{ name: m[1] ?? '', status: m[2] ?? '' }]
  })
}

/**
 * フォルダの中のフォルダ（とシンボリックリンク）の名前。無ければ空。
 */
async function localDirs($: EngineInterface, dir: string): Promise<string[]> {
  try {
    return (await $.fs.list(dir)).filter(e => e.kind === 'dir' || e.isLink).map(e => e.name)
  } catch {
    return []
  }
}

/**
 * ~/.claude/skills と CLONE_DIR の各リポジトリの .claude/skills の名前を、置き場所ごとに返す。
 */
async function localSkills($: EngineInterface, home: string, cloneDir: string): Promise<{ where: string; name: string }[]> {
  const places = [`${home}/.claude/skills`, ...(await localDirs($, cloneDir)).map(repo => `${cloneDir}/${repo}/.claude/skills`)]
  const found = []
  for (const where of places) for (const name of await localDirs($, where)) found.push({ where, name })
  return found
}

type CommitHit = { repository?: { full_name?: string }; commit?: { author?: { date?: string } } }

/**
 * 所属 org で直近 90 日にコミットがあるのに、CLONE_DIR に無い repo。
 */
async function missingRepos($: EngineInterface, cloneDir: string, now: number, failures: Failures): Promise<{ repo: string; lastCommit: string }[]> {
  const email = (await run($, ['git', 'config', 'user.email'])).stdout.trim()
  if (email === '') {
    failures.push('git config user.email が無い')
    return []
  }
  const latest = new Map<string, string>()
  for (const { login } of (await ghApi<{ login: string }[]>($, 'user/orgs', failures)) ?? []) {
    const hits = (await ghApi<{ items?: CommitHit[] }>($, `search/commits?q=${encodeURIComponent(`author-email:${email} org:${login}`)}&sort=committer-date&per_page=100`, failures))?.items ?? []
    for (const hit of hits) {
      const repo = hit.repository?.full_name
      const date = hit.commit?.author?.date ?? ''
      if (repo !== undefined && Date.parse(date) > Date.parse(latest.get(repo) ?? '1970-01-01')) latest.set(repo, date)
    }
  }
  const missing = []
  for (const [repo, lastCommit] of latest) {
    const recent = Date.parse(lastCommit) >= now - RECENT_DAYS * 86_400_000
    if (recent && !(await $.fs.exists(`${cloneDir}/${repo.split('/').pop() ?? ''}`))) missing.push({ repo, lastCommit: lastCommit.slice(0, 10) })
  }
  return missing
}

/**
 * CLONE_DIR 直下の各リポジトリでの、直近 COMMIT_DAYS 日の自分のコミット数の合計。user.email が無ければ0件。
 */
async function recentCommits($: EngineInterface, cloneDir: string): Promise<{ days: number; total: number }> {
  const email = (await run($, ['git', 'config', 'user.email'])).stdout.trim()
  let total = 0
  if (email !== '') {
    for (const repo of await localDirs($, cloneDir)) {
      const log = await run($, ['git', '-C', `${cloneDir}/${repo}`, 'log', '--all', `--author=${email}`, `--since=${COMMIT_DAYS}.days.ago`, '--format=%h'])
      if (log.ok) total += log.stdout.split('\n').filter(line => line.trim() !== '').length
    }
  }
  return { days: COMMIT_DAYS, total }
}

/**
 * REQUIRED_COMMANDS のうち PATH に無いもの。
 */
async function missingCommands($: EngineInterface): Promise<{ command: string; install: string; usedBy: string }[]> {
  const missing = []
  for (const required of REQUIRED_COMMANDS) if (!(await run($, ['which', required.command])).ok) missing.push({ ...required })
  return missing
}

/**
 * ~ 直下のフォルダのうち、git のリポジトリを直下に最も多く持つもの。無ければ ~/code。2番目が1番目の8割以上なら候補を並べて返す。
 */
async function detectCloneDir($: EngineInterface, home: string): Promise<{ cloneDir: string; candidates?: { dir: string; repos: number }[] }> {
  const counts: { dir: string; repos: number }[] = []
  for (const name of await localDirs($, home)) {
    if (name.startsWith('.') || name === 'Library') continue
    const dir = `${home}/${name}`
    let repos = 0
    for (const child of await localDirs($, dir)) if (await $.fs.exists(`${dir}/${child}/.git`)) repos++
    if (repos > 0) counts.push({ dir, repos })
  }
  counts.sort((a, b) => b.repos - a.repos)
  const [first, second] = counts
  if (first === undefined) return { cloneDir: `${home}/code` }
  if (second !== undefined && second.repos * 5 >= first.repos * 4) return { cloneDir: first.dir, candidates: counts.slice(0, 3) }

  return { cloneDir: first.dir }
}

/**
 * 実行者が nt-kit にコミットしたことがあるか。調べられなければ false。
 */
async function isAuthor($: EngineInterface, repo: string): Promise<boolean> {
  if (repo === '') return false
  const login = (await run($, ['gh', 'api', 'user', '--jq', '.login'])).stdout.trim()
  if (login === '') return false
  const r = await run($, ['gh', 'api', `repos/${repo}/commits?author=${login}&per_page=1`, '--jq', 'length'])

  return r.ok && r.stdout.trim() !== '0' && r.stdout.trim() !== ''
}

/**
 * setup-and-checkup の、軽くするかを決める直近のコミット数と、突き合わせだけで決まる5カテゴリの差分を集める。環境変数は値を返さず、有無だけを見る。取得に失敗した材料は failures に返す。
 */
export async function checkupGaps($: EngineInterface, givenCloneDir: string): Promise<Record<string, unknown>> {
  const failures: Failures = []
  const home = (await $.env.get('HOME')) ?? ''
  const detected = givenCloneDir === '' ? await detectCloneDir($, home) : { cloneDir: givenCloneDir }
  const cloneDir = detected.cloneDir
  const repo = await marketplaceRepo($, home, failures)
  const facts = await pluginFacts($, repo, failures)
  const listed = await run($, ['claude', 'mcp', 'list'])
  if (!listed.ok) failures.push(`claude mcp list: ${listed.stderr.trim().split('\n').pop() ?? '失敗した'}`)
  const mcp = parseMcpList(listed.stdout)
  const names = new Set(mcp.map(s => s.name))

  const mcpAuth = []
  for (const s of mcp.filter(s => s.name.startsWith('plugin:') && !s.status.includes('Connected'))) {
    const [, plugin, server] = s.name.split(':')
    const unset = []
    // $.env.get は名前を文字列の直書きでしか受けないので、終了コードだけを見て値は捨てる。
    for (const v of facts.find(f => f.plugin === plugin)?.servers[server ?? ''] ?? []) if (!(await run($, ['printenv', v])).ok) unset.push(v)
    if (unset.length > 0) mcpAuth.push({ server: s.name, status: s.status, unsetEnv: unset })
  }

  const mcpScopeDuplicate = mcp.filter(s => s.name.startsWith('plugin:')).flatMap(s => {
    const server = s.name.split(':').at(-1) ?? ''
    return names.has(server) ? [{ plugin: s.name, duplicate: server }] : []
  })

  const pluginSkills = new Map(facts.flatMap(f => f.skills.map(skill => [skill, f.plugin] as const)))
  const localSkillCollision = (await localSkills($, home, cloneDir)).flatMap(s => {
    const plugin = pluginSkills.get(s.name)
    return plugin === undefined ? [] : [{ skill: s.name, local: `${s.where}/${s.name}`, plugin }]
  })

  const repoClone = await missingRepos($, cloneDir, await $.clock.now(), failures)
  return {
    repo,
    authorMode: await isAuthor($, repo),
    cloneDir,
    ...(detected.candidates === undefined ? {} : { cloneDirCandidates: detected.candidates }),
    recentCommits: await recentCommits($, cloneDir),
    mcpAuth, mcpScopeDuplicate, localSkillCollision, repoClone, missingCommands: await missingCommands($), failures }
}

/**
 * セッションの開始時に checkup_gaps を登録する。
 */
export async function startCheckupGaps($: EngineInterface): Promise<void> {
  await $.tool.register({
    name: 'checkup_gaps',
    description:
      'setup-and-checkup の材料を JSON で返す。nt-kit の GitHub のリポジトリ（repo）、実行者がそこへコミットしたことがあるか（authorMode）、clone 先（cloneDir。省くと ~ 直下で git のリポジトリが最も多いフォルダ、僅差なら cloneDirCandidates も返す）、clone 先のリポジトリでの直近30日の自分のコミット数（recentCommits）と、MCP 認証・local-skill-collision・mcp-scope-duplicate・repo clone・未導入のコマンドの差分を、nt-kit（GitHub）と手元から集めて JSON で返す。環境変数は値を返さず、未設定の名前だけを返す。取得に失敗した材料は failures に入る。',
    inputSchema: { type: 'object', properties: { cloneDir: { type: 'string', description: 'clone 先ディレクトリの絶対パス。省くと自動で決める' } } },
  })
}

export const register: Register = on => {
  on('tool.call', { tool: TOOL }, async ($, e) => {
    const cloneDir = String((e as unknown as { cloneDir?: unknown }).cloneDir ?? '').replace(/\/$/, '')
    return { result: JSON.stringify(await checkupGaps($, cloneDir), undefined, 2) }
  })
}
