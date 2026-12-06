import type { EngineInterface, Register, ToolCallResult } from 'claude-code'
import { toast } from './shell/chat-ui'

type RunResult = { ok: boolean; stdout: string }
type BashResult = { gitOperation?: { pr?: { number: number; action: string } } }

const MANIFEST = /^plugins\/[^/]+\/\.claude-plugin\/plugin\.json$/
const GH_PR_MERGE = /\bgh\b[^\n;&|]*\bpr\s+merge\b/
const AUTO_MERGE = /\bpr\s+merge\b[^\n;&|]*\s--auto\b/
const MERGE_COMMIT = /^Merge pull request #([0-9]+)/
const PR_MERGE_TOOL = /^mcp__.+__pr_merge$/
const RELEASE_NOTICE_HEAD = '（plugin-release の hook からの自動の知らせ。マージしたツールが「次の入力で届く」と言った結果ではないので、その結果は引き続き待て）'

/** gh pr merge を流したコマンドか。引用符の中とヒアドキュメントの本文はコマンドではないので外して見る。 */
function isGhPrMerge(command: string): boolean {
  const code = command.replace(/<<-?\s*['"]?(\w+)['"]?[\s\S]*?\n\1(\n|$)/g, '').replace(/'[^']*'|"[^"]*"/g, '')
  return GH_PR_MERGE.test(code) && !AUTO_MERGE.test(code) && !/\becho\b[^\n;&|]*\bpr\s+merge\b/.test(code)
}

/** 他のプラグインが `$.process.run` で流した gh pr merge か。--auto も含む。 */
function isGhPrMergeArgv(argv: readonly string[]): boolean {
  const pr = argv.indexOf('pr')
  return argv[0] === 'gh' && pr > 0 && argv[pr + 1] === 'merge'
}

/** process.run の hook が gh pr merge を見て判断を済ませ、次の pr_merge の結果の行では作らなくてよいか。 */
let judgedByProcess = false

/** git ls-remote --tags の出力からタグ名を集める。 */
function remoteTags(stdout: string): Set<string> {
  const refs = stdout.split('\n').map(line => line.split('\t')[1] ?? '')
  return new Set(refs.filter(ref => ref.startsWith('refs/tags/')).map(ref => ref.slice('refs/tags/'.length).replace(/\^\{\}$/, '')))
}

/** コマンドを実行する。起動できない・時間切れも失敗として返し、例外にしない。 */
async function run($: EngineInterface, argv: readonly string[], cwd?: string): Promise<RunResult> {
  try {
    const r = await $.process.run(argv, { timeoutMs: 120_000, ...(cwd ? { cwd } : {}) })
    return { ok: r.exitCode === 0, stdout: r.stdout }
  } catch {
    return { ok: false, stdout: '' }
  }
}

/** JSON を読む。読めなければ空のオブジェクトを返す。 */
function parseJson<T extends object>(text: string): Partial<T> {
  try {
    return JSON.parse(text) as T
  } catch {
    return {}
  }
}

/**
 * origin の default ブランチで version を上げたプラグインのタグと Release を作り、知らせる文を返す。
 *
 * 既にタグがある版は飛ばすので、マージでないコマンドで呼ばれても何も作らない。
 */
async function createReleases($: EngineInterface, root: string, knownPr: number | undefined): Promise<string | undefined> {
  const git = (args: readonly string[]) => run($, ['git', '-C', root, ...args])
  if (!(await git(['fetch', 'origin', '--quiet'])).ok) {
    return '⚠️ マージ後の git fetch に失敗したためタグと Release を作れませんでした。手動で作成してください。'
  }
  // 同じマージで他の hook も動きローカルが最新とは限らないので、HEAD ではなく origin の default ブランチの先頭に打つ。
  const defaultRef = (await git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])).stdout.trim() || 'origin/main'
  const targetSha = (await git(['rev-parse', defaultRef])).stdout.trim()
  if (targetSha === '') {
    return `⚠️ マージ後、${defaultRef} の先頭コミットを特定できなかったためタグと Release を作れませんでした。手動で作成してください。`
  }

  // 手元のタグはリモートとずれることがあるので、リモートのタグで判定する。
  const listed = await git(['ls-remote', '--tags', 'origin'])
  if (!listed.ok) return '⚠️ マージ後、origin のタグを取得できなかったためタグと Release を作れませんでした。手動で作成してください。'
  const existing = remoteTags(listed.stdout)
  const tags: string[] = []
  const manifests = (await git(['ls-tree', '-r', '--name-only', defaultRef])).stdout.split('\n').filter(path => MANIFEST.test(path))
  for (const manifest of manifests) {
    const shown = await git(['show', `${defaultRef}:${manifest}`])
    if (!shown.ok) continue
    const { name, version } = parseJson<{ name?: string; version?: string }>(shown.stdout)
    if (!name || !version) continue
    const tag = `${name}--v${version}`
    if (!existing.has(tag)) tags.push(tag)
  }
  if (tags.length === 0) return undefined

  const pr = knownPr ?? Number(MERGE_COMMIT.exec((await git(['log', '-1', '--format=%s', defaultRef])).stdout)?.[1] ?? Number.NaN)
  const view = Number.isInteger(pr) ? await run($, ['gh', 'pr', 'view', String(pr), '--json', 'title,url'], root) : { ok: false, stdout: '' }
  const { title, url } = view.ok ? parseJson<{ title?: string; url?: string }>(view.stdout) : {}

  const created: string[] = []
  const failed: string[] = []
  for (const tag of tags) {
    const notes = title ? `${title} (#${pr})${url ? ` ${url}` : ''}` : tag
    // `claude plugin tag` は打つ先が HEAD に固定されるので使わない。
    const release = await run($, ['gh', 'release', 'create', tag, '--target', targetSha, '--title', tag, '--notes', notes], root)
    if (release.ok) created.push(tag)
    else failed.push(tag)
  }

  if (failed.length > 0) {
    const done = created.length > 0 ? ` 作成できたもの: ${created.join(' ')}` : ''
    return `⚠️ マージ後のタグと Release の作成に失敗しました: ${failed.join(' ')}。手動で作成してください。${done}`
  }
  return `🏷️ マージに伴い、タグと GitHub Release を作成しました: ${created.join(' ')}`
}

/** dir を含むリポジトリでリリースを作り、知らせる文を返す。 */
async function releaseIn($: EngineInterface, dir: string, pr: number | undefined): Promise<string | undefined> {
  const root = (await run($, ['git', '-C', dir, 'rev-parse', '--show-toplevel'])).stdout.trim()
  if (root === '') return undefined
  const note = await createReleases($, root, pr)
  if (note !== undefined) await toast($, note)
  return note
}

/** マージに成功した Bash の呼び出しの後にリリースを作り、知らせを結果に足す。 */
async function releaseAfter($: EngineInterface, result: ToolCallResult, pr: number | undefined): Promise<ToolCallResult> {
  const note = await releaseIn($, await $.session.cwd(), pr)
  if (note === undefined || result.deny !== undefined) return result
  return { ...result, context: [...(result.context ?? []), note] }
}

/** 他のプラグインのツールの中でマージした後にリリースを作り、知らせを次の入力で届ける（無人実行は届け先が無いので toast だけ）。 */
async function releaseAfterTool($: EngineInterface, dir: string, pr: number | undefined): Promise<void> {
  const note = await releaseIn($, dir, pr)
  if (note === undefined || (await $.env.get('NT_UNATTENDED'))) return
  // ツールの呼び出しの中から submit すると、そのツールが抱えるターンを待って止まる。
  $.clock.after(0, async () => {
    await $.prompt.submit({ text: `${RELEASE_NOTICE_HEAD}\n${note}` })
  })
}

/**
 * Bash か他のプラグインの `$.process.run` で gh pr merge が成功した後に、version を上げたプラグインのタグと GitHub Release を作る。
 *
 * pr_merge のようにプラグインが自分で答えるツールは、そのプラグインがこの hook より外側に並ぶと `tool.call` が届かないので、中で流す gh を拾い、組織の階層のプラグインの `$` の呼び出しは user 階層に届かないので、engine が足す結果の行でも拾う。
 */
export const register: Register = on => {
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const result = await next(e)
    if (result.deny !== undefined || result.isError === true) return result
    const merged = (result.result as BashResult | undefined)?.gitOperation?.pr
    if (merged?.action === 'merged') return releaseAfter($, result, merged.number)
    if (!isGhPrMerge(e.command)) return result
    return releaseAfter($, result, undefined)
  }).catch(($, e, next) => next(e))

  on('process.run', async ($, e, next) => {
    const result = await next(e)
    if (!isGhPrMergeArgv(e.argv)) return result

    judgedByProcess = true
    if (result.value?.exitCode !== 0 || e.argv.includes('--auto')) return result
    const pr = Number(e.argv[e.argv.indexOf('merge') + 1])
    await releaseAfterTool($, e.init?.cwd ?? (await $.session.cwd()), Number.isInteger(pr) && pr > 0 ? pr : undefined)

    return result
  }).catch(($, e, next) => next(e))

  on('session.append', { door: 'tool-result' }, async ($, e, next) => {
    const result = await next(e)
    if (e.origin.kind !== 'tool' || !PR_MERGE_TOOL.test(e.origin.tool)) return result

    const judged = judgedByProcess
    judgedByProcess = false
    if (judged) return result
    if (e.message.content.some(block => block.type === 'tool_result' && block.is_error === true)) return result
    await releaseAfterTool($, await $.session.cwd(), undefined)

    return result
  }).catch(($, e, next) => next(e))
}
