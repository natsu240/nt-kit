import type { EngineInterface } from 'claude-code'
import { bashDenial } from '../guard-bash/register'
import { shellQuote } from '../shell/command'
import { estimateLabels } from '../shell/labels'
import { gh, git } from '../shell/process'
import { localConfig, worktreeBaseBranch } from '../shell/repo'
import { syncBase } from './base-sync'

export type PrepareInput = { pr?: number; base?: string; head?: string; linear_id?: string; labels?: string[]; edit_approved?: boolean }

type PrView = {
  number: number
  state: string
  author: { login: string }
  baseRefName: string
  headRefOid?: string
  labels?: { name: string }[]
  assignees?: { login: string }[]
}

const lines = (text: string) => text.split('\n').filter(l => l !== '')

/** 追加した差分から、環境変数のキー名を拾う。 */
export function envKeys(diff: string): string[] {
  const keys = new Set<string>()
  let file = ''
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ')) {
      file = line.slice(4)
      continue
    }
    if (!/^\+[^+]/.test(line)) continue
    if (/\.env(\.[A-Za-z0-9_-]+)*\.(example|sample|dist|template)$/.test(file)) {
      const m = /^\+[ \t]*(?:export[ \t]+)?([A-Z][A-Z0-9_]*)=/.exec(line)
      if (m?.[1]) keys.add(m[1])
    }
    for (const m of line.matchAll(/(?:env\(['"]|process\.env\.|import\.meta\.env\.|getenv\(['"]|\$_ENV\[['"]|ENV\[['"]|os\.environ(?:\.get\(|\[)['"])([A-Z][A-Z0-9_]*)/g)) {
      if (m[1]) keys.add(m[1])
    }
  }
  return [...keys].sort()
}

async function prView($: EngineInterface, root: string, args: readonly string[]): Promise<PrView | undefined> {
  const r = await gh($, root, args, 30_000)
  if (!r.ok || r.stdout.trim() === '' || r.stdout.trim() === 'null') return undefined
  return JSON.parse(r.stdout) as PrView
}

const PR_FIELDS = 'number,state,author,baseRefName,headRefOid,labels,assignees'

/** PR の状態から、作る・編集する前の判定の mode を決める。 */
function prepareMode(isEdit: boolean, state: string | undefined, hasUnpushed: boolean): 'edit' | 'push' | 'ask_existing' | 'merged' | 'create' {
  if (isEdit) return 'edit'
  if (state === 'OPEN') return hasUnpushed ? 'push' : 'ask_existing'
  if (state === 'MERGED') return 'merged'
  return 'create'
}

/** 変更したファイル。PR があれば PR の差分、無ければ range の差分。range も無ければ空。 */
async function changedFiles($: EngineInterface, root: string, pr: number | undefined, range: string | undefined): Promise<string[]> {
  if (pr !== undefined) return lines((await gh($, root, ['pr', 'diff', String(pr), '--name-only'], 60_000)).stdout)
  if (range === undefined) return []
  return lines((await git($, root, ['diff', '--name-only', range])).stdout)
}

/** PR を作る・編集する前の判定。mode（ask_existing・merged・push・edit・create）と、作るときに要る材料を返す。 */
export async function preparePr($: EngineInterface, root: string, input: PrepareInput, agentId?: string): Promise<Record<string, unknown>> {
  if (!(await git($, root, ['rev-parse', '--git-dir'])).ok) return { error: 'git リポジトリの中で実行していない' }
  let branch = (await git($, root, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).stdout.trim()
  let headRef = 'HEAD'
  if (input.head) {
    branch = input.head
    await git($, root, ['fetch', '--quiet', 'origin', input.head])
    headRef = `origin/${input.head}`
  }
  const me = (await gh($, root, ['api', 'user', '--jq', '.login'], 30_000)).stdout.trim()

  let pr: PrView | undefined
  if (input.pr !== undefined) {
    pr = await prView($, root, ['pr', 'view', String(input.pr), '--json', PR_FIELDS])
    if (pr === undefined) return { error: `PR #${input.pr} が見つからない` }
  } else if (branch !== '') {
    const closed = input.base ? `map(select(.baseRefName == ${JSON.stringify(input.base)}))` : '.'
    pr = await prView($, root, ['pr', 'list', '--head', branch, '--state', 'all', '--json', PR_FIELDS, '--jq', `(map(select(.state == "OPEN")) + ${closed})[0] // null`])
  }

  const headSha = pr?.state === 'MERGED' ? (await git($, root, ['rev-parse', headRef])).stdout.trim() : ''
  const movedOnAfterMerge = headSha !== '' && pr?.headRefOid !== undefined && pr.headRefOid !== headSha
  const remoteBranch = branch !== '' && (await git($, root, ['show-ref', '--verify', '--quiet', `refs/remotes/origin/${branch}`])).ok
  const unpushed = remoteBranch && !input.head ? Number((await git($, root, ['rev-list', '--count', `origin/${branch}..HEAD`])).stdout.trim() || '0') : 0
  const mode = prepareMode(input.pr !== undefined, movedOnAfterMerge ? undefined : pr?.state, remoteBranch && unpushed > 0)
  if (mode === 'create') pr = undefined

  let defaultBranch = (await git($, root, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])).stdout.trim().replace(/^origin\//, '')
  if (defaultBranch === '') {
    for (const b of ['main', 'master', 'develop']) {
      if ((await git($, root, ['show-ref', '--verify', '--quiet', `refs/heads/${b}`])).ok) {
        defaultBranch = b
        break
      }
    }
  }
  const worktreeBase = input.base === undefined && pr === undefined ? await worktreeBaseBranch($, root, branch || undefined) : undefined
  let base = input.base ?? pr?.baseRefName ?? worktreeBase ?? defaultBranch
  let baseCandidates: string[] = []
  if (input.base === undefined && pr === undefined && worktreeBase === undefined) {
    const integration = lines((await git($, root, ['branch', '-r', '--format=%(refname:short)'])).stdout)
      .map(b => b.replace(/^origin\//, ''))
      .filter(b => /^(develop|staging|release\/.+)$/.test(b) && b !== defaultBranch)
    if (integration.length > 0) {
      baseCandidates = [defaultBranch, ...integration]
      base = ''
    }
  }
  let baseRef = base
  let behind = 0
  if (base !== '') {
    await git($, root, ['fetch', '--quiet', 'origin', base])
    if ((await git($, root, ['show-ref', '--verify', '--quiet', `refs/remotes/origin/${base}`])).ok) {
      baseRef = `origin/${base}`
      behind = Number((await git($, root, ['rev-list', '--count', `${headRef}..${baseRef}`])).stdout.trim() || '0')
    }
  }
  let baseSync: string | undefined
  if (mode === 'create' && behind > 0 && input.head === undefined) {
    const synced = await syncBase($, root, base)
    baseSync = synced.message
    if (synced.status === 'done') behind = 0
  }
  const changed = await changedFiles($, root, pr?.number, base === '' ? undefined : `${baseRef}...${headRef}`)
  const labels = await estimateLabels($, root, changed, (pr?.labels ?? []).map(l => l.name))

  const created: Record<string, unknown> = { env_keys: [], env_files: [], linear_id: input.linear_id ?? '', issues: [], merge_count: 0 }
  if (mode === 'create' && base !== '') Object.assign(created, await createMaterials($, root, { baseRef, headRef, branch, changed, linearId: input.linear_id }))

  const config = await localConfig($, root)
  const edited = mode === 'edit' && pr !== undefined && (pr.author.login === me || input.edit_approved === true) ? await addToPr($, root, pr, me, input.labels ?? labels, agentId) : undefined

  return {
    mode,
    pr: pr === undefined ? null : { number: pr.number, state: pr.state, author: pr.author.login, is_own: pr.author.login === me },
    branch,
    unpushed,
    base,
    behind_base: behind,
    ...(baseSync === undefined ? {} : { base_sync: baseSync }),
    base_candidates: baseCandidates,
    changed_files: changed,
    labels,
    ...created,
    ...(edited === undefined ? {} : { edited }),
    confirm_body: config.pr?.confirmBody === true,
  }
}

/** 編集する PR に、無い assignee（自分）・label を足し、足したものか止められた理由を返す。 */
async function addToPr(
  $: EngineInterface,
  root: string,
  pr: PrView,
  me: string,
  labels: readonly string[],
  agentId: string | undefined,
): Promise<string> {
  const current = (pr.labels ?? []).map(l => l.name)
  const add = [
    ...((pr.assignees ?? []).some(a => a.login === me) ? [] : ['--add-assignee', '@me']),
    ...labels.filter(l => !current.includes(l)).flatMap(l => ['--add-label', l]),
  ]
  if (add.length === 0) return '足すものは無かった'
  const args = ['pr', 'edit', String(pr.number), ...add]
  const command = `gh ${args.map(a => (/^[A-Za-z0-9@:/._=-]+$/.test(a) ? a : shellQuote(a))).join(' ')}`
  const denied = await bashDenial($, { command, ...(agentId === undefined ? {} : { agentId }) })
  if (denied !== undefined) return denied
  const r = await gh($, root, args, 60_000)

  return r.ok ? `足した: ${add.filter((_, i) => i % 2 === 1).join('、')}` : `足せなかった:\n${r.stderr || r.stdout}`
}

const ENV_NOTE =
  'env_keys と env_files の差分を読め。この PR で新しく参照し始め、リポジトリの外で誰かが値を入れるキー（.env の例ファイルのキー・コードが読むキー・ワークフローが読む secrets. / vars.・compose や infra が外から受け取る変数 等）があるときだけ、報告の最後に「`<キー名>` を <設定する場所> に設定するよう、チームに共有してください」と添えろ。ファイルの中で値まで決めている変数・GitHub が自動で渡す GITHUB_TOKEN・base 側で既に参照しているキーだけなら添えるな'

/** 新しく作るときだけ要る材料（環境変数・チケット ID・Issue・統合 PR か）。 */
async function createMaterials(
  $: EngineInterface,
  root: string,
  args: { baseRef: string; headRef: string; branch: string; changed: readonly string[]; linearId: string | undefined },
): Promise<Record<string, unknown>> {
  const { baseRef, headRef, branch, changed } = args
  const range = `${baseRef}...${headRef}`
  const diff = (await git($, root, ['diff', range])).stdout
  const envFiles: string[] = []
  for (const f of changed.filter(c => /(^|\/)docker-compose[^/]*\.ya?ml$|^\.github\/workflows\/.*\.ya?ml$|(^|\/)(infra|terraform|k8s|kubernetes)\//.test(c))) {
    const fileDiff = (await git($, root, ['diff', range, '--', f])).stdout
    if (/^[+-][ \t]*(env|environment):|^[+-][ \t]+-?[ \t]*[A-Z][A-Z0-9_]+[:=]/m.test(fileDiff)) envFiles.push(f)
  }
  const log = (await git($, root, ['log', '--format=%s%n%b', `${baseRef}..${headRef}`])).stdout
  const linearId =
    args.linearId ||
    ([...`${branch}\n${log}`.matchAll(/[A-Za-z]{2,10}-[0-9]+(?:\.[0-9])?/g)].map(m => m[0]).find(id => !/^issue-/i.test(id) && !/\.[0-9]$/.test(id)) ?? '').toUpperCase()
  const numbers = [
    ...new Set([/^issue-([0-9]+)/.exec(branch)?.[1], /^([0-9]+)-/.exec(branch)?.[1], ...[...log.matchAll(/#([0-9]+)|\/issues\/([0-9]+)/g)].map(m => m[1] ?? m[2])].filter((n): n is string => n !== undefined)),
  ].sort((a, b) => Number(a) - Number(b))
  const issues: unknown[] = []
  for (const n of numbers) {
    const r = await gh($, root, ['issue', 'view', n, '--json', 'number,title,state'], 30_000)
    if (r.ok) issues.push(JSON.parse(r.stdout))
  }
  const mergeCount = lines((await git($, root, ['log', '--merges', '--oneline', `${baseRef}..${headRef}`])).stdout).length

  const keys = envKeys(diff)

  return { env_keys: keys, env_files: envFiles, ...(keys.length > 0 || envFiles.length > 0 ? { env_note: ENV_NOTE } : {}), linear_id: linearId, issues, merge_count: mergeCount }
}
