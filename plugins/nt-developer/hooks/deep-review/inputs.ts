import type { EngineInterface } from 'claude-code'
import { composeConfig, mainCheckout, type ComposeConfig } from '../shell/compose'
import { git, run } from '../shell/process'
import { rulesSkills } from '../shell/rules-skills'

/** リポジトリの rules skill の本文を見出しつきで返す。baseRef があればそのコミットから読む。 */
export async function collectReviewSkills($: EngineInterface, root: string, baseRef = ''): Promise<string> {
  return (await rulesSkills($, root, baseRef)).map(s => `### .claude/skills/${s.name}/SKILL.md\n${s.text}\n`).join('')
}

/** .csv・.tsv の差分で残す行数。ヘッダ行と先頭5行で、列の中身（氏名・メール等）が分かる。 */
const TABLE_KEPT_LINES = 6

/**
 * 差分のうち、マスタデータとみなせるファイルの本体を要約1行に差し替える。
 *
 * .csv・.tsv は最初の hunk の先頭6行（新しいファイルならヘッダ行と先頭5行）を残す。
 * .sql は変更行が全部 INSERT 文か値の並び（`(...),` の行）のときだけ隠す。UPDATE・DELETE・DDL はデータを書き換えるのでレビュー対象に残す。
 */
export function trimBulkDataDiffs(diff: string): string {
  const out: string[] = []
  let block: string[] = []
  let file = ''
  const isInsertOnly = () => {
    let seen = false
    for (const line of block) {
      if (!/^[-+]/.test(line) || /^(---|\+\+\+)/.test(line)) continue
      const body = line.slice(1).replace(/^[ \t]+/, '')
      if (body === '' || body.startsWith('--')) continue
      if (!/^(INSERT[ \t]|VALUES([ \t(]|$)|\()/.test(body.toUpperCase())) return false
      seen = true
    }
    return seen
  }
  const flush = () => {
    if (block.length === 0) return
    const isTable = /\.(csv|tsv)$/.test(file)
    if (file !== '' && (isTable || (/\.sql$/.test(file) && isInsertOnly()))) {
      const hunk = block.findIndex(l => l.startsWith('@@'))
      const head = hunk === -1 ? block : block.slice(0, hunk)
      const body = hunk === -1 ? [] : block.slice(hunk)
      const firstHunkEnd = body.findIndex((l, i) => i > 0 && l.startsWith('@@'))
      const kept = isTable && body.length > 0 ? body.slice(0, Math.min(1 + TABLE_KEPT_LINES, firstHunkEnd === -1 ? body.length : firstHunkEnd)) : []
      const rest = body.slice(kept.length)
      const added = rest.filter(l => l.startsWith('+') && !l.startsWith('+++')).length
      const removed = rest.filter(l => l.startsWith('-') && !l.startsWith('---')).length
      const label = isTable ? '以降は内容省略' : 'マスタデータファイルのため内容省略'
      if (kept.length > 0 && rest.length === 0) out.push(...head, ...kept)
      else out.push(...head, ...kept, added > 0 || removed > 0 ? `（${label}。追加 ${added} 行 / 削除 ${removed} 行）` : `（${label}）`)
    } else out.push(...block)
    block = []
  }
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      flush()
      file = line.replace(/^diff --git a\//, '').replace(/ b\/.*$/, '')
    }
    block.push(line)
  }
  flush()
  return out.join('\n')
}

export type BaseWorktree = { ok: true; path: string; skipped: false } | { ok: true; skipped: true; reason: string; path: string } | { ok: false; error: string }

/** 変更前後の compose の設定で、プロジェクト名・コンテナ名・ホスト側ポートのうち重なるもの。重なると2つのアプリを同時に起動できない。 */
export function composeOverlap(a: ComposeConfig, b: ComposeConfig): string {
  const names = (c: ComposeConfig) => Object.values(c.services ?? {}).flatMap(s => (s.container_name ? [s.container_name] : []))
  const ports = (c: ComposeConfig) =>
    Object.values(c.services ?? {}).flatMap(s =>
      (s.ports ?? [])
        .filter(p => String(p.published ?? '') !== '')
        .flatMap(p => {
          const [from = 0, to = from] = String(p.published).split('-').map(Number)
          return Array.from({ length: to - from + 1 }, (_, i) => `${from + i}/${p.protocol ?? 'tcp'}`)
        }),
    )
  const common = (x: string[], y: string[]) => [...new Set(x.filter(v => y.includes(v)))]
  return [
    a.name !== undefined && a.name === b.name ? `プロジェクト名 ${a.name}` : '',
    common(names(a), names(b)).length > 0 ? `コンテナ名 ${common(names(a), names(b)).join(', ')}` : '',
    common(ports(a), ports(b)).length > 0 ? `ホスト側ポート ${common(ports(a), ports(b)).join(', ')}` : '',
  ]
    .filter(Boolean)
    .join(' / ')
}

function orcaResult(stdout: string): Record<string, unknown> {
  try {
    return (JSON.parse(stdout) as { result?: Record<string, unknown> }).result ?? {}
  } catch {
    return {}
  }
}

/** orca.yaml の `scripts.setup` の値。1行の値と `|` のブロックを読む。無ければ空文字。 */
export function orcaYamlSetup(yaml: string): string {
  const lines = yaml.split('\n')
  const scripts = lines.findIndex(l => /^scripts:\s*$/.test(l))
  if (scripts === -1) return ''
  for (let i = scripts + 1; i < lines.length && /^(\s|$)/.test(lines[i] ?? ''); i++) {
    const m = /^(\s+)setup:\s*(.*)$/.exec(lines[i] ?? '')
    if (m === null) continue
    const value = (m[2] ?? '').trim()
    if (!/^[|>][-+]?$/.test(value)) return value.replace(/^(['"])(.*)\1$/, '$2')
    const indent = (m[1] ?? '').length
    const body: string[] = []
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j] ?? ''
      if (line.trim() !== '' && line.length - line.trimStart().length <= indent) break
      body.push(line)
    }

    const depth = Math.min(...body.filter(l => l.trim() !== '').map(l => l.length - l.trimStart().length))

    return body.map(l => l.slice(depth)).join('\n').trim()
  }

  return ''
}

/** Orca に登録された、本体のチェックアウトのワークツリーの準備のコマンド。設定欄が空なら本体の orca.yaml を読む。無ければ空文字。 */
export async function orcaSetupCommand($: EngineInterface, main: string): Promise<string> {
  const repo = orcaResult((await run($, ['orca', 'repo', 'show', '--repo', `path:${main}`, '--json'])).stdout)
  const registered = (((repo.repo as Record<string, unknown> | undefined) ?? repo).hookSettings as { scripts?: { setup?: string } } | undefined)?.scripts?.setup ?? ''
  if (registered.trim() !== '') return registered

  return orcaYamlSetup(await $.fs.read(`${main}/orca.yaml`).catch(() => ''))
}

/** Orca がワークツリーを作るときと同じ環境変数を渡して、準備のコマンドを走らせる。失敗したら出力の末尾を返す。 */
export async function runOrcaSetup($: EngineInterface, setup: string, main: string, path: string, name: string): Promise<{ ok: boolean; output: string }> {
  const ran = await run($, ['bash', '-c', setup], { cwd: path, env: { ORCA_ROOT_PATH: main, ORCA_WORKTREE_PATH: path, ORCA_WORKSPACE_NAME: name }, timeoutMs: 900_000 })
  return { ok: ran.ok, output: ran.ok ? '' : `${ran.stdout}${ran.stderr}`.slice(-800) }
}

/** レビューするワークツリーの Orca のカードを PR に紐づけ、状態を in-review にする。PR でない・本体のチェックアウト・Orca が無い・失敗したら何もしない。 */
export async function markOrcaReview($: EngineInterface, root: string, main: string, prNumber: string): Promise<void> {
  if (prNumber === '' || root === main) return
  await run($, ['orca', 'worktree', 'set', '--worktree', `path:${root}`, '--pr', prNumber, '--workspace-status', 'in-review', '--json'], { timeoutMs: 20_000 })
}

/**
 * 変更前（base ブランチ）のワークツリーを用意する。無ければ Orca で作ってセットアップを走らせ、origin の base に揃える。
 *
 * 登録のセットアップコマンドが指すファイルが base 側に無い・変更前後が同じフォルダ・compose の名前やポートが重なる、なら skipped にする。
 */
export async function ensureBaseWorktree($: EngineInterface, root: string, target: string, baseArg: string): Promise<BaseWorktree> {
  let base = baseArg
  if (/^[0-9]+$/.test(target)) {
    const origin = (await git($, root, ['remote', 'get-url', 'origin'])).stdout.trim()
    const r = await run($, ['gh', 'pr', 'view', target, '--json', 'baseRefName', '--jq', '.baseRefName'], { cwd: root, env: origin ? { GH_REPO: origin } : {} })
    if (r.stdout.trim() === '') return { ok: false, error: `PR #${target} の base ブランチを gh で取得できなかった` }
    base = r.stdout.trim()
  }
  if (base === '') return { ok: false, error: 'base ブランチが決まらない（TARGET が PR 番号でなく、BASE_BRANCH も空）' }
  const main = await mainCheckout($, root)
  if (main === '') return { ok: false, error: `git の共通ディレクトリを解決できなかった: ${root}` }
  const find = async () =>
    ((orcaResult((await run($, ['orca', 'worktree', 'list', '--repo', `path:${main}`, '--json'])).stdout).worktrees ?? []) as { branch?: string; path: string }[]).find(
      w => w.branch === `refs/heads/${base}`,
    )?.path

  let path = await find()
  let created = false
  if (path === undefined) {
    // orca は同名のローカルブランチが起点と同じコミットでないと連番付きの別ブランチを作るので、先にローカルの base を origin に揃える。
    if (!(await git($, main, ['fetch', 'origin', `refs/heads/${base}:refs/heads/${base}`])).ok) {
      return { ok: false, error: `ローカルの ${base} を origin/${base} へ fast-forward できなかった（fetch の失敗か、ローカルに独自のコミットがある）: ${main}` }
    }
    await git($, main, ['branch', `--set-upstream-to=origin/${base}`, base])
    const createdOut = await run($, ['orca', 'worktree', 'create', '--repo', `path:${main}`, '--name', base, '--base-branch', base, '--no-parent', '--setup', 'skip', '--json'], { timeoutMs: 300_000 })
    if (!createdOut.ok) return { ok: false, error: `orca worktree create に失敗: ${`${createdOut.stdout}${createdOut.stderr}`.slice(-600)}` }
    path = (orcaResult(createdOut.stdout).worktree as { path?: string } | undefined)?.path ?? (await find())
    if (path === undefined) return { ok: false, error: `作成したワークツリーのパスを取得できなかった: ${createdOut.stdout.slice(-600)}` }
    created = true
    const terminals = (orcaResult((await run($, ['orca', 'terminal', 'list', '--worktree', `path:${path}`, '--json'])).stdout).terminals ?? []) as { handle?: string }[]
    for (const t of terminals) if (t.handle) await run($, ['orca', 'terminal', 'close', '--terminal', t.handle, '--tab', '--json'])
  }
  if (!(await git($, path, ['fetch', 'origin', base])).ok) return { ok: false, error: `origin/${base} を fetch できなかった: ${path}` }
  if (!(await git($, path, ['merge', '--ff-only', `origin/${base}`])).ok) {
    return { ok: false, error: `${base} を origin/${base} へ fast-forward できなかった（ワークツリー側に未コミットの変更か独自のコミットがある）: ${path}` }
  }

  const setup = await orcaSetupCommand($, main)
  for (const m of setup.matchAll(/\$\{?ORCA_WORKTREE_PATH\}?\/([^"'\s;&|)]+)/g)) {
    if (!(await $.fs.exists(`${path}/${m[1]}`))) return { ok: true, skipped: true, path, reason: `セットアップコマンドが指す ${m[1]} が ${base} に無い` }
  }
  // 既存のワークツリー（本体を含む）は利用者のものなので、セットアップと compose の停止は作成したときだけ行う。
  if (created) {
    if (setup !== '') {
      const ran = await runOrcaSetup($, setup, main, path, base)
      if (!ran.ok) return { ok: false, error: `セットアップが失敗した: ${ran.output}` }
    }
    await run($, ['docker', 'compose', '--project-directory', path, 'stop'], { timeoutMs: 300_000 })
  }
  const real = async (p: string) => (await run($, ['pwd', '-P'], { cwd: p })).stdout.trim()
  if ((await real(root)) === (await real(path))) return { ok: true, skipped: true, path, reason: `変更前後が同じフォルダ（${path}）を指している` }
  const [changed, before] = await Promise.all([composeConfig($, root), composeConfig($, path)])
  const overlap = changed && before ? composeOverlap(changed, before) : ''
  if (overlap !== '') return { ok: true, skipped: true, path, reason: `変更前後のアプリで ${overlap} が重なり同時に起動できない` }
  return { ok: true, skipped: false, path }
}
