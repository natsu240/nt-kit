import type { EngineInterface } from 'claude-code'
import { bashDenial } from '../guard-bash/register'
import { unreferencedAttachments, unreferencedMessage } from '../shell/attach'
import { announceFixes } from '../shell/fixes'
import { advanceIssueStatus } from '../shell/issue-status'
import { addPeriods } from '../shell/period'
import { gh } from '../shell/process'
import { findPlan, localConfig, readPlan, worktreeRoot, type PlanRef } from '../shell/repo'
import { applyPlanEdit, normalizeIssueBody, renderIssueBody, screenTableFindings, withNoScreenCapture, type PlanEdit } from './body'

/** target（Issue の番号・`#番号`・Issue の URL）を計画にする。省くと今の作業の計画。 */
export async function resolvePlan($: EngineInterface, target: string | number | undefined): Promise<PlanRef | undefined> {
  const cwd = await $.session.cwd()
  if (target === undefined || target === '') return findPlan($, cwd)
  const root = (await worktreeRoot($, cwd)) ?? cwd
  const number = /^#?([0-9]+)$/.exec(String(target))?.[1] ?? /\/issues\/([0-9]+)/.exec(String(target))?.[1]

  return number === undefined ? undefined : { kind: 'issue', number: Number(number), root }
}

export const planLabel = (plan: PlanRef) => `Issue #${plan.number}`

export type UpdateInput = PlanEdit & {
  target?: string | number
  /** plan-template の形で書いた計画の全文。Issue へは畳んで書く。新しく書くときと全面的に書き直すときだけ使う。 */
  body?: string
  /** 本文の `![説明](<パス>)` と同じパスの画像。Issue へ添付する。 */
  attach?: string[]
}

/**
 * 計画に変更を当てて書き戻す。Issue は最新の本文を取り直して当て、description の全体を書き戻す（GitHub に一部だけを書き換える API が無い）。body で書いたら Issue の状態を計画済みへ進める。
 *
 * mod から呼ぶ gh には Bash の検査が効かないので、書く前に同じ本文の検査を当てる。
 */
export async function updatePlan($: EngineInterface, input: UpdateInput, agentId: string | undefined): Promise<string> {
  const plan = await resolvePlan($, input.target)
  if (plan === undefined) return '計画を特定できなかった。target に Issue の番号を渡せ'
  const before = (await readPlan($, plan)) ?? ''
  const base = input.body === undefined ? before : renderIssueBody(input.body)
  const { body: applied, missing } = applyPlanEdit(base, input)
  const edited = normalizeIssueBody(applied)
  if (missing.length > 0) return `次の変更を当てる場所が見つからなかったので、何も書いていない:\n${missing.map(m => `- ${m}`).join('\n')}`
  const periods = addPeriods('body', edited)
  const after = periods.text
  if (after === before) return `${planLabel(plan)} に変わるところが無かった`
  const known = new Set(screenTableFindings(before))
  const broken = screenTableFindings(after).filter(f => !known.has(f))
  if (broken.length > 0) return `画面テスト結果の表の書き方が違うので、何も書いていない:\n${broken.map(f => `- ${f}`).join('\n')}`
  const saved = input.body !== undefined && before.trim() !== '' ? await saveBefore($, plan, before) : undefined
  const written = await writePlan($, plan, after, agentId, input.attach ?? [])
  const fixed = written.ok ? announceFixes($, planLabel(plan), periods.fixes) : undefined
  const advanced = written.ok && input.body !== undefined ? await advanceIssueStatus($, plan.root, plan.number, 'planned') : undefined
  return [written.message, saved === undefined ? undefined : `書き換える前の description: ${saved}`, fixed, advanced === undefined ? undefined : `Issue の状態を ${advanced} にした`].filter(line => line !== undefined).join('\n')
}

/** body で書き直す前の description を退避し、そのパスを返す。 */
async function saveBefore($: EngineInterface, plan: PlanRef, before: string): Promise<string> {
  const file = `${(await $.env.get('HOME')) ?? ''}/.claude/state/plan-update/issue-${plan.number}-before-${await $.clock.now()}.md`
  await $.fs.write(file, before)

  return file
}

/** 画面を持たない（本体の claude.local.json に browser が無い）リポジトリで、画面キャプチャの記載が無い計画に「不要」を書く。 */
export async function recordNoScreenCapture($: EngineInterface, plan: PlanRef, body: string): Promise<string> {
  if ((await localConfig($, plan.root)).browser !== undefined) return body
  const after = withNoScreenCapture(body)
  if (after === undefined) return body
  const written = await writePlan($, plan, after, undefined, []).catch(() => ({ ok: false }))
  return written.ok ? after : body
}

/** 計画を書き戻す。Issue へは Bash の gh として流し、本文の検査を当てる。 */
async function writePlan($: EngineInterface, plan: PlanRef, after: string, agentId: string | undefined, attachPaths: readonly string[]): Promise<{ ok: boolean; message: string }> {
  const unreferenced = unreferencedAttachments(after, attachPaths)
  if (unreferenced.length > 0) return { ok: false, message: unreferencedMessage(planLabel(plan), unreferenced) }
  const home = (await $.env.get('HOME')) ?? ''
  const file = `${home}/.claude/state/plan-update/issue-${plan.number}-${await $.clock.now()}.md`
  await $.fs.write(file, after)
  const attach = attachPaths.flatMap(p => ['--attach', p])
  const command = `gh issue edit ${plan.number} --body-file ${file}`
  const denied = await bashDenial($, { command, ...(agentId === undefined ? {} : { agentId }) })
  if (denied !== undefined) return { ok: false, message: denied }
  const r = await gh($, plan.root, ['issue', 'edit', String(plan.number), '--body-file', file, ...attach], 60_000)
  if (!r.ok) return { ok: false, message: `Issue #${plan.number} を書き換えられなかった:\n${r.stderr || r.stdout}` }
  return { ok: true, message: `Issue #${plan.number} を更新した${r.stdout.trim() === '' ? '' : `\n${r.stdout.trim()}`}` }
}
