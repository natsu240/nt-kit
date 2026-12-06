import type { EngineInterface } from 'claude-code'
import type { ClassifiedFinding, PreviousStatus } from './findings'

export type StageRecord = {
  name: string
  ms: number
  input_tokens: number
  output_tokens: number
  cache_read_tokens: number
  note: string
}

export type RunRecord = {
  started_at: string
  target: string
  mode: 'full' | 'light'
  head: string
  diff_from: string
  is_own_change: boolean
  unattended: boolean
  aborted: string
  warnings: string[]
  stages: StageRecord[]
  previous_status: PreviousStatus[]
  findings: (ClassifiedFinding & { fingerprint: string; user_decision?: 'adopted' | 'withdrawn'; decision_reason?: string })[]
}

export type ReviewRecord = {
  repo: string
  key: string
  last_reviewed_commit: string
  runs: RunRecord[]
}

export function stateDir(home: string, repo: string): string {
  return `${home}/.claude/state/deep-review/${repo.replace('/', '_')}`
}

export function recordPath(dir: string, key: string): string {
  return `${dir}/${key.replace(/[^A-Za-z0-9._-]/g, '_')}.json`
}

export async function loadRecord($: EngineInterface, path: string, repo: string, key: string): Promise<ReviewRecord> {
  if (!(await $.fs.exists(path))) return { repo, key, last_reviewed_commit: '', runs: [] }
  return JSON.parse(await $.fs.read(path)) as ReviewRecord
}

export async function saveRecord($: EngineInterface, path: string, record: ReviewRecord): Promise<void> {
  await $.fs.write(path, `${JSON.stringify(record, null, 2)}\n`)
}

/** 保存の直前に記録を読み直して回を足す。準備のあとに別の回が保存した内容を上書きしない。 */
export async function appendRun($: EngineInterface, path: string, repo: string, key: string, run: RunRecord, reviewedCommit: string): Promise<void> {
  const latest = await loadRecord($, path, repo, key)
  latest.runs.push(run)
  if (reviewedCommit) latest.last_reviewed_commit = reviewedCommit
  await saveRecord($, path, latest)
}

/** 過去の全実行で出した指摘の指紋。 */
export function previousFingerprints(record: ReviewRecord): Set<string> {
  return new Set(record.runs.flatMap(r => r.findings.map(f => f.fingerprint)))
}

/** 過去の実行で出した指摘のうち、却下も取り下げもしておらず、まだ直ったとも再レビューで取り下げたとも確かめていないもの。同じ id は一番新しい回のものを返す。 */
export function previousOpenFindings(record: ReviewRecord): RunRecord['findings'] {
  const runs = record.runs
  const fixed = new Set(runs.flatMap(r => r.previous_status.filter(s => s.fixed || s.withdrawn).map(s => s.id)))
  const latest = new Map(runs.flatMap(r => r.findings).map(f => [f.id, f]))
  return [...latest.values()].filter(f => f.decision !== 'reject' && f.user_decision !== 'withdrawn' && !fixed.has(f.id))
}

export const RESURFACED_REASON = '前提が決まった後の回で出し直した'

/** 前回までに「前提が決まってから見る」に回した指摘のうち、今回のレビュアーが直った・取り下げたと返さなかったものを、後回しの印を外して今回の指摘に戻す。 */
export function resurfaceDeferred(previous: RunRecord['findings'], statuses: readonly PreviousStatus[]): RunRecord['findings'] {
  const closed = new Set(statuses.filter(s => s.fixed || s.withdrawn).map(s => s.id))
  return previous
    .filter(f => f.deferred && !closed.has(f.id))
    .map(({ deferred: _, ...f }) => ({ ...f, reason: `${f.reason}／${RESURFACED_REASON}` }))
}

/** ユーザーの採否を、その id の指摘が出た一番新しい実行に書き込む。 */
export function applyDecisions(record: ReviewRecord, decisions: { id?: string; decision?: string; reason?: string }[]): { updated: number; missing: string[] } {
  let updated = 0
  const missing: string[] = []
  for (const d of decisions) {
    if (d.decision !== 'adopted' && d.decision !== 'withdrawn') continue
    const f = [...record.runs].reverse().flatMap(r => r.findings).find(x => x.id === d.id)
    if (!f) {
      missing.push(d.id ?? '')
      continue
    }
    f.user_decision = d.decision
    if (d.reason) f.decision_reason = d.reason
    updated++
  }
  return { updated, missing }
}

/** 準備で中止した実行を記録する（無人実行の起動側が中止の理由を読めるように）。 */
export function abortedRun(startedAt: number, target: string, head: string, unattended: boolean, reason: string): RunRecord {
  return {
    started_at: new Date(startedAt).toISOString(),
    target,
    mode: 'full',
    head,
    diff_from: '',
    is_own_change: true,
    unattended,
    aborted: reason,
    warnings: [],
    stages: [],
    previous_status: [],
    findings: [],
  }
}
